/**
 * The Model Context Protocol over Streamable HTTP, as this server speaks it: stateless, JSON
 * responses only (no server-sent events), tools only.
 *
 * This module is the protocol layer without any I/O: JSON-RPC 2.0 message parsing and response
 * shapes, protocol version negotiation, and the HTTP header checks the transport asks for
 * (Origin, Accept, Content-Type, MCP-Protocol-Version). Dispatch lives in ./server.ts.
 *
 * Versions: 2025-03-26, 2025-06-18 and 2025-11-25. Only 2025-03-26 allows JSON-RPC batches. A
 * request without an MCP-Protocol-Version header is taken to be 2025-03-26, as the transport
 * specification says for backwards compatibility.
 *
 * Pure: no I/O, safe to import anywhere and to unit-test.
 */

/* ------------------------------------------------------------------------------------------------
 * Versions
 * ---------------------------------------------------------------------------------------------- */

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"] as const;
export type ProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

/** Answered to an `initialize` that asks for a version this server does not speak. */
export const FALLBACK_PROTOCOL_VERSION: ProtocolVersion = "2025-06-18";

/** Assumed for a request that carries no MCP-Protocol-Version header (transport specification). */
export const HEADERLESS_PROTOCOL_VERSION: ProtocolVersion = "2025-03-26";

export const SERVER_NAME = "legiit-intelligence";
export const SERVER_TITLE = "Legiit Intelligence";
export const SERVER_VERSION = "1.0.0";

/** JSON-RPC batches accepted in one HTTP request (2025-03-26 only). */
export const MAX_BATCH = 20;

/** Largest request body accepted, in bytes. Tool arguments are short; anything bigger is refused. */
export const MAX_BODY_BYTES = 256 * 1024;

export function isSupportedVersion(value: unknown): value is ProtocolVersion {
  return typeof value === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(value);
}

/** The version answered to `initialize`: the client's when this server speaks it, otherwise the fallback. */
export function negotiateVersion(requested: unknown): ProtocolVersion {
  return isSupportedVersion(requested) ? requested : FALLBACK_PROTOCOL_VERSION;
}

/** JSON-RPC batching was part of 2025-03-26 and removed in 2025-06-18. */
export function allowsBatch(version: ProtocolVersion): boolean {
  return version === "2025-03-26";
}

/**
 * Since 2025-11-25, tool arguments that fail validation are reported as a tool result with
 * `isError: true` (so the assistant can correct itself); before, as a JSON-RPC "invalid params" error.
 */
export function argumentErrorsAsToolResults(version: ProtocolVersion): boolean {
  return version === "2025-11-25";
}

/* ------------------------------------------------------------------------------------------------
 * JSON-RPC 2.0
 * ---------------------------------------------------------------------------------------------- */

export const RPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** Implementation-defined server errors (-32000 to -32099), used with HTTP-level refusals. */
  unauthorized: -32001,
  forbidden: -32002,
  rateLimited: -32003,
  unavailable: -32004,
  badRequest: -32000,
} as const;

export type JsonRpcId = string | number;

export type JsonRpcErrorObject = { code: number; message: string; data?: Record<string, unknown> };

export type JsonRpcSuccess = { jsonrpc: "2.0"; id: JsonRpcId; result: Record<string, unknown> };
export type JsonRpcFailure = { jsonrpc: "2.0"; id: JsonRpcId | null; error: JsonRpcErrorObject };
export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export function rpcResult(id: JsonRpcId, result: Record<string, unknown>): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id: JsonRpcId | null, code: number, message: string, data?: Record<string, unknown>): JsonRpcFailure {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

/** One message of a request body, classified. */
export type IncomingMessage =
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown }
  | { kind: "notification"; method: string; params: unknown }
  /** A response to a request of ours. This server never sends requests, so these are simply accepted. */
  | { kind: "response"; id: JsonRpcId | null }
  | { kind: "invalid"; id: JsonRpcId | null; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** MCP request ids are strings or integers, never null. */
function isValidId(value: unknown): value is JsonRpcId {
  return (typeof value === "string" && value.length <= 200) || (typeof value === "number" && Number.isSafeInteger(value));
}

/** Classify one JSON value as a JSON-RPC 2.0 message. */
export function classifyMessage(value: unknown): IncomingMessage {
  if (!isRecord(value)) return { kind: "invalid", id: null, message: "Each message must be a JSON-RPC 2.0 object." };
  const id = "id" in value ? value.id : undefined;
  const echoId = isValidId(id) ? id : null;
  if (value.jsonrpc !== "2.0") return { kind: "invalid", id: echoId, message: 'Messages must say "jsonrpc": "2.0".' };

  if ("method" in value) {
    if (typeof value.method !== "string" || value.method === "") return { kind: "invalid", id: echoId, message: "The method must be a non-empty string." };
    if ("params" in value && value.params !== undefined && !isRecord(value.params)) {
      return { kind: "invalid", id: echoId, message: "Params must be an object." };
    }
    if (id === undefined) return { kind: "notification", method: value.method, params: value.params };
    if (!isValidId(id)) return { kind: "invalid", id: null, message: "The id must be a string or an integer." };
    return { kind: "request", id, method: value.method, params: value.params };
  }

  if ("result" in value || "error" in value) return { kind: "response", id: echoId };
  return { kind: "invalid", id: echoId, message: "A message needs a method." };
}

export type ParsedBody =
  | { ok: true; batch: boolean; messages: IncomingMessage[] }
  | { ok: false; error: JsonRpcFailure };

/** Parse a request body: one message or (where the caller allows it) a batch. */
export function parseBody(text: string): ParsedBody {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: rpcError(null, RPC_ERROR.parseError, "The request body is not valid JSON.") };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return { ok: false, error: rpcError(null, RPC_ERROR.invalidRequest, "An empty batch is not a valid request.") };
    return { ok: true, batch: true, messages: value.map(classifyMessage) };
  }
  return { ok: true, batch: false, messages: [classifyMessage(value)] };
}

/* ------------------------------------------------------------------------------------------------
 * HTTP header checks (Streamable HTTP transport)
 * ---------------------------------------------------------------------------------------------- */

/** The origin (scheme://host[:port]) of a URL, or null when it is not an http(s) URL. */
export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * The transport's protection against DNS rebinding: a request that carries an Origin header must
 * come from one of the allowed origins (this site's own). Requests without one (every MCP client
 * that is not a web page) are allowed. "null" origins are refused.
 */
export function originAllowed(origin: string | null, allowed: readonly string[]): boolean {
  if (origin === null) return true;
  const value = origin.trim();
  if (value === "") return true;
  const normalised = originOf(value);
  if (normalised === null) return false;
  return allowed.some((a) => a === normalised);
}

/** Media types of an Accept header, lower-cased, without parameters. */
function acceptedTypes(accept: string): string[] {
  return accept
    .split(",")
    .map((part) => part.split(";")[0].trim().toLowerCase())
    .filter((part) => part !== "");
}

/**
 * Whether a client that sent this Accept header can read a JSON response. Clients are asked to
 * list both application/json and text/event-stream; this server answers JSON only, so a missing
 * header or any header that admits JSON is accepted.
 */
export function acceptsJson(accept: string | null): boolean {
  if (accept === null || accept.trim() === "") return true;
  const types = acceptedTypes(accept);
  return types.some((t) => t === "application/json" || t === "application/*" || t === "*/*");
}

/** A body is read as JSON when it says so, or when it says nothing. */
export function isJsonContentType(contentType: string | null): boolean {
  if (contentType === null || contentType.trim() === "") return true;
  const type = contentType.split(";")[0].trim().toLowerCase();
  return type === "application/json" || type.endsWith("+json");
}

/* ------------------------------------------------------------------------------------------------
 * Initialize
 * ---------------------------------------------------------------------------------------------- */

/** What this server tells a client about itself and what the tools measure. Customer-facing wording. */
export const SERVER_INSTRUCTIONS =
  "Legiit Intelligence researches public posts on X and measures how they performed. Measured: each post's views, likes, replies, " +
  "reposts, quotes and bookmarks as we observed them at the time shown (null means we did not see the number; it is never zero), and " +
  "its class: Breakout (far above the creator's own usual results), High performer (strong reach for the subject), Emerging (an " +
  "early signal, not proof) or Discussion (on-topic conversation with ordinary reach). Interpretation: report answers, patterns, " +
  "ideas, creator assessments and drafts are written from that evidence and cite posts as [P1], [P2]. Searches are samples, not " +
  "complete counts. Research takes a few minutes: start it, then call get_research with wait_seconds to collect the report.";

export type InitializeResult = {
  protocolVersion: ProtocolVersion;
  capabilities: { tools: { listChanged: false } };
  serverInfo: { name: string; title: string; version: string };
  instructions: string;
};

export function initializeResult(requestedVersion: unknown): InitializeResult {
  return {
    protocolVersion: negotiateVersion(requestedVersion),
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION },
    instructions: SERVER_INSTRUCTIONS,
  };
}

/** The protocol version a single `initialize` request asks for, if the body is one. */
export function requestedInitializeVersion(messages: readonly IncomingMessage[]): unknown {
  if (messages.length !== 1) return undefined;
  const only = messages[0];
  if (only.kind !== "request" || only.method !== "initialize" || !isRecord(only.params)) return undefined;
  return only.params.protocolVersion;
}

/* ------------------------------------------------------------------------------------------------
 * Tool results
 * ---------------------------------------------------------------------------------------------- */

export type TextContent = { type: "text"; text: string };

export type CallToolResult = {
  content: TextContent[];
  structuredContent: Record<string, unknown>;
  isError: boolean;
};

/**
 * A successful tool result: a short summary for people, then the same compact JSON that is in
 * `structuredContent` as text (clients that predate structured content, and clients that only
 * pass `content` to the assistant, still receive the data).
 */
export function toolSuccess(summary: string, data: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: "text", text: summary },
      { type: "text", text: JSON.stringify(data) },
    ],
    structuredContent: data,
    isError: false,
  };
}

/** A tool that could not do what was asked: a customer-safe message, and the same as data. */
export function toolFailure(code: string, message: string, extra: Record<string, unknown> = {}): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { error: { code, message, ...extra } },
    isError: true,
  };
}
