import "server-only";
import type { ApiError } from "@/lib/auth/errors";
import { env } from "@/lib/env";
import { logEvent } from "@/lib/events";
import { requestWorkerRun } from "@/lib/jobs";
import { authenticateMcp, chargeExtraMessages, type RateState } from "./auth";
import { isToolName, listTools } from "./definitions";
import { realClock, realSleep, type Clock, type Sleep } from "./poll";
import {
  HEADERLESS_PROTOCOL_VERSION,
  MAX_BATCH,
  MAX_BODY_BYTES,
  RPC_ERROR,
  SUPPORTED_PROTOCOL_VERSIONS,
  acceptsJson,
  allowsBatch,
  initializeResult,
  isJsonContentType,
  isSupportedVersion,
  originAllowed,
  originOf,
  parseBody,
  rpcError,
  rpcResult,
  type IncomingMessage,
  type JsonRpcFailure,
  type JsonRpcId,
  type JsonRpcResponse,
  type ProtocolVersion,
} from "./protocol";
import { callTool, type ToolContext } from "./tools";

/**
 * The MCP endpoint (POST /api/mcp): Streamable HTTP, stateless, JSON responses.
 *
 * Order of checks: Origin → Accept → Content-Type → MCP-Protocol-Version → body size → API key
 * (one request of the per-minute limit) → JSON-RPC parsing → batch rules (2025-03-26 only; each
 * extra message counts as a request) → dispatch, one message after another.
 *
 * No session is kept and no Mcp-Session-Id is issued: every request stands on its own. Waiting
 * tools (`wait_seconds`) poll stored state; all waits of one HTTP request end within REQUEST_WAIT_MS.
 * Work queued by a tool wakes the worker after the response has been sent (`hooks.schedule`).
 */

/** Every wait of one HTTP request ends within this time from its start (the route allows 60 s). */
export const REQUEST_WAIT_MS = 50_000;

export type McpHooks = {
  /** Run a task once the response has been sent (the route passes next/server `after`). */
  schedule: (task: () => Promise<unknown>) => void;
  /** A creator report is complete: refresh the public pages that show that creator. */
  revalidateCreator?: (handle: string) => void;
};

export type McpOptions = {
  clock?: Clock;
  sleep?: Sleep;
  /** Origins allowed to call from a browser. Default: this site's own. */
  allowedOrigins?: readonly string[];
};

const NO_STORE = "no-store";

function allowedOrigins(opts: McpOptions): readonly string[] {
  if (opts.allowedOrigins) return opts.allowedOrigins;
  const own = originOf(env.siteUrl());
  return own ? [own] : [];
}

function rateHeaders(rate: RateState | null): Record<string, string> {
  if (!rate) return {};
  return {
    "X-RateLimit-Limit": String(rate.limit),
    "X-RateLimit-Remaining": String(Math.max(0, rate.remaining)),
    "X-RateLimit-Reset": String(Math.ceil(rate.resetAt.getTime() / 1000)),
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": NO_STORE, ...headers },
  });
}

function emptyResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { "Cache-Control": NO_STORE, ...headers } });
}

const ERROR_CODE_FOR_STATUS: Record<number, number> = {
  401: RPC_ERROR.unauthorized,
  403: RPC_ERROR.forbidden,
  429: RPC_ERROR.rateLimited,
  503: RPC_ERROR.unavailable,
};

/** An HTTP-level refusal: the status, and a JSON-RPC error without an id as the body. */
function refusal(error: ApiError, rate: RateState | null, extraHeaders: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { ...rateHeaders(rate), ...extraHeaders };
  if (error.retryAfterSeconds !== undefined) headers["Retry-After"] = String(error.retryAfterSeconds);
  const code = ERROR_CODE_FOR_STATUS[error.status] ?? RPC_ERROR.badRequest;
  return jsonResponse(error.status, rpcError(null, code, error.message, { code: error.code }), headers);
}

function badRequest(status: number, message: string, headers: Record<string, string> = {}): Response {
  return jsonResponse(status, rpcError(null, RPC_ERROR.badRequest, message), headers);
}

/** The body as text, or null when it is larger than allowed. */
async function readBody(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(all);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* ------------------------------------------------------------------------------------------------
 * Dispatch
 * ---------------------------------------------------------------------------------------------- */

type DispatchContext = Omit<ToolContext, "version"> & { version: ProtocolVersion; inBatch: boolean };

async function dispatchRequest(id: JsonRpcId, method: string, params: unknown, ctx: DispatchContext): Promise<JsonRpcResponse> {
  switch (method) {
    case "initialize": {
      if (ctx.inBatch) return rpcError(id, RPC_ERROR.invalidRequest, "initialize cannot be sent in a batch.");
      if (!isRecord(params) || typeof params.protocolVersion !== "string") {
        return rpcError(id, RPC_ERROR.invalidParams, "initialize needs params with the protocolVersion the client speaks.");
      }
      return rpcResult(id, initializeResult(params.protocolVersion));
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list": {
      if (isRecord(params) && params.cursor !== undefined && params.cursor !== null) {
        return rpcError(id, RPC_ERROR.invalidParams, "Invalid cursor: every tool is on the first page.");
      }
      return rpcResult(id, { tools: listTools(ctx.version) });
    }
    case "tools/call": {
      if (!isRecord(params) || typeof params.name !== "string") return rpcError(id, RPC_ERROR.invalidParams, "tools/call needs the name of a tool.");
      const name = params.name;
      if (!isToolName(name)) return rpcError(id, RPC_ERROR.invalidParams, `Unknown tool: ${name.slice(0, 100)}.`);
      const args = params.arguments ?? {};
      if (!isRecord(args)) return rpcError(id, RPC_ERROR.invalidParams, "Tool arguments must be an object.");
      const outcome = await callTool(name, args, ctx);
      if (outcome.kind === "invalid_params") return rpcError(id, RPC_ERROR.invalidParams, outcome.message);
      return rpcResult(id, outcome.result);
    }
    default:
      return rpcError(id, RPC_ERROR.methodNotFound, `Method not found: ${method.slice(0, 100)}.`);
  }
}

async function dispatch(message: IncomingMessage, ctx: DispatchContext): Promise<JsonRpcResponse | null> {
  switch (message.kind) {
    case "request":
      return dispatchRequest(message.id, message.method, message.params, ctx);
    case "invalid":
      return rpcError(message.id, RPC_ERROR.invalidRequest, message.message);
    // Notifications (initialized, cancelled, progress…) and responses need no answer: the server
    // keeps no state and never sends requests of its own.
    case "notification":
    case "response":
      return null;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Entry points
 * ---------------------------------------------------------------------------------------------- */

/** POST /api/mcp. Always answers; never throws. */
export async function handleMcpPost(request: Request, hooks: McpHooks, opts: McpOptions = {}): Promise<Response> {
  const clock = opts.clock ?? realClock;
  const sleep = opts.sleep ?? realSleep;
  const started = clock();
  try {
    const headers = request.headers;
    if (!originAllowed(headers.get("origin"), allowedOrigins(opts))) {
      return jsonResponse(403, rpcError(null, RPC_ERROR.forbidden, "Requests from this website are not allowed."));
    }
    if (!acceptsJson(headers.get("accept"))) {
      return badRequest(406, "This server answers with application/json. Include it in the Accept header.");
    }
    if (!isJsonContentType(headers.get("content-type"))) {
      return badRequest(415, "Send the request body as application/json.");
    }
    const headerVersion = headers.get("mcp-protocol-version")?.trim() ?? null;
    if (headerVersion !== null && !isSupportedVersion(headerVersion)) {
      return badRequest(400, `Unsupported MCP-Protocol-Version. This server speaks ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}.`);
    }
    const declared = Number(headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return badRequest(413, "The request is too large.");

    const auth = await authenticateMcp(request);
    if (!auth.ok) {
      const challenge: Record<string, string> =
        auth.error.status === 401 ? { "WWW-Authenticate": `Bearer realm="legiit-intelligence"${auth.keyPresented ? ', error="invalid_token"' : ""}` } : {};
      return refusal(auth.error, auth.rate, challenge);
    }
    let rate = auth.rate;

    const text = await readBody(request);
    if (text === null) return badRequest(413, "The request is too large.", rateHeaders(rate));
    const parsed = parseBody(text);
    if (!parsed.ok) return jsonResponse(400, parsed.error, rateHeaders(rate));

    const version: ProtocolVersion = isSupportedVersion(headerVersion) ? headerVersion : HEADERLESS_PROTOCOL_VERSION;
    if (parsed.batch) {
      if (!allowsBatch(version)) {
        return jsonResponse(400, rpcError(null, RPC_ERROR.invalidRequest, `Batches are not supported in protocol version ${version}. Send one message per request.`), rateHeaders(rate));
      }
      if (parsed.messages.length > MAX_BATCH) {
        return jsonResponse(400, rpcError(null, RPC_ERROR.invalidRequest, `Send at most ${MAX_BATCH} messages in one batch.`), rateHeaders(rate));
      }
      const charged = await chargeExtraMessages(auth.actor, parsed.messages.length - 1);
      if (!charged.ok) return refusal(charged.error, charged.rate);
      if (charged.rate) rate = charged.rate;
    } else if (parsed.messages[0].kind === "invalid") {
      const only = parsed.messages[0];
      return jsonResponse(400, rpcError(only.id, RPC_ERROR.invalidRequest, only.message), rateHeaders(rate));
    }

    let queued = false;
    const ctx: DispatchContext = {
      actor: auth.actor,
      request,
      version,
      clock,
      sleep,
      deadline: started + REQUEST_WAIT_MS,
      inBatch: parsed.batch,
      queued: () => {
        queued = true;
      },
      revalidateCreator: (handle) => {
        try {
          hooks.revalidateCreator?.(handle);
        } catch {
          // Refreshing public pages is a courtesy; the answer must not fail on it.
        }
      },
      rate: () => rate,
    };

    const responses: JsonRpcResponse[] = [];
    for (const message of parsed.messages) {
      const response = await dispatch(message, ctx);
      if (response) responses.push(response);
    }

    if (queued) hooks.schedule(() => requestWorkerRun());

    if (responses.length === 0) return emptyResponse(202, rateHeaders(rate));
    return jsonResponse(200, parsed.batch ? responses : responses[0], rateHeaders(rate));
  } catch (err) {
    await logEvent("error", "mcp", "An MCP request failed", { error: err instanceof Error ? err.name : typeof err }, "mcp_request_failed");
    const body: JsonRpcFailure = rpcError(null, RPC_ERROR.internalError, "Something went wrong on our side. Please try again in a moment.");
    return jsonResponse(500, body);
  }
}

/**
 * GET and DELETE /api/mcp. This server keeps no sessions and opens no server-to-client stream, so
 * both are 405 (after the same Origin check as POST). Reads the request headers, which also keeps
 * the route from being prerendered.
 */
export function handleMcpOther(request: Request, opts: McpOptions = {}): Response {
  if (!originAllowed(request.headers.get("origin"), allowedOrigins(opts))) {
    return jsonResponse(403, rpcError(null, RPC_ERROR.forbidden, "Requests from this website are not allowed."));
  }
  return jsonResponse(405, rpcError(null, RPC_ERROR.badRequest, "Method not allowed. Send JSON-RPC messages with POST."), { Allow: "POST" });
}
