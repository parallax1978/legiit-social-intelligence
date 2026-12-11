import "server-only";

/**
 * Low-level client for the xAI Responses API (`POST https://api.x.ai/v1/responses`).
 *
 * This file knows how to talk to the provider and nothing about research:
 *   - one streamed request per call (the terminal event carries the complete response);
 *   - an overall time budget and an idle timeout, plus the caller's AbortSignal;
 *   - bounded retries: rate limits always, server trouble only while nothing has been produced;
 *   - both error body shapes, mapped onto the application's ProviderError kinds;
 *   - helpers that read text, citations, search calls and usage out of a response.
 *
 * It uses the global `fetch` only, so whatever proxy the runtime configures for `fetch` is honoured.
 * See docs/notes/XAI_NOTES.md for the API facts this follows. Nothing here has run against the live API.
 */
import { env } from "@/lib/env";
import { ProviderError, type ProviderErrorKind } from "@/lib/errors";
import type { ToolCallRecord } from "./types";

export const XAI_BASE_URL = "https://api.x.ai/v1";
/** Whole call, including retries and the waits between them. Job runners need a hard bound. */
export const DEFAULT_TIMEOUT_MS = 240_000;
/** Longest silence tolerated on an open stream. Searches send events as they run. */
export const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_MAX_RETRIES = 2;
/** 1 USD = 10^10 ticks (`usage.cost_in_usd_ticks`). */
export const TICKS_PER_USD = 10_000_000_000;

const MAX_RETRY_AFTER_MS = 60_000;
const MAX_ERROR_MESSAGE = 500;

/* ------------------------------------------------------------------------------------------------
 * Request and response shapes
 * ---------------------------------------------------------------------------------------------- */

export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh";

/** The server-side X search tool. Field names and meanings exactly as the API defines them. */
export type XSearchTool = {
  type: "x_search";
  /** Without "@", at most 20. Cannot be combined with excluded_x_handles. */
  allowed_x_handles?: string[];
  /** Without "@", at most 20. */
  excluded_x_handles?: string[];
  /** YYYY-MM-DD, from 00:00 UTC. Any other format is silently ignored by the API. */
  from_date?: string;
  /** YYYY-MM-DD, EXCLUSIVE. */
  to_date?: string;
  enable_image_understanding?: boolean;
  enable_video_understanding?: boolean;
};

export type XaiMessage = { role: "system" | "developer" | "user" | "assistant"; content: string };

export type JsonSchemaFormat = { type: "json_schema"; name: string; schema: Record<string, unknown>; strict?: boolean };

/** What callers may set. `store` and `stream` are not here on purpose: the client always sends store:false, stream:true. */
export type XaiRequest = {
  model: string;
  input: XaiMessage[];
  tools?: XSearchTool[];
  tool_choice?: "auto" | "required" | "none";
  /** Assistant/tool turns for agentic requests (not a strict limit in practice). */
  max_turns?: number;
  reasoning?: { effort: ReasoningEffort };
  text?: { format: JsonSchemaFormat };
  include?: string[];
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
  prompt_cache_key?: string;
  safety_identifier?: string;
};

export type XaiOutputItem = { type: string; [key: string]: unknown };

/** The finished response, reduced to what the application reads. */
export type XaiResponse = {
  id: string;
  model: string | null;
  /** "completed" | "incomplete" (| "in_progress" | "failed", never returned as a success). */
  status: string;
  /** max_output_tokens | max_prompt_tokens | max_time_limit | content_filter */
  incompleteReason: string | null;
  output: XaiOutputItem[];
  /** The provider's usage object, untouched. Read it with extractUsage(). */
  usage: Record<string, unknown> | null;
  /** When the provider finished, if it said so. */
  completedAt: Date | null;
};

/** Usage as the provider reported it. A value that was not reported is null — never zero. */
export type UsageSummary = {
  inputTokens: number | null;
  /** The part of inputTokens billed at the cached rate. */
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  /** Exact amount billed for the request, in ticks. Null when the provider reported no cost. */
  costTicks: number | null;
  /** Successful X search calls. */
  searchCalls: number | null;
  /** Billing unit: posts returned by searches and thread fetches, not de-duplicated. */
  postsFetched: number | null;
  /** Billing unit: profiles returned by user search. */
  usersFetched: number | null;
  /** Server-side tool invocations of any kind. */
  serverToolCalls: number | null;
  /** `server_side_tool_usage_details` as reported (numeric entries only). */
  toolUsage: Record<string, number> | null;
};

export const EMPTY_USAGE: UsageSummary = {
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
  reasoningTokens: null,
  totalTokens: null,
  costTicks: null,
  searchCalls: null,
  postsFetched: null,
  usersFetched: null,
  serverToolCalls: null,
  toolUsage: null,
};

export type ClientOptions = {
  /** Budget for the whole call, retries and waits included. */
  timeoutMs?: number;
  /** Longest silence between two chunks of the stream. */
  idleTimeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  /** Sent as `x-client-request-id` so a ledger row can be matched with the provider's own logs. */
  clientRequestId?: string;
  /** Called for every finished search call while the stream is still running. */
  onToolCall?: (call: ToolCallRecord) => void;
  /** Test hooks: replace the wait between attempts and the jitter source. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
};

export type ClientResult = {
  response: XaiResponse;
  /** `x-request-id` response header: quote it to xAI support. */
  requestId: string | null;
  httpStatus: number;
  /** How many HTTP requests this call made (1 = no retry). */
  attempts: number;
};

/* ------------------------------------------------------------------------------------------------
 * Errors
 * ---------------------------------------------------------------------------------------------- */

type XaiErrorInit = {
  status?: number | null;
  providerCode?: string | null;
  requestId?: string | null;
  responseId?: string | null;
  retryAfterMs?: number | null;
  sawOutput?: boolean;
  usage?: UsageSummary | null;
  attempts?: number;
  cause?: unknown;
};

/**
 * A failed provider request. It IS a ProviderError (the rest of the application only needs `kind`),
 * with the extra facts the ledger records.
 */
export class XaiError extends ProviderError {
  /** The provider's own error code, e.g. "not-found" or "invalid_request_error". */
  readonly providerCode: string | null;
  readonly requestId: string | null;
  readonly responseId: string | null;
  /** True when the provider had started producing output before the failure (it may have been billed). */
  readonly sawOutput: boolean;
  /** Usage reported with the failure, when the provider included it. */
  readonly usage: UsageSummary | null;
  /** HTTP requests made before giving up. 0 = nothing was sent. */
  attempts: number;

  constructor(kind: ProviderErrorKind, message: string, init: XaiErrorInit = {}) {
    super(kind, message, {
      status: init.status ?? null,
      retryAfterSeconds: init.retryAfterMs == null ? null : Math.ceil(init.retryAfterMs / 1000),
      cause: init.cause,
    });
    this.providerCode = init.providerCode ?? null;
    this.requestId = init.requestId ?? null;
    this.responseId = init.responseId ?? null;
    this.sawOutput = init.sawOutput ?? false;
    this.usage = init.usage ?? null;
    this.attempts = init.attempts ?? 0;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneLine(text: string, max = MAX_ERROR_MESSAGE): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Read an error body. Two JSON shapes exist — flat `{"code":"not-found","error":"<message>"}` and
 * nested `{"error":{"message","code","type","param"}}` — and some failures return plain text.
 */
export function parseErrorBody(text: string): { message: string; code: string | null } {
  const trimmed = text.trim();
  try {
    const body: unknown = JSON.parse(trimmed);
    if (isRecord(body)) {
      const nested = isRecord(body.error) ? body.error : null;
      const message = nested ? nested.message : typeof body.error === "string" ? body.error : body.message;
      const rawCode = nested ? (nested.code ?? nested.type) : (body.code ?? body.type);
      const code = rawCode === null || rawCode === undefined ? null : oneLine(String(rawCode), 80);
      if (typeof message === "string" && message.trim() !== "") return { message: oneLine(message), code };
      if (code) return { message: `error code ${code}`, code };
    }
  } catch {
    // not JSON
  }
  if (trimmed === "") return { message: "empty error body", code: null };
  if (trimmed.startsWith("<")) return { message: "non-JSON error page", code: null };
  return { message: oneLine(trimmed, 300), code: null };
}

/** `Retry-After` is either seconds or an HTTP date. Returns milliseconds, or null when absent or unreadable. */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | null {
  if (!header || header.trim() === "") return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

// Words that say "the account cannot pay", wherever they appear.
const BILLING_CLEAR =
  /\b(spending[ -]limit|spend[ -]limit|billing[ -]limit|monthly (spend|budget|usage) (limit|cap)|payment required|insufficient[ _](funds|balance|credits?|quota)|out of (credits?|funds)|no (remaining |available )?credits?|credits? (are |is |have been |has been )?(exhausted|depleted|used up|spent)|(exhausted|depleted|used up|run out of|ran out of) (your |all |its |the |their )*(prepaid )?(credits?|balance|funds))\b/i;
// Weaker hints. A rate-limit message may mention the billing page, so these never count on a 429.
const BILLING_HINT = /\b(credits?|billing|prepaid|payment)\b/i;

/**
 * The status code of a credit-exhaustion rejection is not documented, so the message decides.
 * A wrong "billing" verdict would pause all paid background work, so a 429 needs unmistakable wording.
 */
export function looksLikeBilling(status: number, text: string): boolean {
  if (status === 402) return true;
  if (status < 400 || status >= 500) return false;
  if (BILLING_CLEAR.test(text)) return true;
  return status !== 429 && BILLING_HINT.test(text);
}

function mentionsMissingModel(text: string): boolean {
  return /\bmodel\b/i.test(text) && /(does not exist|do not have access|does not have access|not found|not available|unavailable|unknown|unsupported|not supported|deprecated|retired|no longer)/i.test(text);
}

/** Map an HTTP failure onto the application's error vocabulary. */
export function classifyHttpError(status: number, message: string, code: string | null): ProviderErrorKind {
  const text = `${code ?? ""} ${message}`;
  if (looksLikeBilling(status, text)) return "billing";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limited";
  if (status === 408) return "timeout";
  if (status === 503 || status === 529) return "overloaded";
  if (status >= 500) return "server";
  // The API answers 400 (not 401) when "an incorrect API key was supplied".
  if (status === 400 && /api[ _-]?key/i.test(text)) return "auth";
  if (mentionsMissingModel(text)) return "model_unavailable";
  return "invalid_request";
}

/** Errors that arrive inside the stream carry a code and sometimes a status, but no HTTP status line. */
function classifyStreamError(status: number | null, message: string, code: string | null): ProviderErrorKind {
  if (status !== null && status >= 400) return classifyHttpError(status, message, code);
  const text = `${code ?? ""} ${message}`;
  if (BILLING_CLEAR.test(text)) return "billing";
  if (/rate[ _-]?limit|too many requests/i.test(text)) return "rate_limited";
  if (/overload|capacity|temporarily unavailable/i.test(text)) return "overloaded";
  if (mentionsMissingModel(text)) return "model_unavailable";
  if (/invalid[ _-]?(request|prompt|argument|schema)|unsupported|content[ _-]?(policy|filter)|safety/i.test(text)) return "invalid_request";
  return "server";
}

/* ------------------------------------------------------------------------------------------------
 * Server-sent events
 * ---------------------------------------------------------------------------------------------- */

export type SseFrame = { event: string; data: string };

function parseFrame(block: string): SseFrame | null {
  let event = "";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue; // blank line or comment
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return event !== "" || data.length > 0 ? { event, data: data.join("\n") } : null;
}

/**
 * Incremental parser for `event: <type>\ndata: <json>\n\n` frames.
 * Text can be pushed in pieces of any size: a piece may end in the middle of a line, of a frame,
 * or between the two characters of a CRLF line ending.
 */
export class SseParser {
  private buffer = "";

  push(text: string): SseFrame[] {
    if (text === "") return [];
    // A lone CR at the very end may be the first half of CRLF: leave it until the next piece arrives.
    this.buffer = (this.buffer + text).replace(/\r\n|\r(?=[^\n])/g, "\n");
    const frames: SseFrame[] = [];
    for (let end = this.buffer.indexOf("\n\n"); end !== -1; end = this.buffer.indexOf("\n\n")) {
      const frame = parseFrame(this.buffer.slice(0, end));
      this.buffer = this.buffer.slice(end + 2);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  /** The stream ended: whatever is left is the last frame (possibly cut off). */
  flush(): SseFrame[] {
    const rest = this.buffer.replace(/\r/g, "\n");
    this.buffer = "";
    const frame = parseFrame(rest);
    return frame ? [frame] : [];
  }
}

/** Rejects when the signal aborts, so a read that would otherwise hang can be abandoned. */
function rejectOnAbort(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  let onAbort: () => void = () => undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => undefined); // nobody may be waiting any more when it fires
  return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

async function* readSse(body: ReadableStream<Uint8Array>, signal: AbortSignal, onChunk: () => void): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder(); // keeps a split multi-byte character until its remaining bytes arrive
  const parser = new SseParser();
  const aborted = rejectOnAbort(signal);
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), aborted.promise]);
      if (done) break;
      onChunk();
      for (const frame of parser.push(decoder.decode(value, { stream: true }))) yield frame;
    }
    for (const frame of parser.push(decoder.decode())) yield frame;
    for (const frame of parser.flush()) yield frame;
  } finally {
    aborted.dispose();
    void reader.cancel().catch(() => undefined);
  }
}

/* ------------------------------------------------------------------------------------------------
 * One attempt
 * ---------------------------------------------------------------------------------------------- */

function isOutputItem(value: unknown): value is XaiOutputItem {
  return isRecord(value) && typeof value.type === "string";
}

function toResponse(raw: unknown, fallbackStatus: string, collected: XaiOutputItem[]): XaiResponse | null {
  if (!isRecord(raw)) return null;
  const listed = Array.isArray(raw.output) ? raw.output.filter(isOutputItem) : [];
  const details = isRecord(raw.incomplete_details) ? raw.incomplete_details : null;
  const completedAt = typeof raw.completed_at === "number" && Number.isFinite(raw.completed_at) && raw.completed_at > 0 ? new Date(raw.completed_at * 1000) : null;
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    model: typeof raw.model === "string" && raw.model !== "" ? raw.model : null,
    status: typeof raw.status === "string" && raw.status !== "" ? raw.status : fallbackStatus,
    incompleteReason: details && typeof details.reason === "string" ? details.reason : null,
    // The terminal event is documented to carry every output item. Should it ever arrive without
    // them, the items seen while streaming are used instead of losing a paid response.
    output: listed.length > 0 ? listed : collected,
    usage: isRecord(raw.usage) ? raw.usage : null,
    completedAt,
  };
}

type AttemptContext = {
  deadline: number;
  timeoutMs: number;
  idleTimeoutMs: number;
  signal?: AbortSignal;
  clientRequestId?: string;
  onToolCall?: (call: ToolCallRecord) => void;
};

type AttemptResult = { response: XaiResponse; requestId: string | null; httpStatus: number };

async function attemptOnce(body: string, apiKey: string, ctx: AttemptContext): Promise<AttemptResult> {
  const controller = new AbortController();
  let stopped: "caller" | "deadline" | "idle" | null = null;
  const stop = (why: "caller" | "deadline" | "idle") => {
    stopped ??= why;
    controller.abort();
  };
  const onCallerAbort = () => stop("caller");
  if (ctx.signal?.aborted) onCallerAbort();
  else ctx.signal?.addEventListener("abort", onCallerAbort, { once: true });

  const overall = setTimeout(() => stop("deadline"), Math.max(0, ctx.deadline - Date.now()));
  let idle: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stop("idle"), ctx.idleTimeoutMs);
  };

  let requestId: string | null = null;
  let responseId: string | null = null;
  let httpStatus: number | null = null;
  let sawOutput = false;
  const collected: XaiOutputItem[] = [];
  const fail = (kind: ProviderErrorKind, message: string, init: XaiErrorInit = {}) =>
    new XaiError(kind, message, { status: httpStatus, requestId, responseId, sawOutput, ...init });

  try {
    touch();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    if (ctx.clientRequestId) headers["x-client-request-id"] = ctx.clientRequestId;

    const res = await fetch(`${XAI_BASE_URL}/responses`, { method: "POST", headers, body, signal: controller.signal });
    httpStatus = res.status;
    requestId = res.headers.get("x-request-id");

    if (!res.ok) {
      let raw = "";
      try {
        raw = await res.text();
      } catch (error) {
        if (stopped) throw error;
      }
      const parsed = parseErrorBody(raw);
      throw fail(classifyHttpError(res.status, parsed.message, parsed.code), `xAI HTTP ${res.status}: ${parsed.message}`, {
        providerCode: parsed.code,
        retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
      });
    }
    if (!res.body) throw fail("network", "xAI returned no response body.");

    for await (const frame of readSse(res.body, controller.signal, touch)) {
      if (frame.data === "[DONE]") break; // not sent by the Responses API today; tolerated
      if (frame.data === "") continue; // e.g. "event: ping" without a data line
      let event: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(frame.data);
        if (!isRecord(parsed)) continue;
        event = parsed;
      } catch {
        continue; // a cut-off final frame; reported below as a stream without an ending
      }
      const type = frame.event !== "" ? frame.event : typeof event.type === "string" ? event.type : "";

      if (type === "response.created" || type === "response.in_progress") {
        if (isRecord(event.response) && typeof event.response.id === "string") responseId = event.response.id;
        continue;
      }
      if (type === "response.completed" || type === "response.incomplete") {
        const response = toResponse(event.response, type === "response.completed" ? "completed" : "incomplete", collected);
        if (!response) throw fail("incomplete", `xAI sent ${type} without a response object.`, { sawOutput: true });
        return { response, requestId, httpStatus: res.status };
      }
      if (type === "response.failed" || type === "error") {
        // "error" carries code/status/message flat or under "error"; "response.failed" carries response.error.
        const failed = isRecord(event.response) ? event.response : null;
        const detail = (failed && isRecord(failed.error) ? failed.error : null) ?? (isRecord(event.error) ? event.error : null) ?? event;
        const status = typeof detail.status === "number" ? detail.status : typeof event.status === "number" ? event.status : null;
        const code = detail.code === null || detail.code === undefined ? null : oneLine(String(detail.code), 80);
        const message = typeof detail.message === "string" && detail.message.trim() !== "" ? oneLine(detail.message) : code ? `error code ${code}` : "no details given";
        throw fail(classifyStreamError(status, message, code), `xAI stream ${type}: ${message}`, {
          status: status ?? httpStatus,
          providerCode: code,
          responseId: failed && typeof failed.id === "string" ? failed.id : responseId,
          usage: failed && isRecord(failed.usage) ? extractUsage(failed.usage) : null,
        });
      }
      if (type === "ping" || !type.startsWith("response.")) continue;

      // Anything else is the provider producing output: reasoning, a search call, answer text.
      sawOutput = true;
      if (type === "response.output_item.done" && isOutputItem(event.item)) {
        collected.push(event.item);
        const call = toToolCall(event.item);
        if (call) ctx.onToolCall?.(call);
      }
    }
    throw fail("incomplete", "The xAI stream ended before the response was finished.");
  } catch (error) {
    if (error instanceof XaiError) throw error;
    if (stopped === "caller") throw fail("aborted", "The request to xAI was cancelled.", { cause: error });
    if (stopped === "deadline") throw fail("timeout", `xAI did not finish within ${ctx.timeoutMs} ms.`, { cause: error });
    if (stopped === "idle") throw fail("timeout", `xAI sent nothing for ${ctx.idleTimeoutMs} ms.`, { cause: error });
    throw fail("network", `Could not reach xAI: ${oneLine(error instanceof Error ? error.message : String(error), 300)}`, { cause: error });
  } finally {
    clearTimeout(overall);
    clearTimeout(idle);
    ctx.signal?.removeEventListener("abort", onCallerAbort);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Retries
 * ---------------------------------------------------------------------------------------------- */

/**
 * A rate limit means the request was not run, so repeating it is always safe.
 * Server trouble is repeated only while the provider had produced nothing: once reasoning, a search
 * or answer text has started, the work may already be billed and a repeat would pay for it twice.
 */
function isRetryable(error: XaiError): boolean {
  if (error.sawOutput) return false;
  return error.kind === "rate_limited" || error.kind === "server" || error.kind === "overloaded" || error.kind === "network" || error.kind === "incomplete";
}

function backoffMs(error: XaiError, attempt: number, random: () => number): number {
  if (error.retryAfterSeconds !== null) return Math.min(error.retryAfterSeconds * 1000, MAX_RETRY_AFTER_MS);
  const [initial, max] = error.kind === "rate_limited" ? [1_000, 30_000] : [250, 8_000];
  return Math.round(Math.min(max, initial * 2 ** attempt) * (0.5 + random() * 0.5));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new XaiError("aborted", "The request to xAI was cancelled."));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new XaiError("aborted", "The request to xAI was cancelled."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Send one request to the Responses API and return the finished response.
 *
 * A response with status "incomplete" is RETURNED, not thrown: it was billed, and the caller must be
 * able to record its usage before deciding what to do with it.
 * Every failure is an XaiError (a ProviderError).
 */
export async function createResponse(request: XaiRequest, options: ClientOptions = {}): Promise<ClientResult> {
  const apiKey = env.xaiApiKey();
  if (!apiKey) throw new XaiError("not_configured", "No xAI API key is configured on this deployment (XAI_API_KEY).");
  if (options.signal?.aborted) throw new XaiError("aborted", "The request to xAI was cancelled before it was sent.");

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const wait = options.sleep ?? sleep;
  const random = options.random ?? Math.random;
  const deadline = Date.now() + timeoutMs;
  // Always streamed (no header timeout, and the last event holds the whole response); never stored.
  const body = JSON.stringify({ ...request, store: false, stream: true });

  for (let attempt = 0; ; attempt++) {
    let failure: XaiError;
    try {
      const done = await attemptOnce(body, apiKey, {
        deadline,
        timeoutMs,
        idleTimeoutMs,
        signal: options.signal,
        clientRequestId: options.clientRequestId,
        onToolCall: options.onToolCall,
      });
      return { ...done, attempts: attempt + 1 };
    } catch (error) {
      failure = error instanceof XaiError ? error : new XaiError("network", `Could not reach xAI: ${oneLine(String(error), 300)}`, { cause: error });
      failure.attempts = attempt + 1;
    }
    if (!isRetryable(failure) || attempt >= maxRetries || options.signal?.aborted) throw failure;
    const delay = backoffMs(failure, attempt, random);
    // Waiting past the budget helps nobody: hand the failure (with its Retry-After) to the job queue.
    if (Date.now() + delay >= deadline) throw failure;
    try {
      await wait(delay, options.signal);
    } catch (error) {
      const cancelled = error instanceof XaiError ? error : new XaiError("aborted", "The request to xAI was cancelled.", { cause: error });
      cancelled.attempts = attempt + 1;
      throw cancelled;
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Reading a response
 * ---------------------------------------------------------------------------------------------- */

function messageParts(response: XaiResponse): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  for (const item of response.output) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) if (isRecord(part)) parts.push(part);
  }
  return parts;
}

/** The answer text: the JSON document when a json_schema format was requested. */
export function outputText(response: XaiResponse): string {
  return messageParts(response)
    .filter((part) => part.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");
}

/** The model's refusal message, if it declined to answer. */
export function refusalOf(response: XaiResponse): string | null {
  for (const part of messageParts(response)) {
    if (part.type === "refusal" && typeof part.refusal === "string" && part.refusal.trim() !== "") return oneLine(part.refusal, 300);
  }
  return null;
}

/**
 * Source URLs the PROVIDER attached to the answer (`url_citation` annotations), in order, without repeats.
 * This is the only citation list the application trusts: nothing here comes from the model's own JSON.
 */
export function extractCitations(response: XaiResponse): string[] {
  const urls = new Set<string>();
  for (const part of messageParts(response)) {
    if (part.type !== "output_text" || !Array.isArray(part.annotations)) continue;
    for (const annotation of part.annotations) {
      if (!isRecord(annotation) || annotation.type !== "url_citation" || typeof annotation.url !== "string") continue;
      const url = annotation.url.trim();
      if (url !== "" && url.length <= 2048) urls.add(url);
    }
  }
  return [...urls];
}

function toToolCall(item: XaiOutputItem): ToolCallRecord | null {
  if (item.type !== "custom_tool_call") return null;
  const callId = typeof item.call_id === "string" ? item.call_id : "";
  const name = typeof item.name === "string" ? item.name : "";
  // X search calls are custom tool calls whose call id starts with "xs_" ("as_" is attachment search).
  if (!callId.startsWith("xs_") && !name.startsWith("x_")) return null;
  let args = "";
  if (typeof item.input === "string") args = item.input;
  else if (item.input !== null && item.input !== undefined) {
    try {
      args = JSON.stringify(item.input);
    } catch {
      args = "";
    }
  }
  return { name: name || "unknown", arguments: args };
}

/** The X searches the model ran, in order. The tool's results are never returned by the API. */
export function extractToolCalls(response: XaiResponse): ToolCallRecord[] {
  const calls: ToolCallRecord[] = [];
  for (const item of response.output) {
    const call = toToolCall(item);
    if (call) calls.push(call);
  }
  return calls;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/** Read a usage object (Responses naming, with the Chat Completions names accepted as a fallback). */
export function extractUsage(usage: unknown): UsageSummary {
  if (!isRecord(usage)) return { ...EMPTY_USAGE };
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : null;
  const outputDetails = isRecord(usage.output_tokens_details)
    ? usage.output_tokens_details
    : isRecord(usage.completion_tokens_details)
      ? usage.completion_tokens_details
      : null;
  const tools = isRecord(usage.server_side_tool_usage_details) ? usage.server_side_tool_usage_details : null;

  let toolUsage: Record<string, number> | null = null;
  if (tools) {
    toolUsage = {};
    for (const [key, value] of Object.entries(tools)) {
      const n = count(value);
      if (n !== null) toolUsage[key] = n;
    }
  }

  let costTicks = count(usage.cost_in_usd_ticks);
  if (costTicks === null) {
    const nano = count(usage.cost_in_nano_usd); // same amount in another unit: 1 nano-USD = 10 ticks
    if (nano !== null) costTicks = nano * 10;
  }

  return {
    inputTokens: count(usage.input_tokens) ?? count(usage.prompt_tokens),
    cachedInputTokens: inputDetails ? count(inputDetails.cached_tokens) : null,
    outputTokens: count(usage.output_tokens) ?? count(usage.completion_tokens),
    reasoningTokens: outputDetails ? count(outputDetails.reasoning_tokens) : null,
    totalTokens: count(usage.total_tokens),
    costTicks,
    searchCalls: tools ? count(tools.x_search_calls) : null,
    postsFetched: tools ? count(tools.x_posts_fetched) : null,
    usersFetched: tools ? count(tools.x_users_fetched) : null,
    serverToolCalls: count(usage.num_server_side_tools_used),
    toolUsage,
  };
}

export function ticksToUsd(ticks: number): number {
  return ticks / TICKS_PER_USD;
}

/* ------------------------------------------------------------------------------------------------
 * Model text → data
 * ---------------------------------------------------------------------------------------------- */

const CITATION_MARKUP = /\s*<citation\b[^>]*\/>|\s*\[\[\d+\]\]\([^)\s]*\)|<\/?citation\b[^>]*>/g;

/**
 * Grok sometimes leaks citation markup into JSON string values: `<citation id="web:3"/>` or `[[3]](url)`.
 * Remove it, together with the space in front of it. Text without markup is returned untouched.
 */
export function stripCitationMarkup(text: string): string {
  if (!text.includes("<citation") && !text.includes("</citation") && !text.includes("[[")) return text;
  return text.replace(CITATION_MARKUP, "");
}

/** stripCitationMarkup for every string inside a parsed JSON value. */
export function stripCitationMarkupDeep(value: unknown): unknown {
  if (typeof value === "string") return stripCitationMarkup(value);
  if (Array.isArray(value)) return value.map(stripCitationMarkupDeep);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) out[key] = stripCitationMarkupDeep(inner);
    return out;
  }
  return value;
}

/**
 * Parse the model's answer as JSON. The answer is normally exactly one JSON document; this also copes
 * with a code fence around it and with citation markup that broke the document.
 */
export function parseJsonOutput(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false };
  const candidates = [trimmed];
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  if (unfenced !== trimmed) candidates.push(unfenced);
  const unmarked = unfenced.replace(CITATION_MARKUP, "");
  if (unmarked !== unfenced) candidates.push(unmarked);
  const start = unmarked.search(/[{[]/);
  const end = Math.max(unmarked.lastIndexOf("}"), unmarked.lastIndexOf("]"));
  if (start !== -1 && end > start) candidates.push(unmarked.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) as unknown };
    } catch {
      // try the next reading
    }
  }
  return { ok: false };
}

/* ------------------------------------------------------------------------------------------------
 * Key check (free: no model is called)
 * ---------------------------------------------------------------------------------------------- */

export type KeyInfo = {
  name: string | null;
  /** As redacted by the provider, e.g. "xai-...b14o". Never the key itself. */
  redactedKey: string | null;
  teamBlocked: boolean;
  keyBlocked: boolean;
  keyDisabled: boolean;
};

/** `GET /v1/api-key`: says whether the configured key exists and is allowed to work. */
export async function fetchKeyInfo(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<KeyInfo> {
  const apiKey = env.xaiApiKey();
  if (!apiKey) throw new XaiError("not_configured", "No xAI API key is configured on this deployment (XAI_API_KEY).");

  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  let stopped: "caller" | "deadline" | null = null;
  const onCallerAbort = () => {
    stopped ??= "caller";
    controller.abort();
  };
  if (options.signal?.aborted) onCallerAbort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    stopped ??= "deadline";
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetch(`${XAI_BASE_URL}/api-key`, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal });
    const raw = await res.text();
    if (!res.ok) {
      const parsed = parseErrorBody(raw);
      throw new XaiError(classifyHttpError(res.status, parsed.message, parsed.code), `xAI HTTP ${res.status}: ${parsed.message}`, {
        status: res.status,
        providerCode: parsed.code,
        requestId: res.headers.get("x-request-id"),
        attempts: 1,
      });
    }
    let body: unknown = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    if (!isRecord(body)) throw new XaiError("parse", "xAI returned an unreadable answer to the key check.", { status: res.status, attempts: 1 });
    return {
      name: typeof body.name === "string" && body.name !== "" ? oneLine(body.name, 120) : null,
      redactedKey: typeof body.redacted_api_key === "string" && body.redacted_api_key !== "" ? oneLine(body.redacted_api_key, 60) : null,
      teamBlocked: body.team_blocked === true,
      keyBlocked: body.api_key_blocked === true,
      keyDisabled: body.api_key_disabled === true,
    };
  } catch (error) {
    if (error instanceof XaiError) throw error;
    if (stopped === "caller") throw new XaiError("aborted", "The key check was cancelled.", { cause: error, attempts: 1 });
    if (stopped === "deadline") throw new XaiError("timeout", `xAI did not answer the key check within ${timeoutMs} ms.`, { cause: error, attempts: 1 });
    throw new XaiError("network", `Could not reach xAI: ${oneLine(error instanceof Error ? error.message : String(error), 300)}`, { cause: error, attempts: 1 });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}
