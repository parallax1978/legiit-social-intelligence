import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/auth/actor";
import { ApiError } from "@/lib/auth/errors";
import { authenticateMcp, chargeExtraMessages } from "@/lib/mcp/auth";
import { logEvent } from "@/lib/events";
import { requestWorkerRun } from "@/lib/jobs";
import { MAX_BODY_BYTES } from "@/lib/mcp/protocol";
import { handleMcpOther, handleMcpPost, type McpHooks } from "@/lib/mcp/server";
import { callTool } from "@/lib/mcp/tools";

/**
 * The HTTP and JSON-RPC layer of the MCP endpoint, with authentication and the tools replaced:
 * every refusal the transport asks for, batching rules, notifications and error shapes.
 * The tools themselves and real API keys are covered by tests/integration/mcp.test.ts.
 */

vi.mock("@/lib/mcp/auth", () => ({ authenticateMcp: vi.fn(), chargeExtraMessages: vi.fn() }));
vi.mock("@/lib/mcp/tools", () => ({ callTool: vi.fn() }));
vi.mock("@/lib/events", () => ({ logEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/jobs", () => ({ requestWorkerRun: vi.fn(async () => false) }));

const SITE = "https://intel.example.com";
const ACTOR = { userId: "user-1", email: null, emailVerified: true, isAdmin: false, via: "api_key", scopes: ["read"], db: {} } as unknown as Actor;
const RESET = new Date("2026-12-10T12:01:00.000Z");
const RATE = { limit: 60, remaining: 41, resetAt: RESET };

let scheduled: (() => Promise<unknown>)[] = [];
const hooks: McpHooks = { schedule: (task) => scheduled.push(task) };
const opts = { allowedOrigins: [SITE] };

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${SITE}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer li_test", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function json(response: Response): Promise<Record<string, unknown> & { error?: { code: number; message: string; data?: unknown }; result?: Record<string, unknown> }> {
  return (await response.json()) as Record<string, unknown> & { error?: { code: number; message: string }; result?: Record<string, unknown> };
}

beforeEach(() => {
  scheduled = [];
  vi.mocked(authenticateMcp).mockResolvedValue({ ok: true, actor: ACTOR, rate: RATE });
  vi.mocked(chargeExtraMessages).mockImplementation(async (_actor, extra) => ({ ok: true, rate: { ...RATE, remaining: RATE.remaining - extra } }));
  vi.mocked(callTool).mockResolvedValue({ kind: "result", result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true }, isError: false } });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("transport checks", () => {
  it("refuses a browser request from another website before reading the key", async () => {
    const response = await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example.net" }), hooks, opts);
    expect(response.status).toBe(403);
    expect((await json(response)).error?.code).toBe(-32002);
    expect(authenticateMcp).not.toHaveBeenCalled();
  });

  it("allows the site's own origin and requests without one", async () => {
    expect((await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: SITE }), hooks, opts)).status).toBe(200);
    expect((await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }), hooks, opts)).status).toBe(200);
  });

  it("uses the configured site address when no origins are given", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://own.example.org/");
    try {
      expect((await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://own.example.org" }), hooks)).status).toBe(200);
      expect((await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: SITE }), hooks)).status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses clients that cannot read JSON, bodies that are not JSON, unknown protocol versions and large bodies", async () => {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await handleMcpPost(post(ping, { accept: "text/event-stream" }), hooks, opts)).status).toBe(406);
    expect((await handleMcpPost(post(ping, { "content-type": "text/plain" }), hooks, opts)).status).toBe(415);
    const version = await handleMcpPost(post(ping, { "mcp-protocol-version": "2024-11-05" }), hooks, opts);
    expect(version.status).toBe(400);
    expect((await json(version)).error?.message).toMatch(/2025-03-26, 2025-06-18, 2025-11-25/);
    expect((await handleMcpPost(post(ping, { "content-length": String(MAX_BODY_BYTES + 1) }), hooks, opts)).status).toBe(413);
    const big = JSON.stringify({ ...ping, params: { pad: "x".repeat(MAX_BODY_BYTES) } });
    expect((await handleMcpPost(post(big), hooks, opts)).status).toBe(413);
    expect(authenticateMcp).toHaveBeenCalledTimes(1);
  });

  it("answers GET and DELETE with 405, after the same origin check", async () => {
    const get = handleMcpOther(new Request(`${SITE}/api/mcp`, { method: "GET", headers: { accept: "text/event-stream" } }), opts);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect(handleMcpOther(new Request(`${SITE}/api/mcp`, { method: "DELETE" }), opts).status).toBe(405);
    expect(handleMcpOther(new Request(`${SITE}/api/mcp`, { method: "GET", headers: { origin: "https://evil.example.net" } }), opts).status).toBe(403);
  });
});

describe("authentication", () => {
  it("answers 401 with a Bearer challenge, naming a bad token only when one was sent", async () => {
    vi.mocked(authenticateMcp).mockResolvedValueOnce({ ok: false, error: ApiError.unauthorized(), rate: null, keyPresented: false });
    const missing = await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }), hooks, opts);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe('Bearer realm="legiit-intelligence"');
    expect(await json(missing)).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32001, data: { code: "unauthorized" } } });

    vi.mocked(authenticateMcp).mockResolvedValueOnce({ ok: false, error: ApiError.unauthorized("That API key is not valid."), rate: null, keyPresented: true });
    const bad = await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }), hooks, opts);
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toBe('Bearer realm="legiit-intelligence", error="invalid_token"');
    expect((await json(bad)).error?.message).toBe("That API key is not valid.");
  });

  it("answers 429 with Retry-After and the account's limit, and 503 when the key cannot be checked", async () => {
    vi.mocked(authenticateMcp).mockResolvedValueOnce({ ok: false, error: ApiError.rateLimited(17), rate: { limit: 60, remaining: 0, resetAt: RESET }, keyPresented: true });
    const limited = await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }), hooks, opts);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("17");
    expect(limited.headers.get("x-ratelimit-limit")).toBe("60");
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(limited.headers.get("x-ratelimit-reset")).toBe(String(RESET.getTime() / 1000));
    expect((await json(limited)).error?.code).toBe(-32003);

    vi.mocked(authenticateMcp).mockResolvedValueOnce({ ok: false, error: new ApiError(503, "unavailable", "Try again."), rate: null, keyPresented: true });
    const down = await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }), hooks, opts);
    expect(down.status).toBe(503);
    expect((await json(down)).error?.code).toBe(-32004);
  });
});

describe("JSON-RPC", () => {
  it("negotiates the version in initialize and issues no session", async () => {
    const response = await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }), hooks, opts);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-ratelimit-remaining")).toBe("41");
    const body = await json(response);
    expect(body).toMatchObject({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "legiit-intelligence" } } });
    const old = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: "x", method: "initialize", params: { protocolVersion: "2024-11-05" } }), hooks, opts));
    expect(old.result?.protocolVersion).toBe("2025-06-18");
    const noParams = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 2, method: "initialize" }), hooks, opts));
    expect(noParams.error?.code).toBe(-32602);
  });

  it("accepts notifications and responses with 202 and no body", async () => {
    const note = await handleMcpPost(post({ jsonrpc: "2.0", method: "notifications/initialized" }), hooks, opts);
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
    const reply = await handleMcpPost(post({ jsonrpc: "2.0", id: 9, result: {} }), hooks, opts);
    expect(reply.status).toBe(202);
  });

  it("answers ping, lists tools by version, and refuses unknown methods", async () => {
    expect(await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "ping" }), hooks, opts))).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const old = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }), hooks, opts));
    const oldTools = old.result?.tools as Record<string, unknown>[];
    expect(oldTools).toHaveLength(12);
    expect(oldTools[0]).not.toHaveProperty("title");
    const current = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { "mcp-protocol-version": "2025-06-18" }), hooks, opts));
    expect((current.result?.tools as Record<string, unknown>[])[0]).toHaveProperty("title");
    expect((await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { cursor: "abc" } }), hooks, opts))).error?.code).toBe(-32602);
    const unknown = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 5, method: "resources/list" }), hooks, opts));
    expect(unknown).toMatchObject({ id: 5, error: { code: -32601 } });
  });

  it("reports bad JSON, malformed messages and malformed tool calls", async () => {
    const parse = await handleMcpPost(post("{oops"), hooks, opts);
    expect(parse.status).toBe(400);
    expect(await json(parse)).toMatchObject({ id: null, error: { code: -32700 } });
    expect(parse.headers.get("x-ratelimit-limit")).toBe("60");
    const invalid = await handleMcpPost(post({ jsonrpc: "2.0", id: 3, method: 7 }), hooks, opts);
    expect(invalid.status).toBe(400);
    expect(await json(invalid)).toMatchObject({ id: 3, error: { code: -32600 } });
    expect((await json(await handleMcpPost(post("[]"), hooks, opts))).error?.code).toBe(-32600);

    const noName = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }), hooks, opts));
    expect(noName.error?.code).toBe(-32602);
    const unknownTool = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete_everything" } }), hooks, opts));
    expect(unknownTool.error).toMatchObject({ code: -32602, message: "Unknown tool: delete_everything." });
    const badArgs = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_usage", arguments: [1] } }), hooks, opts));
    expect(badArgs.error?.code).toBe(-32602);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("passes tool calls through with the negotiated version, and argument problems as invalid params", async () => {
    const ok = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_usage" } }, { "mcp-protocol-version": "2025-11-25" }), hooks, opts));
    expect(ok).toEqual({ jsonrpc: "2.0", id: 4, result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true }, isError: false } });
    expect(vi.mocked(callTool).mock.calls[0][0]).toBe("get_usage");
    expect(vi.mocked(callTool).mock.calls[0][1]).toEqual({});
    expect(vi.mocked(callTool).mock.calls[0][2]).toMatchObject({ version: "2025-11-25", actor: ACTOR });

    vi.mocked(callTool).mockResolvedValueOnce({ kind: "invalid_params", message: "The arguments for get_research are not valid." });
    const invalid = await json(await handleMcpPost(post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_research", arguments: {} } }), hooks, opts));
    expect(invalid.error).toEqual({ code: -32602, message: "The arguments for get_research are not valid." });
  });

  it("wakes the worker once after a tool queued work, and not otherwise", async () => {
    await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_usage" } }), hooks, opts);
    expect(scheduled).toHaveLength(0);
    vi.mocked(callTool).mockImplementation(async (_name, _args, ctx) => {
      ctx.queued();
      ctx.queued();
      return { kind: "result", result: { content: [], structuredContent: {}, isError: false } };
    });
    await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_research", arguments: { question: "What works?" } } }), hooks, opts);
    expect(scheduled).toHaveLength(1);
    await scheduled[0]();
    expect(requestWorkerRun).toHaveBeenCalledTimes(1);
  });

  it("answers 500 with a JSON-RPC error when something unexpected fails, logging no request text", async () => {
    vi.mocked(callTool).mockRejectedValueOnce(new TypeError("secret question text"));
    const response = await handleMcpPost(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_usage" } }), hooks, opts);
    expect(response.status).toBe(500);
    expect(await json(response)).toMatchObject({ id: null, error: { code: -32603 } });
    expect(JSON.stringify(vi.mocked(logEvent).mock.calls)).not.toContain("secret question text");
  });
});

describe("batches", () => {
  const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });

  it("are refused from 2025-06-18 on", async () => {
    for (const version of ["2025-06-18", "2025-11-25"]) {
      const response = await handleMcpPost(post([ping(1), ping(2)], { "mcp-protocol-version": version }), hooks, opts);
      expect(response.status).toBe(400);
      expect((await json(response)).error?.code).toBe(-32600);
    }
  });

  it("are answered in order in 2025-03-26, each extra message counted as a request", async () => {
    const response = await handleMcpPost(post([ping(1), { jsonrpc: "2.0", method: "notifications/initialized" }, ping(2), { jsonrpc: "2.0", id: 3, method: "nope" }, 5]), hooks, opts);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: unknown; error?: { code: number } }[];
    expect(body.map((r) => r.id)).toEqual([1, 2, 3, null]);
    expect(body[2].error?.code).toBe(-32601);
    expect(body[3].error?.code).toBe(-32600);
    expect(chargeExtraMessages).toHaveBeenCalledWith(ACTOR, 4);
    expect(response.headers.get("x-ratelimit-remaining")).toBe("37");
  });

  it("never carry initialize, are limited in size, and are refused when the extra requests do not fit", async () => {
    const withInit = (await (await handleMcpPost(post([{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, ping(2)]), hooks, opts)).json()) as {
      error?: { code: number };
    }[];
    expect(withInit[0].error?.code).toBe(-32600);
    const tooMany = await handleMcpPost(post(Array.from({ length: 21 }, (_, i) => ping(i))), hooks, opts);
    expect(tooMany.status).toBe(400);
    vi.mocked(chargeExtraMessages).mockResolvedValueOnce({ ok: false, error: ApiError.rateLimited(30), rate: { limit: 60, remaining: 2, resetAt: RESET } });
    const limited = await handleMcpPost(post([ping(1), ping(2), ping(3)]), hooks, opts);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("30");
  });

  it("of notifications only are accepted with 202", async () => {
    const response = await handleMcpPost(post([{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }]), hooks, opts);
    expect(response.status).toBe(202);
  });
});
