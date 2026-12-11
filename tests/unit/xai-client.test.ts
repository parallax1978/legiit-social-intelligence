/**
 * The low-level xAI client and the price table.
 *
 * Nothing here touches the network: the global `fetch` is replaced, and the bodies it returns are
 * built from the response, streaming and error shapes recorded in docs/notes/XAI_NOTES.md.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderError, type ProviderErrorKind } from "@/lib/errors";
import {
  classifyHttpError,
  createResponse,
  EMPTY_USAGE,
  extractCitations,
  extractToolCalls,
  extractUsage,
  fetchKeyInfo,
  looksLikeBilling,
  outputText,
  parseErrorBody,
  parseJsonOutput,
  parseRetryAfter,
  refusalOf,
  SseParser,
  stripCitationMarkup,
  stripCitationMarkupDeep,
  ticksToUsd,
  XaiError,
  type SseFrame,
  type XaiOutputItem,
  type XaiRequest,
  type XaiResponse,
} from "@/lib/xai/client";
import { estimateCostUsd, priceFor, resolveCost } from "@/lib/xai/pricing";
import type { ToolCallRecord } from "@/lib/xai/types";

/* ------------------------------------------------------------------------------------------------
 * Fixtures in the shapes the notes record
 * ---------------------------------------------------------------------------------------------- */

const encoder = new TextEncoder();
const RESPONSE_ID = "5808284d-ae14-9981-9289-73515f67ebda";

/** One server-sent event as the API writes it. */
function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Cut text into byte pieces of a fixed size: pieces end mid-line, mid-event and mid-character. */
function pieces(text: string, size: number): Uint8Array[] {
  const bytes = encoder.encode(text);
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.slice(at, at + size));
  return out;
}

const CREATED = sse("response.created", {
  sequence_number: 0,
  type: "response.created",
  response: { id: RESPONSE_ID, model: "grok-4.7", object: "response", status: "in_progress", output: [], temperature: 0.7, top_p: 0.95, store: true, usage: null },
});
const REASONING_DELTA = sse("response.reasoning_summary_text.delta", {
  sequence_number: 4,
  type: "response.reasoning_summary_text.delta",
  delta: "The user asked for a",
  item_id: `rs_${RESPONSE_ID}`,
  output_index: 0,
  summary_index: 0,
});
const TEXT_DELTA = sse("response.output_text.delta", {
  sequence_number: 21,
  type: "response.output_text.delta",
  delta: "Neural",
  item_id: `msg_${RESPONSE_ID}`,
  output_index: 1,
  content_index: 0,
  logprobs: [],
});

const TOOL_CALL = {
  type: "custom_tool_call",
  id: "ctc_1",
  call_id: "xs_call_1",
  name: "x_keyword_search",
  input: '{"query":"(acme) min_faves:5 -is:retweet"}',
  status: "completed",
};
const TOOL_CALL_DONE = sse("response.output_item.done", { sequence_number: 9, type: "response.output_item.done", output_index: 1, item: TOOL_CALL });

const USAGE = {
  input_tokens: 1270,
  input_tokens_details: { cached_tokens: 1152 },
  output_tokens: 294,
  output_tokens_details: { reasoning_tokens: 252 },
  total_tokens: 1564,
  num_sources_used: 0,
  num_server_side_tools_used: 2,
  cost_in_usd_ticks: 25_760_000,
  server_side_tool_usage_details: {
    web_search_calls: 0,
    x_search_calls: 2,
    x_posts_fetched: 44,
    x_users_fetched: 3,
    code_interpreter_calls: 0,
    file_search_calls: 0,
    mcp_calls: 0,
    document_search_calls: 0,
    image_generation_calls: 0,
  },
};

/** The streaming example of the docs: token counts and the exact cost, no tool details. */
const STREAMED_USAGE = {
  input_tokens: 1270,
  input_tokens_details: { cached_tokens: 1152 },
  output_tokens: 294,
  output_tokens_details: { reasoning_tokens: 252 },
  total_tokens: 1564,
};

// Non-ASCII characters on purpose: their bytes get split across chunks.
const ANSWER_TEXT = '{"posts":[{"post_id":"1975607901571199086","username":"acme","text":"Café ☕ — naïve façade","created_at":"2025-10-07T09:12:00Z"}]}';
const CITATION = { type: "url_citation", url: "https://x.com/i/status/1975607901571199086", start_index: 208, end_index: 235, title: "1" };

function message(text: string, annotations: unknown[] = []): XaiOutputItem {
  return { type: "message", id: `msg_${RESPONSE_ID}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, logprobs: [], annotations }] };
}

function fullResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RESPONSE_ID,
    object: "response",
    created_at: 1781829888,
    completed_at: 1781829890,
    model: "grok-4.7",
    status: "completed",
    incomplete_details: null,
    error: null,
    output: [{ type: "reasoning", id: "rs_1", status: "completed", summary: [], encrypted_content: "opaque" }, TOOL_CALL, message(ANSWER_TEXT, [CITATION])],
    usage: USAGE,
    store: false,
    ...overrides,
  };
}

function completed(response: unknown = fullResponse()): string {
  return sse("response.completed", { sequence_number: 66, type: "response.completed", response });
}

/** The reduced response the client hands to the rest of the provider layer. */
function reduced(output: XaiOutputItem[], extra: Partial<XaiResponse> = {}): XaiResponse {
  return { id: RESPONSE_ID, model: "grok-4.7", status: "completed", incompleteReason: null, output, usage: null, completedAt: null, ...extra };
}

const FLAT_404 =
  '{"code":"not-found","error":"The model grok-4-1-fast-reasoning does not exist or your team 0f0f0f0f does not have access to it. If you believe this is a mistake, please contact support and quote your team ID and the model name."}';
const NESTED_400 =
  '{"type":"error","status":400,"error":{"type":"invalid_request_error","code":"previous_response_not_found","message":"Previous response with id \'resp_1\' was not found.","param":"previous_response_id"}}';
const STREAM_503 = sse("error", { type: "error", code: "service_unavailable", status: 503, message: "Service temporarily unavailable" });

const REQUEST: XaiRequest = {
  model: "grok-4.7",
  input: [
    { role: "system", content: "You are a careful copyist." },
    { role: "user", content: "Find posts." },
  ],
  reasoning: { effort: "low" },
};

/* ------------------------------------------------------------------------------------------------
 * A stand-in for fetch
 * ---------------------------------------------------------------------------------------------- */

type StreamInit = { status?: number; headers?: Record<string, string>; keepOpen?: boolean };

function streamResponse(chunks: ReadonlyArray<string | Uint8Array>, init: StreamInit = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      if (!init.keepOpen) controller.close();
    },
  });
  return new Response(body, { status: init.status ?? 200, headers: { "content-type": "text/event-stream", "x-request-id": "req_test_1", ...init.headers } });
}

/** A stream that keeps sending keep-alive pings and never finishes. */
function drippingResponse(everyMs: number): Response {
  let timer: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(CREATED));
      timer = setInterval(() => controller.enqueue(encoder.encode("event: ping\n\n")), everyMs);
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function errorResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "x-request-id": "req_test_err", ...headers } });
}

/** Like the real fetch, a request that never answers ends when its signal aborts. */
function neverAnswers(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
  });
}

type Reply = Response | Error | ((init: RequestInit) => Response | Promise<Response>);
type FetchCall = { url: string; init: RequestInit };

function mockFetch(...replies: Reply[]): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const queue = [...replies];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    calls.push({ url: String(input), init });
    const next = queue.shift();
    if (next === undefined) throw new Error("fetch was called more often than the test expected");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(init) : next;
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

function sentBody(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

async function failure(pending: Promise<unknown>): Promise<XaiError> {
  try {
    await pending;
  } catch (error) {
    if (error instanceof XaiError) return error;
    throw error;
  }
  throw new Error("the call was expected to fail");
}

/** Records the waits between attempts instead of waiting. */
function recordedSleep(): { waits: number[]; sleep: (ms: number) => Promise<void> } {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

beforeEach(() => {
  vi.stubEnv("XAI_API_KEY", "xai-unit-test-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------------------------------------
 * Server-sent events
 * ---------------------------------------------------------------------------------------------- */

describe("SseParser", () => {
  const STREAM = CREATED + ": keep-alive comment\n\n" + "event: ping\n\n" + TEXT_DELTA + completed();

  it("reads complete frames and skips comments", () => {
    const frames = new SseParser().push(STREAM);
    expect(frames.map((frame) => frame.event)).toEqual(["response.created", "ping", "response.output_text.delta", "response.completed"]);
    expect(frames[1]).toEqual({ event: "ping", data: "" });
    expect(JSON.parse(frames[2].data)).toMatchObject({ delta: "Neural", sequence_number: 21 });
    expect(JSON.parse(frames[3].data)).toMatchObject({ response: { id: RESPONSE_ID, status: "completed" } });
  });

  it("gives the same frames however the text is cut", () => {
    const whole = new SseParser().push(STREAM);
    for (const size of [1, 2, 3, 7, 64, 1000]) {
      const parser = new SseParser();
      const frames: SseFrame[] = [];
      for (let at = 0; at < STREAM.length; at += size) frames.push(...parser.push(STREAM.slice(at, at + size)));
      frames.push(...parser.flush());
      expect(frames).toEqual(whole);
    }
  });

  it("handles CRLF line endings, also when a chunk ends between the two characters", () => {
    const parser = new SseParser();
    const frames = [...parser.push("event: a\r"), ...parser.push("\ndata: 1\r\n\r"), ...parser.push("\nevent: b\r\ndata: 2\r\n\r\n")];
    expect(frames).toEqual([
      { event: "a", data: "1" },
      { event: "b", data: "2" },
    ]);
  });

  it("joins multi-line data and accepts a frame without an event name", () => {
    expect(new SseParser().push('data: {"a":\ndata: 1}\n\ndata:tight\n\n')).toEqual([
      { event: "", data: '{"a":\n1}' },
      { event: "", data: "tight" },
    ]);
  });

  it("returns what is left when the stream ends without a blank line", () => {
    const parser = new SseParser();
    expect(parser.push('event: response.completed\ndata: {"cut":')).toEqual([]);
    expect(parser.flush()).toEqual([{ event: "response.completed", data: '{"cut":' }]);
    expect(parser.flush()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * createResponse: the request and the happy path
 * ---------------------------------------------------------------------------------------------- */

describe("createResponse", () => {
  it.each([1, 7, 4096])("sends one streamed, unstored request and reads the answer from %i-byte chunks", async (size) => {
    const stream = CREATED + REASONING_DELTA + TOOL_CALL_DONE + "event: ping\n\n" + TEXT_DELTA + completed();
    const { calls } = mockFetch(streamResponse(pieces(stream, size)));
    const seen: ToolCallRecord[] = [];

    const result = await createResponse(REQUEST, { clientRequestId: "call-123", onToolCall: (call) => seen.push(call) });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.x.ai/v1/responses");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers).toEqual({
      Authorization: "Bearer xai-unit-test-key",
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "x-client-request-id": "call-123",
    });
    const body = sentBody(calls[0]);
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.model).toBe("grok-4.7");
    expect(body.input).toEqual(REQUEST.input);
    expect(body.reasoning).toEqual({ effort: "low" });

    expect(result.attempts).toBe(1);
    expect(result.httpStatus).toBe(200);
    expect(result.requestId).toBe("req_test_1");
    expect(result.response).toMatchObject({ id: RESPONSE_ID, model: "grok-4.7", status: "completed", incompleteReason: null });
    expect(result.response.completedAt?.getTime()).toBe(1781829890 * 1000);
    expect(outputText(result.response)).toBe(ANSWER_TEXT);
    expect(seen).toEqual([{ name: "x_keyword_search", arguments: '{"query":"(acme) min_faves:5 -is:retweet"}' }]);
  });

  it("never lets a caller turn storing on or streaming off", async () => {
    const { calls } = mockFetch(streamResponse([CREATED, completed()]));
    const sneaky = { ...REQUEST, store: true, stream: false } as XaiRequest;
    await createResponse(sneaky);
    expect(sentBody(calls[0])).toMatchObject({ store: false, stream: true });
    expect(calls[0].init.headers).not.toHaveProperty("x-client-request-id");
  });

  it("returns a response that ended early instead of throwing, so its usage can be recorded", async () => {
    const response = fullResponse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    const { calls } = mockFetch(streamResponse([CREATED, TEXT_DELTA, sse("response.incomplete", { sequence_number: 40, type: "response.incomplete", response })]));

    const result = await createResponse(REQUEST);

    expect(result.response.status).toBe("incomplete");
    expect(result.response.incompleteReason).toBe("max_output_tokens");
    expect(extractUsage(result.response.usage).costTicks).toBe(25_760_000);
    expect(calls).toHaveLength(1);
  });

  it("understands a terminal event without an event line, and tolerates unknown events and [DONE]", async () => {
    const stream =
      CREATED +
      sse("response.some_future_event", { type: "response.some_future_event" }) +
      "data: not json at all\n\n" +
      `data: ${JSON.stringify({ sequence_number: 66, type: "response.completed", response: fullResponse() })}\n\n` +
      "data: [DONE]\n\n";
    mockFetch(streamResponse(pieces(stream, 11)));

    const result = await createResponse(REQUEST);

    expect(result.response.status).toBe("completed");
    expect(outputText(result.response)).toBe(ANSWER_TEXT);
  });

  it("keeps the items seen while streaming when the terminal event lists none", async () => {
    const stream =
      CREATED + TOOL_CALL_DONE + sse("response.output_item.done", { type: "response.output_item.done", item: message(ANSWER_TEXT, [CITATION]) }) + completed(fullResponse({ output: [] }));
    mockFetch(streamResponse([stream]));

    const { response } = await createResponse(REQUEST);

    expect(extractToolCalls(response)).toHaveLength(1);
    expect(outputText(response)).toBe(ANSWER_TEXT);
    expect(extractCitations(response)).toEqual([CITATION.url]);
  });

  it("fails without sending anything when no key is configured", async () => {
    vi.stubEnv("XAI_API_KEY", "");
    const { calls } = mockFetch();

    const error = await failure(createResponse(REQUEST));

    expect(error).toBeInstanceOf(ProviderError);
    expect(error.kind).toBe("not_configured");
    expect(error.attempts).toBe(0);
    expect(error.retryable).toBe(false);
    expect(calls).toHaveLength(0);
  });

  /* ---------------------------------------------------------------------------------------------
   * Rejections that must not be repeated
   * ------------------------------------------------------------------------------------------- */

  it.each<[number, string, ProviderErrorKind, string | null]>([
    [404, FLAT_404, "model_unavailable", "not-found"],
    [400, NESTED_400, "invalid_request", "previous_response_not_found"],
    [400, '{"code":"invalid-argument","error":"Model grok-9 is not available to your team."}', "model_unavailable", "invalid-argument"],
    [400, '{"code":"invalid-argument","error":"Incorrect API key provided: xai-***. You can obtain an API key from https://console.x.ai."}', "auth", "invalid-argument"],
    [401, '{"code":"unauthenticated","error":"No authorization header was supplied."}', "auth", "unauthenticated"],
    [403, '{"code":"permission-denied","error":"This key is blocked."}', "auth", "permission-denied"],
    [404, "404 page not found", "invalid_request", null],
    [422, '{"code":"invalid-argument","error":"Invalid request content: unknown field `max_tokens`."}', "invalid_request", "invalid-argument"],
  ])("maps HTTP %i with body %s to %s and does not retry", async (status, body, kind, code) => {
    const { calls } = mockFetch(errorResponse(status, body));

    const error = await failure(createResponse(REQUEST, recordedSleep()));

    expect(error.kind).toBe(kind);
    expect(error.status).toBe(status);
    expect(error.providerCode).toBe(code);
    expect(error.requestId).toBe("req_test_err");
    expect(error.message.startsWith(`xAI HTTP ${status}: `)).toBe(true);
    expect(error.retryable).toBe(false);
    expect(error.attempts).toBe(1);
    expect(error.sawOutput).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it.each<[number, string]>([
    [402, '{"code":"payment-required","error":"Payment required."}'],
    [
      429,
      '{"code":"resource-exhausted","error":"Your team has either used all available credits or reached its monthly spending limit. To continue making API requests, please purchase more credits or raise your spending limit."}',
    ],
    [403, '{"code":"permission-denied","error":"Your team has run out of prepaid credits."}'],
    [400, '{"error":{"message":"Billing hard limit has been reached.","type":"insufficient_quota","code":"billing_hard_limit_reached"}}'],
  ])("treats exhausted credits (HTTP %i) as a billing stop and never retries", async (status, body) => {
    const { calls } = mockFetch(errorResponse(status, body, { "retry-after": "1" }));
    const { waits, sleep } = recordedSleep();

    const error = await failure(createResponse(REQUEST, { sleep }));

    expect(error.kind).toBe("billing");
    expect(error.isBilling).toBe(true);
    expect(error.retryable).toBe(false);
    expect(error.status).toBe(status);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("does not mistake a rate limit that mentions the billing page for exhausted credits", async () => {
    const { calls } = mockFetch(errorResponse(429, '{"code":"rate-limited","error":"Rate limit reached. Visit the billing page to request higher limits."}'));

    const error = await failure(createResponse(REQUEST, { maxRetries: 0 }));

    expect(error.kind).toBe("rate_limited");
    expect(error.isBilling).toBe(false);
    expect(error.retryable).toBe(true);
    expect(calls).toHaveLength(1);
  });

  /* ---------------------------------------------------------------------------------------------
   * Rate limits
   * ------------------------------------------------------------------------------------------- */

  it("always retries a rate limit and waits as long as Retry-After says", async () => {
    const { calls } = mockFetch(errorResponse(429, '{"code":"rate-limited","error":"Too many requests."}', { "retry-after": "7" }), streamResponse([CREATED, completed()]));
    const { waits, sleep } = recordedSleep();

    const result = await createResponse(REQUEST, { sleep });

    expect(result.attempts).toBe(2);
    expect(result.response.status).toBe("completed");
    expect(waits).toEqual([7000]);
    expect(calls).toHaveLength(2);
    // The same request is sent again, byte for byte.
    expect(calls[1].init.body).toBe(calls[0].init.body);
  });

  it("reads Retry-After as an HTTP date and caps the wait at one minute", async () => {
    const inTwentySeconds = new Date(Date.now() + 20_000).toUTCString();
    mockFetch(
      errorResponse(429, "Too many requests", { "retry-after": inTwentySeconds }),
      errorResponse(429, "Too many requests", { "retry-after": "600" }),
      streamResponse([CREATED, completed()]),
    );
    const { waits, sleep } = recordedSleep();

    const result = await createResponse(REQUEST, { sleep });

    expect(result.attempts).toBe(3);
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThanOrEqual(18_000);
    expect(waits[0]).toBeLessThanOrEqual(20_000);
    expect(waits[1]).toBe(60_000);
  });

  it("backs off by itself when a rate limit carries no Retry-After, then reports it", async () => {
    const { calls } = mockFetch(errorResponse(429, "slow down"), errorResponse(429, "slow down"), errorResponse(429, "slow down"));
    const { waits, sleep } = recordedSleep();

    const error = await failure(createResponse(REQUEST, { sleep, random: () => 1 }));

    expect(error.kind).toBe("rate_limited");
    expect(error.status).toBe(429);
    expect(error.attempts).toBe(3);
    expect(error.retryAfterSeconds).toBeNull();
    expect(waits).toEqual([1000, 2000]);
    expect(calls).toHaveLength(3);
  });

  it("hands a rate limit back to the caller when the wait would outlast the time budget", async () => {
    const { calls } = mockFetch(errorResponse(429, "slow down", { "retry-after": "30" }));
    const { waits, sleep } = recordedSleep();

    const error = await failure(createResponse(REQUEST, { sleep, timeoutMs: 5_000 }));

    expect(error.kind).toBe("rate_limited");
    expect(error.retryAfterSeconds).toBe(30);
    expect(waits).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  /* ---------------------------------------------------------------------------------------------
   * Server trouble: repeated only while nothing has been produced
   * ------------------------------------------------------------------------------------------- */

  it("retries server errors and overload while nothing has been produced", async () => {
    const { calls } = mockFetch(
      errorResponse(500, "upstream connect error or disconnect/reset before headers"),
      errorResponse(529, '{"code":"overloaded","error":"The service is overloaded."}'),
      streamResponse([CREATED, completed()]),
    );
    const { waits, sleep } = recordedSleep();

    const result = await createResponse(REQUEST, { sleep, random: () => 1 });

    expect(result.attempts).toBe(3);
    expect(waits).toEqual([250, 500]);
    expect(calls).toHaveLength(3);
  });

  it("gives up after the allowed number of retries", async () => {
    const { calls } = mockFetch(errorResponse(500, "Internal Server Error"), errorResponse(503, "<html><body>Service Unavailable</body></html>"));
    const { sleep } = recordedSleep();

    const error = await failure(createResponse(REQUEST, { sleep, maxRetries: 1 }));

    expect(error.kind).toBe("overloaded");
    expect(error.status).toBe(503);
    expect(error.message).toBe("xAI HTTP 503: non-JSON error page");
    expect(error.attempts).toBe(2);
    expect(error.retryable).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("retries an error event that arrives right after the response was created", async () => {
    const { calls } = mockFetch(streamResponse([CREATED, STREAM_503]), streamResponse([CREATED, completed()]));
    const { waits, sleep } = recordedSleep();

    const result = await createResponse(REQUEST, { sleep, random: () => 0 });

    expect(result.attempts).toBe(2);
    expect(waits).toEqual([125]);
    expect(calls).toHaveLength(2);
  });

  it("does not retry once output has started: the work may already be billed", async () => {
    const { calls } = mockFetch(streamResponse(pieces(CREATED + REASONING_DELTA + TOOL_CALL_DONE + STREAM_503, 9)));
    const { waits, sleep } = recordedSleep();

    const error = await failure(createResponse(REQUEST, { sleep }));

    expect(error.kind).toBe("overloaded");
    expect(error.status).toBe(503);
    expect(error.providerCode).toBe("service_unavailable");
    expect(error.sawOutput).toBe(true);
    expect(error.responseId).toBe(RESPONSE_ID);
    expect(error.attempts).toBe(1);
    expect(waits).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("reads an error event whose details sit under `error`", async () => {
    mockFetch(streamResponse([CREATED, sse("error", { type: "error", error: { type: "server_error", code: "internal_error", message: "Something broke.", status: 500 } })]));

    const error = await failure(createResponse(REQUEST, { maxRetries: 0 }));

    expect(error.kind).toBe("server");
    expect(error.status).toBe(500);
    expect(error.providerCode).toBe("internal_error");
    expect(error.message).toBe("xAI stream error: Something broke.");
  });

  it("reports a failed response with the usage it carried", async () => {
    const failed = { id: RESPONSE_ID, status: "failed", error: { code: "server_error", message: "The response could not be generated." }, usage: USAGE };
    mockFetch(streamResponse([CREATED, TEXT_DELTA, sse("response.failed", { type: "response.failed", response: failed })]));

    const error = await failure(createResponse(REQUEST));

    expect(error.kind).toBe("server");
    expect(error.sawOutput).toBe(true);
    expect(error.responseId).toBe(RESPONSE_ID);
    expect(error.usage?.costTicks).toBe(25_760_000);
    expect(error.usage?.postsFetched).toBe(44);
  });

  it("does not retry a stream that is cut off after output", async () => {
    const { calls } = mockFetch(streamResponse([CREATED, TEXT_DELTA, 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"cut']));

    const error = await failure(createResponse(REQUEST, recordedSleep()));

    expect(error.kind).toBe("incomplete");
    expect(error.sawOutput).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("retries a stream that ends before anything was produced", async () => {
    const { calls } = mockFetch(streamResponse([CREATED]), streamResponse([CREATED]));
    const { waits, sleep } = recordedSleep();

    const error = await failure(createResponse(REQUEST, { sleep, maxRetries: 1, random: () => 1 }));

    expect(error.kind).toBe("incomplete");
    expect(error.sawOutput).toBe(false);
    expect(error.attempts).toBe(2);
    expect(waits).toEqual([250]);
    expect(calls).toHaveLength(2);
  });

  it("retries a connection failure and reports it as a network error when it persists", async () => {
    const { calls } = mockFetch(new TypeError("fetch failed"), new TypeError("fetch failed"), new TypeError("fetch failed"));
    const { waits, sleep } = recordedSleep();

    const error = await failure(createResponse(REQUEST, { sleep, random: () => 0 }));

    expect(error.kind).toBe("network");
    expect(error.message).toBe("Could not reach xAI: fetch failed");
    expect(error.attempts).toBe(3);
    expect(waits).toEqual([125, 250]);
    expect(calls).toHaveLength(3);
  });

  /* ---------------------------------------------------------------------------------------------
   * Time limits and cancellation
   * ------------------------------------------------------------------------------------------- */

  it("gives up when the stream goes silent, and does not try again", async () => {
    const { calls } = mockFetch(streamResponse([CREATED, TEXT_DELTA], { keepOpen: true }));

    const error = await failure(createResponse(REQUEST, { idleTimeoutMs: 40, timeoutMs: 5_000 }));

    expect(error.kind).toBe("timeout");
    expect(error.message).toBe("xAI sent nothing for 40 ms.");
    expect(error.sawOutput).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("applies the idle limit while waiting for the first byte", async () => {
    const { calls } = mockFetch(neverAnswers);

    const error = await failure(createResponse(REQUEST, { idleTimeoutMs: 30, timeoutMs: 5_000 }));

    expect(error.kind).toBe("timeout");
    expect(error.message).toBe("xAI sent nothing for 30 ms.");
    expect(error.status).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("gives up when the whole call exceeds its budget, even while keep-alives keep arriving", async () => {
    const { calls } = mockFetch(drippingResponse(10));

    const error = await failure(createResponse(REQUEST, { timeoutMs: 80, idleTimeoutMs: 1_000 }));

    expect(error.kind).toBe("timeout");
    expect(error.message).toBe("xAI did not finish within 80 ms.");
    expect(calls).toHaveLength(1);
  });

  it("stops at once when the caller aborts mid-stream", async () => {
    const controller = new AbortController();
    const { calls } = mockFetch(streamResponse([CREATED], { keepOpen: true }));

    const pending = failure(createResponse(REQUEST, { signal: controller.signal }));
    setTimeout(() => controller.abort(), 15);
    const error = await pending;

    expect(error.kind).toBe("aborted");
    expect(error.message).toBe("The request to xAI was cancelled.");
    expect(calls).toHaveLength(1);
  });

  it("sends nothing when the caller has already aborted", async () => {
    const { calls } = mockFetch();

    const error = await failure(createResponse(REQUEST, { signal: AbortSignal.abort() }));

    expect(error.kind).toBe("aborted");
    expect(error.attempts).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("stops waiting between attempts when the caller aborts", async () => {
    const controller = new AbortController();
    const { calls } = mockFetch(errorResponse(500, "Internal Server Error"));

    // The real wait between attempts runs here (250 ms); the abort arrives long before it ends.
    const pending = failure(createResponse(REQUEST, { signal: controller.signal, random: () => 1 }));
    setTimeout(() => controller.abort(), 20);
    const error = await pending;

    expect(error.kind).toBe("aborted");
    expect(error.attempts).toBe(1);
    expect(calls).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Error bodies and classification
 * ---------------------------------------------------------------------------------------------- */

describe("error bodies", () => {
  it("reads the flat shape, the nested shape and plain text", () => {
    expect(parseErrorBody(FLAT_404)).toEqual({
      code: "not-found",
      message:
        "The model grok-4-1-fast-reasoning does not exist or your team 0f0f0f0f does not have access to it. If you believe this is a mistake, please contact support and quote your team ID and the model name.",
    });
    expect(parseErrorBody(NESTED_400)).toEqual({ code: "previous_response_not_found", message: "Previous response with id 'resp_1' was not found." });
    expect(parseErrorBody('{"error":{"message":"Bad schema.","type":"invalid_request_error"}}')).toEqual({ code: "invalid_request_error", message: "Bad schema." });
    expect(parseErrorBody("upstream connect error")).toEqual({ code: null, message: "upstream connect error" });
    expect(parseErrorBody('{"code":"internal"}')).toEqual({ code: "internal", message: "error code internal" });
    expect(parseErrorBody("")).toEqual({ code: null, message: "empty error body" });
    expect(parseErrorBody("<html><body>Bad gateway</body></html>")).toEqual({ code: null, message: "non-JSON error page" });
  });

  it("reads Retry-After as seconds or as a date", () => {
    const now = Date.parse("2026-12-11T10:00:00Z");
    expect(parseRetryAfter("7")).toBe(7000);
    expect(parseRetryAfter("1.5")).toBe(1500);
    expect(parseRetryAfter(new Date(now + 30_000).toUTCString(), now)).toBe(30_000);
    expect(parseRetryAfter(new Date(now - 30_000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfter("soon")).toBeNull();
    expect(parseRetryAfter("")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });

  it.each<[number, string, ProviderErrorKind]>([
    [400, "The request body is not valid.", "invalid_request"],
    [401, "Unauthorized", "auth"],
    [402, "Anything at all", "billing"],
    [403, "Forbidden", "auth"],
    [404, "The model grok-0 does not exist.", "model_unavailable"],
    [404, "Not Found", "invalid_request"],
    [408, "Request timeout", "timeout"],
    [422, "Unprocessable", "invalid_request"],
    [429, "Too many requests", "rate_limited"],
    [500, "Internal error", "server"],
    [502, "Bad gateway", "server"],
    [503, "Service unavailable", "overloaded"],
    [529, "Overloaded", "overloaded"],
  ])("classifies HTTP %i (%s) as %s", (status, message, kind) => {
    expect(classifyHttpError(status, message, null)).toBe(kind);
  });

  it("recognises credit exhaustion by its wording, cautiously on a rate limit", () => {
    expect(looksLikeBilling(402, "")).toBe(true);
    expect(looksLikeBilling(429, "You have reached your monthly spending limit.")).toBe(true);
    expect(looksLikeBilling(429, "Your credits are exhausted.")).toBe(true);
    expect(looksLikeBilling(429, "See the billing page for higher limits.")).toBe(false);
    expect(looksLikeBilling(403, "Please add credits to continue.")).toBe(true);
    expect(looksLikeBilling(400, "The schema is invalid.")).toBe(false);
    // A server error is never a billing verdict, whatever it says.
    expect(looksLikeBilling(500, "billing service unavailable")).toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Usage and cost
 * ---------------------------------------------------------------------------------------------- */

describe("usage and cost", () => {
  it("reads every figure the provider reports", () => {
    expect(extractUsage(USAGE)).toEqual({
      inputTokens: 1270,
      cachedInputTokens: 1152,
      outputTokens: 294,
      reasoningTokens: 252,
      totalTokens: 1564,
      costTicks: 25_760_000,
      searchCalls: 2,
      postsFetched: 44,
      usersFetched: 3,
      serverToolCalls: 2,
      toolUsage: {
        web_search_calls: 0,
        x_search_calls: 2,
        x_posts_fetched: 44,
        x_users_fetched: 3,
        code_interpreter_calls: 0,
        file_search_calls: 0,
        mcp_calls: 0,
        document_search_calls: 0,
        image_generation_calls: 0,
      },
    });
  });

  it("converts ticks to dollars (1 USD = 10^10 ticks)", () => {
    expect(ticksToUsd(25_760_000)).toBeCloseTo(0.002576, 12);
    expect(ticksToUsd(37_756_000)).toBeCloseTo(0.0037756, 12);
    expect(ticksToUsd(10_000_000_000)).toBe(1);
  });

  it("leaves what was not reported as null, never zero", () => {
    expect(extractUsage(null)).toEqual(EMPTY_USAGE);
    expect(extractUsage("12 tokens")).toEqual(EMPTY_USAGE);

    const partial = extractUsage({ input_tokens: 10, output_tokens: 5 });
    expect(partial).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    expect(partial.cachedInputTokens).toBeNull();
    expect(partial.reasoningTokens).toBeNull();
    expect(partial.totalTokens).toBeNull();
    expect(partial.costTicks).toBeNull();
    expect(partial.searchCalls).toBeNull();
    expect(partial.postsFetched).toBeNull();
    expect(partial.usersFetched).toBeNull();
    expect(partial.toolUsage).toBeNull();

    // A reported zero is a fact and stays a zero; nonsense is unknown.
    const zero = extractUsage({ server_side_tool_usage_details: { x_search_calls: 1, x_posts_fetched: 0 }, input_tokens: -4, output_tokens: "12" });
    expect(zero.postsFetched).toBe(0);
    expect(zero.usersFetched).toBeNull();
    expect(zero.inputTokens).toBeNull();
    expect(zero.outputTokens).toBeNull();
  });

  it("accepts the chat-completions field names and a cost given in nano-dollars", () => {
    const usage = extractUsage({
      prompt_tokens: 900,
      prompt_tokens_details: { cached_tokens: 100 },
      completion_tokens: 80,
      completion_tokens_details: { reasoning_tokens: 60 },
      total_tokens: 980,
      cost_in_nano_usd: 2_576_000,
    });
    expect(usage).toMatchObject({ inputTokens: 900, cachedInputTokens: 100, outputTokens: 80, reasoningTokens: 60, totalTokens: 980, costTicks: 25_760_000 });
  });

  it("prefers the provider's own figure", () => {
    expect(resolveCost("grok-4.7", extractUsage(USAGE))).toEqual({ costUsd: 0.002576, costTicks: 25_760_000, costSource: "provider_reported" });
    // Even for a model the price list does not know.
    expect(resolveCost("grok-experimental", extractUsage(USAGE)).costSource).toBe("provider_reported");
  });

  it("estimates from the published prices only when no cost was reported", () => {
    const streamed = extractUsage(STREAMED_USAGE);
    expect(streamed.costTicks).toBeNull();

    // (118 × $2.00 + 1,152 × $0.50 + 294 × $6.00) per million tokens.
    const frontier = resolveCost("grok-4.7", streamed);
    expect(frontier.costSource).toBe("estimated");
    expect(frontier.costTicks).toBeNull();
    expect(frontier.costUsd).toBeCloseTo(0.002576, 8);

    // (118 × $1.25 + 1,152 × $0.20 + 294 × $2.50) per million tokens.
    expect(estimateCostUsd("grok-4.3", streamed)).toBeCloseTo(0.0011129, 8);
    // A retired slug runs as grok-4.3 and is priced like it.
    expect(estimateCostUsd("grok-4-1-fast-reasoning", streamed)).toBeCloseTo(0.0011129, 8);
    expect(estimateCostUsd("GROK-4.7", streamed)).toBeCloseTo(0.002576, 8);
  });

  it("adds the search fees: $0.005 per post and $0.01 per profile fetched", () => {
    const streamed = extractUsage(STREAMED_USAGE);
    expect(estimateCostUsd("grok-4.7", { ...streamed, postsFetched: 19 })).toBeCloseTo(0.002576 + 0.095, 8);
    expect(estimateCostUsd("grok-4.7", { ...streamed, postsFetched: 44, usersFetched: 3 })).toBeCloseTo(0.002576 + 0.25, 8);
  });

  it("counts reasoning that is reported outside output_tokens", () => {
    // total − input is the billable output under both conventions: 300 here, not 50.
    const usage = { ...EMPTY_USAGE, inputTokens: 100, outputTokens: 50, totalTokens: 400 };
    expect(estimateCostUsd("grok-4.7", usage)).toBeCloseTo((100 * 2 + 300 * 6) / 1_000_000, 8);
  });

  it("uses the long-context prices only for a single large prompt", () => {
    const big = { ...EMPTY_USAGE, inputTokens: 250_000, outputTokens: 1_000, totalTokens: 251_000 };
    expect(estimateCostUsd("grok-4.7", big)).toBeCloseTo(1.012, 8);
    // With tools the input count is a sum over many steps, so it says nothing about one prompt.
    expect(estimateCostUsd("grok-4.7", { ...big, serverToolCalls: 3 })).toBeCloseTo(0.506, 8);
  });

  it("says unknown instead of guessing", () => {
    const streamed = extractUsage(STREAMED_USAGE);
    expect(priceFor("some-other-model")).toBeNull();
    expect(estimateCostUsd("some-other-model", streamed)).toBeNull();
    expect(resolveCost("some-other-model", streamed)).toEqual({ costUsd: null, costTicks: null, costSource: "unknown" });
    expect(resolveCost("grok-4.7", { ...EMPTY_USAGE })).toEqual({ costUsd: null, costTicks: null, costSource: "unknown" });
    expect(resolveCost("grok-4.7", null)).toEqual({ costUsd: null, costTicks: null, costSource: "unknown" });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Reading a response
 * ---------------------------------------------------------------------------------------------- */

describe("reading a response", () => {
  it("takes citations only from the provider's annotations", () => {
    const madeUp = '{"posts":[{"url":"https://x.com/made_up/status/1999999999999999999"}],"sources":["https://x.com/i/status/1888888888888888888"]}';
    const response = reduced([
      message(madeUp, [
        CITATION,
        { type: "url_citation", url: " https://x.com/acme/status/1975607901571199087 ", start_index: null, end_index: null, title: null },
        CITATION,
        { type: "file_citation", url: "https://example.com/file.pdf" },
        { type: "url_citation", url: 42 },
        "not an annotation",
      ]),
      { type: "message", content: [{ type: "refusal", refusal: "no", annotations: [{ type: "url_citation", url: "https://x.com/i/status/1777777777777777777" }] }] },
    ]);

    expect(extractCitations(response)).toEqual(["https://x.com/i/status/1975607901571199086", "https://x.com/acme/status/1975607901571199087"]);
  });

  it("returns no citations for a response without annotations", () => {
    expect(extractCitations(reduced([message(ANSWER_TEXT)]))).toEqual([]);
    expect(extractCitations(reduced([]))).toEqual([]);
  });

  it("lists the X searches the model ran, in order", () => {
    const response = reduced([
      { type: "reasoning", id: "rs_1", summary: [] },
      TOOL_CALL,
      { type: "custom_tool_call", id: "ctc_2", call_id: "xs_call_2", name: "x_semantic_search", input: { query: "posts about acme" } },
      { type: "custom_tool_call", id: "ctc_3", call_id: "xs_call_3" },
      { type: "custom_tool_call", id: "ctc_4", call_id: "as_call_4", name: "attachment_search", input: '{"query":"contract"}' },
      { type: "web_search_call", id: "ws_1", action: { query: "acme" } },
      { type: "function_call", name: "x_keyword_search", arguments: "{}" },
      message(ANSWER_TEXT),
    ]);

    expect(extractToolCalls(response)).toEqual([
      { name: "x_keyword_search", arguments: '{"query":"(acme) min_faves:5 -is:retweet"}' },
      { name: "x_semantic_search", arguments: '{"query":"posts about acme"}' },
      { name: "unknown", arguments: "" },
    ]);
  });

  it("joins the answer text and finds a refusal", () => {
    const answered = reduced([{ type: "message", content: [{ type: "output_text", text: '{"a":' }, { type: "output_text", text: "1}" }, { type: "other", text: "ignored" }] }]);
    expect(outputText(answered)).toBe('{"a":1}');
    expect(refusalOf(answered)).toBeNull();

    const refused = reduced([{ type: "message", content: [{ type: "refusal", refusal: "I cannot help with that." }] }]);
    expect(outputText(refused)).toBe("");
    expect(refusalOf(refused)).toBe("I cannot help with that.");
  });
});

/* ------------------------------------------------------------------------------------------------
 * Model text → data
 * ---------------------------------------------------------------------------------------------- */

describe("citation markup", () => {
  it("removes both forms the model leaks, with the space in front of them", () => {
    expect(stripCitationMarkup('Great tip <citation id="web:3"/> for everyone')).toBe("Great tip for everyone");
    expect(stripCitationMarkup("See this [[3]](https://x.com/i/status/1975607901571199086).")).toBe("See this.");
    expect(stripCitationMarkup('A <citation id="x:1">quoted</citation> word [[1]](https://x.com/i/status/1)[[2]](https://x.com/i/status/2)')).toBe("A quoted word");
  });

  it("leaves ordinary text exactly as it is", () => {
    for (const text of ["Plain text.", "Brackets [1] and [[not a citation]] stay", "a < b and c > d", "[link](https://example.com)", ""]) {
      expect(stripCitationMarkup(text)).toBe(text);
    }
  });

  it("cleans every string inside a parsed answer and nothing else", () => {
    const dirty = { text: 'Good <citation id="x:2"/>', count: 3, missing: null, flag: true, list: ["a [[1]](https://x.com/i/status/1)", 7, { deep: 'b<citation id="x:9"/>' }] };
    expect(stripCitationMarkupDeep(dirty)).toEqual({ text: "Good", count: 3, missing: null, flag: true, list: ["a", 7, { deep: "b" }] });
  });
});

describe("parseJsonOutput", () => {
  it("reads a plain JSON document", () => {
    expect(parseJsonOutput(' {"a":[1,2]} ')).toEqual({ ok: true, value: { a: [1, 2] } });
  });

  it("copes with a code fence, surrounding prose and markup that broke the document", () => {
    expect(parseJsonOutput('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonOutput('Here you go: {"a":[1,2]} Hope that helps.')).toEqual({ ok: true, value: { a: [1, 2] } });
    expect(parseJsonOutput('{"a":1} [[1]](https://x.com/i/status/1975607901571199086)')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonOutput('{"text":"Hi <citation id="x:1"/>"}')).toEqual({ ok: true, value: { text: "Hi" } });
  });

  it("keeps markup that sits inside a valid string, for the caller to strip", () => {
    const parsed = parseJsonOutput('{"text":"Hi <citation id=\\"x:1\\"/>"}');
    expect(parsed).toEqual({ ok: true, value: { text: 'Hi <citation id="x:1"/>' } });
    expect(stripCitationMarkupDeep(parsed.ok ? parsed.value : null)).toEqual({ text: "Hi" });
  });

  it("says so when there is no JSON to read", () => {
    expect(parseJsonOutput("")).toEqual({ ok: false });
    expect(parseJsonOutput("   ")).toEqual({ ok: false });
    expect(parseJsonOutput("I could not find any posts.")).toEqual({ ok: false });
    expect(parseJsonOutput('{"posts":[{"url":"https://x.com/a/status/1"')).toEqual({ ok: false });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Key check
 * ---------------------------------------------------------------------------------------------- */

describe("fetchKeyInfo", () => {
  const KEY_INFO = {
    redacted_api_key: "xai-...b14o",
    user_id: "user_1",
    name: "production",
    create_time: "2026-01-05T10:00:00Z",
    modify_time: "2026-01-05T10:00:00Z",
    modified_by: "user_1",
    team_id: "team_1",
    acls: ["api-key:model:*", "api-key:endpoint:*"],
    api_key_id: "key_1",
    team_blocked: false,
    api_key_blocked: false,
    api_key_disabled: false,
  };

  it("asks the free key endpoint and maps what it says", async () => {
    const { calls } = mockFetch(new Response(JSON.stringify({ ...KEY_INFO, api_key_disabled: true }), { status: 200 }));

    const info = await fetchKeyInfo();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.x.ai/v1/api-key");
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.headers).toEqual({ Authorization: "Bearer xai-unit-test-key" });
    expect(calls[0].init.body).toBeUndefined();
    expect(info).toEqual({ name: "production", redactedKey: "xai-...b14o", teamBlocked: false, keyBlocked: false, keyDisabled: true });
  });

  it("maps a rejected key, an unreadable answer and a missing key", async () => {
    mockFetch(errorResponse(401, '{"code":"unauthenticated","error":"Invalid API key."}'));
    const rejected = await failure(fetchKeyInfo());
    expect(rejected.kind).toBe("auth");
    expect(rejected.status).toBe(401);

    mockFetch(new Response("<html>hello</html>", { status: 200 }));
    expect((await failure(fetchKeyInfo())).kind).toBe("parse");

    vi.stubEnv("XAI_API_KEY", "");
    const { calls } = mockFetch();
    expect((await failure(fetchKeyInfo())).kind).toBe("not_configured");
    expect(calls).toHaveLength(0);
  });

  it("gives up when the endpoint does not answer in time", async () => {
    mockFetch(neverAnswers);
    const error = await failure(fetchKeyInfo({ timeoutMs: 30 }));
    expect(error.kind).toBe("timeout");
  });
});
