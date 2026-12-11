import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { ApiError } from "@/lib/auth/errors";
import { RetryableError } from "@/lib/errors";
import { ResearchError, type ResearchErrorCode } from "@/lib/research/errors";
import { DbError } from "@/lib/supabase/service";

/**
 * The plumbing every /api/v1 endpoint shares: error mapping, reading the query and body,
 * authentication first, the rate-limit headers, JSON-only answers, and waking the background
 * runner after work was queued. Nothing here touches the database: the key check is replaced.
 */

const pending: (() => unknown)[] = [];

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: vi.fn((task: () => unknown) => {
      pending.push(task);
    }),
  };
});

vi.mock("@/lib/auth/api-keys", () => ({
  actorFromApiKey: vi.fn(),
  apiRateLimit: vi.fn(),
}));

vi.mock("@/lib/events", () => ({ logEvent: vi.fn(async () => undefined), audit: vi.fn(async () => undefined) }));

vi.mock("@/lib/jobs", () => ({ requestWorkerRun: vi.fn(async () => true) }));

const { actorFromApiKey, apiRateLimit } = await import("@/lib/auth/api-keys");
const { logEvent } = await import("@/lib/events");
const { requestWorkerRun } = await import("@/lib/jobs");
const {
  MAX_BODY_BYTES,
  clientKind,
  describeFailure,
  describeIssues,
  endpoint,
  failureResponse,
  methodNotAllowed,
  notFoundRoute,
  parseBody,
  parseQuery,
  secondsUntilUtcMidnight,
  unsupported,
} = await import("@/lib/api/http");

const NOW = new Date("2026-03-10T22:00:00.000Z");
const RESET = new Date("2026-03-10T22:01:00.000Z");

function actor(scopes: string[] = ["read", "research", "write"]): Actor {
  return { userId: "00000000-0000-4000-8000-000000000001", email: "it-unit@example.test", emailVerified: true, isAdmin: false, via: "api_key", scopes, db: {} as Actor["db"] };
}

async function json(response: Response): Promise<unknown> {
  return JSON.parse(await response.text());
}

beforeEach(() => {
  pending.length = 0;
  vi.mocked(actorFromApiKey).mockReset();
  vi.mocked(apiRateLimit).mockReset();
  vi.mocked(apiRateLimit).mockReturnValue({ limit: 60, remaining: 41, resetAt: RESET });
  vi.mocked(logEvent).mockClear();
  vi.mocked(requestWorkerRun).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("describeFailure", () => {
  const ctx = { hasBody: true, now: NOW };

  it("maps every research error to its documented status and code", () => {
    const table: [ResearchErrorCode, boolean, number, string, number | null][] = [
      ["invalid_input", true, 422, "unprocessable", null],
      ["invalid_input", false, 400, "invalid_request", null],
      ["not_verified", true, 403, "forbidden", null],
      ["paused", true, 503, "unavailable", null],
      ["unavailable", true, 503, "unavailable", null],
      ["allowance_reached", true, 429, "allowance_reached", 2 * 3600],
      ["too_many_running", true, 429, "rate_limited", 60],
      ["not_found", true, 404, "not_found", null],
      ["not_ready", true, 409, "conflict", null],
    ];
    for (const [code, hasBody, status, apiCode, retry] of table) {
      expect(describeFailure(new ResearchError(code, "A sentence."), { hasBody, now: NOW }), code).toEqual({ status, code: apiCode, message: "A sentence.", retryAfterSeconds: retry });
    }
  });

  it("passes key refusals through and treats passing problems as unavailable for a while", () => {
    expect(describeFailure(ApiError.unauthorized(), ctx)).toMatchObject({ status: 401, code: "unauthorized", retryAfterSeconds: null });
    expect(describeFailure(ApiError.forbidden("No."), ctx)).toEqual({ status: 403, code: "forbidden", message: "No.", retryAfterSeconds: null });
    expect(describeFailure(ApiError.rateLimited(17), ctx)).toMatchObject({ status: 429, code: "rate_limited", retryAfterSeconds: 17 });
    expect(describeFailure(new DbError("boom", "57014"), ctx)).toMatchObject({ status: 503, code: "unavailable", retryAfterSeconds: 30 });
    expect(describeFailure(new RetryableError("later", { delaySeconds: 4.2 }), ctx)).toMatchObject({ status: 503, code: "unavailable", retryAfterSeconds: 5 });
    const busy = describeFailure(new DbError("relation intel.posts timed out", null), ctx);
    expect(busy?.message).not.toMatch(/intel|relation|posts/);
  });

  it("leaves everything else to the 500 answer", () => {
    expect(describeFailure(new Error("TypeError: x is undefined"), ctx)).toBeNull();
    expect(describeFailure("thrown text", ctx)).toBeNull();
  });
});

describe("secondsUntilUtcMidnight", () => {
  it("counts to the next midnight UTC, never less than a second", () => {
    expect(secondsUntilUtcMidnight(NOW)).toBe(2 * 3600);
    expect(secondsUntilUtcMidnight(new Date("2026-03-10T00:00:00.000Z"))).toBe(86_400);
    expect(secondsUntilUtcMidnight(new Date("2026-03-10T23:59:59.900Z"))).toBe(1);
    expect(secondsUntilUtcMidnight(new Date("2026-12-31T23:00:00.000Z"))).toBe(3600);
  });
});

describe("clientKind", () => {
  it("recognises the extension by its header and nothing else", () => {
    expect(clientKind(new Headers({ "X-Legiit-Client": "extension/1.4.0" }))).toBe("extension");
    expect(clientKind(new Headers({ "x-legiit-client": " extension/0.9.0-beta.1 " }))).toBe("extension");
    for (const value of ["extension/", "extension", "Extension/1.0", "mcp/1.0", "extension/1.0 <script>", `extension/${"9".repeat(40)}`]) {
      expect(clientKind(new Headers({ "x-legiit-client": value })), value).toBe("api");
    }
    expect(clientKind(new Headers())).toBe("api");
  });
});

describe("reading requests", () => {
  const Query = z.object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    q: z.string().optional(),
  });

  it("reads the query string: empty values are absent, the first of repeated names wins", () => {
    expect(parseQuery(new URL("https://x.test/a?limit=5&q="), Query)).toEqual({ ok: true, value: { limit: 5 } });
    expect(parseQuery(new URL("https://x.test/a?q=one&q=two"), Query)).toEqual({ ok: true, value: { q: "one" } });
    const bad = parseQuery(new URL("https://x.test/a?limit=500"), Query);
    expect(bad).toMatchObject({ ok: false, failure: { status: 400, code: "invalid_request" } });
    if (!bad.ok) expect(bad.failure.message).toContain("limit");
  });

  const Body = z.object({ name: z.string({ error: "“name” must be text." }).min(1) });

  function post(body: string | null, headers: Record<string, string> = {}): Request {
    return new Request("https://x.test/a", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  }

  it("refuses bodies it cannot read with 400 and values it cannot accept with 422", async () => {
    expect(await parseBody(post(JSON.stringify({ name: "Ada" })), Body)).toEqual({ ok: true, value: { name: "Ada" } });
    for (const raw of [null, "", "   ", "{not json", "[1,2]", "\"text\"", "null", "42"]) {
      expect(await parseBody(post(raw), Body), String(raw)).toMatchObject({ ok: false, failure: { status: 400, code: "invalid_request" } });
    }
    expect(await parseBody(post("x".repeat(MAX_BODY_BYTES + 1)), Body)).toMatchObject({ ok: false, failure: { status: 400, message: "The request body is too large." } });
    expect(await parseBody(post("{}", { "content-length": String(MAX_BODY_BYTES + 10) }), Body)).toMatchObject({ ok: false, failure: { status: 400 } });
    const refused = await parseBody(post(JSON.stringify({ name: 7 })), Body);
    expect(refused).toEqual({ ok: false, failure: { status: 422, code: "unprocessable", message: "“name” must be text.", retryAfterSeconds: null } });
  });

  it("names the field a message is about", () => {
    const result = z.object({ tags: z.array(z.string()).max(1, { error: "Too many." }) }).safeParse({ tags: ["a", "b"] });
    expect(result.success).toBe(false);
    if (!result.success) expect(describeIssues(result.error)).toBe("“tags”: Too many.");
  });
});

describe("endpoint", () => {
  const operation = {
    id: "unitTest",
    method: "POST" as const,
    path: "/unit/{id}",
    scope: "research" as const,
    tag: "Meta",
    summary: "A test operation",
    query: z.object({ mode: z.enum(["a", "b"]).optional() }),
    body: z.object({ name: z.string().min(1) }),
    responses: { 202: { description: "Accepted.", schema: z.object({ id: z.string(), name: z.string(), client: z.string() }) } },
    errors: [] as (400 | 404 | 409 | 422)[],
  };

  function call(handler: ReturnType<typeof endpoint>, init: { body?: string; headers?: Record<string, string>; url?: string; params?: Record<string, string> } = {}) {
    const request = new Request(init.url ?? "https://intel.example.test/api/v1/unit/abc", {
      method: "POST",
      headers: { authorization: "Bearer li_test", "content-type": "application/json", ...init.headers },
      body: init.body ?? JSON.stringify({ name: "Ada" }),
    });
    return handler(request, { params: Promise.resolve(init.params ?? { id: "abc" }) });
  }

  it("authenticates with the operation's permission, parses, answers JSON with the rate-limit headers, and wakes the runner after", async () => {
    vi.mocked(actorFromApiKey).mockResolvedValue(actor());
    const run = vi.fn(async ({ params, body, client, wake }: { params: Record<string, string>; body: { name: string }; client: string; wake: () => void }) => {
      wake();
      return { status: 202 as const, body: { id: params.id ?? "", name: body.name, client } };
    });
    const handler = endpoint(operation, run);
    const response = await call(handler, { headers: { "x-legiit-client": "extension/2.0.1" } });
    expect(response.status).toBe(202);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-ratelimit-limit")).toBe("60");
    expect(response.headers.get("x-ratelimit-remaining")).toBe("41");
    expect(response.headers.get("x-ratelimit-reset")).toBe(String(RESET.getTime() / 1000));
    expect(await json(response)).toEqual({ id: "abc", name: "Ada", client: "extension" });
    expect(vi.mocked(actorFromApiKey).mock.calls[0]?.[1]).toBe("research");
    // The runner is woken only after the answer, through `after`.
    expect(requestWorkerRun).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);
    await pending[0]?.();
    expect(requestWorkerRun).toHaveBeenCalledTimes(1);
  });

  it("checks the key before anything else, so a bad request without a key is a 401", async () => {
    vi.mocked(actorFromApiKey).mockRejectedValue(ApiError.unauthorized());
    const run = vi.fn();
    const response = await call(endpoint(operation, run), { body: "{broken" });
    expect(response.status).toBe(401);
    expect(await json(response)).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
    expect(response.headers.get("x-ratelimit-limit")).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(pending).toHaveLength(0);
  });

  it("answers the per-minute limit with 429, Retry-After and an empty budget", async () => {
    vi.mocked(actorFromApiKey).mockRejectedValue(ApiError.rateLimited(12, "Slow down."));
    const response = await call(endpoint(operation, vi.fn()));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("12");
    expect(response.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(Number(response.headers.get("x-ratelimit-reset"))).toBeGreaterThan(Date.now() / 1000);
    expect(await json(response)).toEqual({ error: { code: "rate_limited", message: "Slow down." } });
  });

  it("answers bad queries 400 and bad bodies 400 or 422, with the rate-limit headers", async () => {
    vi.mocked(actorFromApiKey).mockResolvedValue(actor());
    const run = vi.fn();
    const handler = endpoint(operation, run);
    const badQuery = await call(handler, { url: "https://intel.example.test/api/v1/unit/abc?mode=zzz" });
    expect(badQuery.status).toBe(400);
    expect(((await json(badQuery)) as { error: { code: string } }).error.code).toBe("invalid_request");
    expect(badQuery.headers.get("x-ratelimit-limit")).toBe("60");
    expect((await call(handler, { body: "not json" })).status).toBe(400);
    const unprocessable = await call(handler, { body: JSON.stringify({ name: "" }) });
    expect(unprocessable.status).toBe(422);
    expect(((await json(unprocessable)) as { error: { code: string } }).error.code).toBe("unprocessable");
    expect(run).not.toHaveBeenCalled();
  });

  it("turns thrown errors into documented answers and hides the unexpected ones", async () => {
    vi.mocked(actorFromApiKey).mockResolvedValue(actor());
    const allowance = await call(
      endpoint(operation, async () => {
        throw new ResearchError("allowance_reached", "You have used today's research.");
      }),
    );
    expect(allowance.status).toBe(429);
    expect(Number(allowance.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(allowance.headers.get("retry-after"))).toBeLessThanOrEqual(86_400);
    expect(await json(allowance)).toEqual({ error: { code: "allowance_reached", message: "You have used today's research." } });

    const paused = await call(
      endpoint(operation, async () => {
        throw new ResearchError("paused", "Paused for now.");
      }),
    );
    expect(paused.status).toBe(503);
    expect(paused.headers.get("retry-after")).toBeNull();

    const crash = await call(
      endpoint(operation, async () => {
        throw new TypeError("Cannot read properties of undefined (reading 'secret_column')");
      }),
    );
    expect(crash.status).toBe(500);
    const body = await json(crash);
    expect(body).toEqual({ error: { code: "internal_error", message: expect.any(String) } });
    expect(JSON.stringify(body)).not.toContain("secret_column");
    expect(logEvent).toHaveBeenCalledWith("error", "api", expect.any(String), expect.objectContaining({ operation: "unitTest" }), "api_request_failed");
    expect(pending).toHaveLength(0);
  });

  it("does not wake the runner when nothing was queued", async () => {
    vi.mocked(actorFromApiKey).mockResolvedValue(actor());
    const response = await call(endpoint(operation, async ({ body }) => ({ status: 202, body: { id: "x", name: body.name, client: "api" } })));
    expect(response.status).toBe(202);
    expect(pending).toHaveLength(0);
  });
});

describe("other methods and paths", () => {
  it("answers an unsupported method 405 as JSON with Allow", async () => {
    const response = await methodNotAllowed(["GET", "DELETE"])(new Request("https://x.test/api/v1/research/1", { method: "PUT" }), { params: Promise.resolve({}) });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, DELETE, HEAD, OPTIONS");
    expect(await json(response)).toEqual({ error: { code: "method_not_allowed", message: expect.stringContaining("PUT") } });
    const handlers = unsupported(["POST"]);
    expect(Object.keys(handlers).sort()).toEqual(["DELETE", "GET", "PATCH", "POST", "PUT"]);
    expect((await handlers.PATCH(new Request("https://x.test/a", { method: "PATCH" }), { params: Promise.resolve({}) })).headers.get("allow")).toBe("POST, OPTIONS");
  });

  it("answers an unknown address 404 as JSON", async () => {
    const response = await notFoundRoute(new Request("https://x.test/api/v1/nothing"), { params: Promise.resolve({}) });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(((await json(response)) as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("adds Retry-After to a failure that has one", async () => {
    const response = failureResponse({ status: 503, code: "unavailable", message: "Busy.", retryAfterSeconds: 30 });
    expect(response.headers.get("retry-after")).toBe("30");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
