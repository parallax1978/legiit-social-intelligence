import { describe, expect, it, vi } from "vitest";
import {
  MAX_QUESTION_LENGTH,
  MESSAGES,
  actionForAddress,
  buildRequest,
  callApi,
  cleanQuestion,
  describeRequest,
  interpretResponse,
  missingScopes,
  readAccount,
  readError,
  retryAfterSeconds,
  safeText,
  waitPhrase,
  type Action,
} from "../../extension/lib/api.js";

const BASE = "https://legiit-intelligence.vercel.app";
const KEY = `li_AbCd2345_${"abcdefghijkmnpqrstuvwxyz23456789"}`;
const CONNECTION = { baseUrl: BASE, apiKey: KEY, version: "1.0.0" };
const ID = "1790000000000000000";
const NOW = new Date("2026-12-11T12:00:00Z");
const SESSION = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

const save: Action = { type: "save", postId: ID, handle: "NASA" };
const investigate: Action = { type: "investigate", postId: ID, handle: "nasa", question: "  Would this   work\nfor a coach? " };
const report: Action = { type: "report", handle: "NASA" };
const me: Action = { type: "me" };

function raw(status: number, body: unknown, extra: { contentType?: string | null; retryAfter?: string | null; type?: string } = {}) {
  return {
    status,
    type: extra.type ?? "basic",
    contentType: extra.contentType === undefined ? "application/json" : extra.contentType,
    retryAfter: extra.retryAfter ?? null,
    text: typeof body === "string" ? body : JSON.stringify(body),
  };
}

function apiError(code: string, message: string) {
  return { error: { code, message } };
}

describe("requests", () => {
  it("checks the connection with GET /api/v1/me and the key as a bearer token, without cookies or redirects", () => {
    const { url, init } = buildRequest(CONNECTION, me);
    expect(url).toBe(`${BASE}/api/v1/me`);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ Accept: "application/json", Authorization: `Bearer ${KEY}`, "X-Legiit-Client": "extension/1.0.0" });
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("manual");
    expect(init.cache).toBe("no-store");
    expect(init.referrerPolicy).toBe("no-referrer");
  });

  it("saves a post by sending only its canonical address", () => {
    const { url, init } = buildRequest(CONNECTION, save);
    expect(url).toBe(`${BASE}/api/v1/saved`);
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body ?? "")).toEqual({ post_url: `https://x.com/NASA/status/${ID}` });
  });

  it("investigates a post with its address and the optional question, tidied", () => {
    const { url, init } = buildRequest(CONNECTION, investigate);
    expect(url).toBe(`${BASE}/api/v1/investigate`);
    expect(JSON.parse(init.body ?? "")).toEqual({ post_url: `https://x.com/nasa/status/${ID}`, question: "Would this work for a coach?" });
    const plain = buildRequest(CONNECTION, { type: "investigate", postId: ID, handle: null, question: "   " });
    expect(JSON.parse(plain.init.body ?? "")).toEqual({ post_url: `https://x.com/i/status/${ID}` });
  });

  it("caps the question", () => {
    expect(cleanQuestion("x".repeat(MAX_QUESTION_LENGTH + 100))).toHaveLength(MAX_QUESTION_LENGTH);
    expect(cleanQuestion(42)).toBeUndefined();
    expect(cleanQuestion("")).toBeUndefined();
  });

  it("asks for a creator report with the handle only", () => {
    const { url, init } = buildRequest(CONNECTION, report);
    expect(url).toBe(`${BASE}/api/v1/creators/reports`);
    expect(JSON.parse(init.body ?? "")).toEqual({ handle: "NASA" });
  });

  it("never sends anything but an address, a handle or the customer's own question", () => {
    for (const action of [save, investigate, report]) {
      const { body } = describeRequest(action);
      expect(body).not.toBeNull();
      for (const [key, value] of Object.entries(body ?? {})) {
        expect(["post_url", "handle", "question"]).toContain(key);
        expect(typeof value).toBe("string");
      }
    }
  });

  it("refuses to build a request for anything that is not a valid post or handle", () => {
    expect(() => describeRequest({ type: "save", postId: "123", handle: "nasa" })).toThrow(MESSAGES.badPost);
    expect(() => describeRequest({ type: "save", postId: ID, handle: "bad/handle" })).toThrow(MESSAGES.badPost);
    expect(() => describeRequest({ type: "investigate", postId: `${ID}?x=1`, handle: null })).toThrow(MESSAGES.badPost);
    expect(() => describeRequest({ type: "report", handle: "home" })).toThrow(MESSAGES.badHandle);
    expect(() => describeRequest({ type: "report", handle: "../../admin" })).toThrow(MESSAGES.badHandle);
  });
});

describe("choosing the action for an address", () => {
  it("post buttons and menu items need a post link", () => {
    expect(actionForAddress("save", `https://x.com/NASA/status/${ID}?s=20`)).toEqual({ action: { type: "save", postId: ID, handle: "NASA" } });
    expect(actionForAddress("investigate", `https://x.com/i/web/status/${ID}`, "  why?  ")).toEqual({
      action: { type: "investigate", postId: ID, handle: null, question: "why?" },
    });
    expect(actionForAddress("investigate", `https://x.com/nasa/status/${ID}`, "")).toEqual({ action: { type: "investigate", postId: ID, handle: "nasa" } });
    expect(actionForAddress("save", "https://x.com/nasa")).toEqual({ error: MESSAGES.badPost });
    expect(actionForAddress("investigate", "https://example.com/")).toEqual({ error: MESSAGES.badPost });
  });

  it("a creator report takes the author of a post or the owner of a profile", () => {
    expect(actionForAddress("report", `https://x.com/NASA/status/${ID}`)).toEqual({ action: { type: "report", handle: "NASA" } });
    expect(actionForAddress("report", "https://twitter.com/nasa/media")).toEqual({ action: { type: "report", handle: "nasa" } });
    expect(actionForAddress("report", `https://x.com/i/status/${ID}`)).toEqual({ error: MESSAGES.noCreator });
    expect(actionForAddress("report", "https://x.com/explore")).toEqual({ error: MESSAGES.noCreator });
    expect(actionForAddress("report", null)).toEqual({ error: MESSAGES.noCreator });
  });

  it("anything else is refused", () => {
    expect(actionForAddress("delete", `https://x.com/nasa/status/${ID}`)).toEqual({ error: MESSAGES.unknownAction });
  });
});

describe("successful answers", () => {
  const context = { baseUrl: BASE, now: NOW };

  it("save: confirms and points at Saved", () => {
    const outcome = interpretResponse(save, raw(201, { id: SESSION, kind: "post" }), context);
    expect(outcome).toEqual({ ok: true, action: "save", message: MESSAGES.saved, openUrl: `${BASE}/saved`, account: null });
  });

  it("investigate: opens the research session from the 202 answer (top level or under data)", () => {
    expect(interpretResponse(investigate, raw(202, { session_id: SESSION, run_id: "r1" }), context)).toMatchObject({ ok: true, openUrl: `${BASE}/research/${SESSION}` });
    expect(interpretResponse(investigate, raw(202, { data: { session_id: SESSION } }), context)).toMatchObject({ ok: true, openUrl: `${BASE}/research/${SESSION}` });
  });

  it("investigate: an unexpected session id never becomes part of an address", () => {
    for (const sessionId of ["../../admin", "https://evil.example", 42, null, "a b"]) {
      expect(interpretResponse(investigate, raw(202, { session_id: sessionId }), context)).toMatchObject({ ok: true, openUrl: `${BASE}/research` });
    }
  });

  it("report: opens the creator's page, in lower case", () => {
    const outcome = interpretResponse(report, raw(202, { report_id: "rep_1" }), context);
    expect(outcome).toMatchObject({ ok: true, openUrl: `${BASE}/creators/nasa`, message: MESSAGES.reportStarted("NASA") });
  });

  it("me: reads the account", () => {
    const outcome = interpretResponse(me, raw(200, { email: "owner@example.test", allowances: [] }), context);
    expect(outcome).toMatchObject({ ok: true, action: "me", openUrl: null, account: { email: "owner@example.test" } });
  });

  it("a web page instead of JSON means the address is not the app", () => {
    expect(interpretResponse(me, raw(200, "<!doctype html><title>Hi</title>", { contentType: "text/html" }), context)).toMatchObject({
      ok: false,
      code: "not_the_app",
      next: "settings",
    });
    expect(interpretResponse(save, raw(200, "<html></html>", { contentType: "text/html" }), context)).toMatchObject({ ok: false, code: "not_the_app" });
  });
});

describe("failed answers", () => {
  const context = { baseUrl: BASE, now: NOW };

  it("401: shows the server's message and sends the customer to the settings", () => {
    const outcome = interpretResponse(save, raw(401, apiError("unauthorized", "This API key has been revoked. Create a new one in the app.")), context);
    expect(outcome).toEqual({
      ok: false,
      action: "save",
      code: "unauthorized",
      message: "This API key has been revoked. Create a new one in the app.",
      next: "settings",
      retryAfterSeconds: null,
    });
  });

  it("403: a key without the permission also points at the settings", () => {
    expect(interpretResponse(investigate, raw(403, apiError("forbidden", "")), context)).toMatchObject({ code: "forbidden", message: MESSAGES.forbidden, next: "settings" });
  });

  it("429 allowance reached: the server's message, and the app as the next step", () => {
    const outcome = interpretResponse(report, raw(429, apiError("allowance_reached", "You've used today's 3 creator reports."), { retryAfter: "3600" }), context);
    expect(outcome).toMatchObject({ code: "allowance_reached", message: "You've used today's 3 creator reports.", next: "app", retryAfterSeconds: 3600 });
  });

  it("429 too many requests: says how long to wait when the server did", () => {
    const outcome = interpretResponse(save, raw(429, { error: { code: "rate_limited" } }, { retryAfter: "30" }), context);
    expect(outcome).toMatchObject({ code: "rate_limited", next: "wait", retryAfterSeconds: 30 });
    if (!outcome.ok) expect(outcome.message).toContain("in 30 seconds");
    expect(interpretResponse(save, raw(429, "Too Many Requests", { contentType: "text/plain" }), context)).toMatchObject({ code: "rate_limited", message: MESSAGES.rateLimited });
  });

  it("404 from the API is shown as written; a 404 web page means the address is wrong", () => {
    expect(interpretResponse(report, raw(404, apiError("not_found", "We couldn't find @nobody on X.")), context)).toMatchObject({
      code: "not_found",
      message: "We couldn't find @nobody on X.",
      next: null,
    });
    expect(interpretResponse(report, raw(404, "<html>Not found</html>", { contentType: "text/html" }), context)).toMatchObject({ code: "not_the_app", next: "settings" });
  });

  it("validation errors carry the server's explanation", () => {
    const outcome = interpretResponse(save, raw(400, apiError("invalid_request", "That link doesn't point to a post that exists on X.")), context);
    expect(outcome).toMatchObject({ code: "invalid_request", message: "That link doesn't point to a post that exists on X.", next: null });
  });

  it("server trouble asks the customer to try again", () => {
    expect(interpretResponse(save, raw(503, apiError("unavailable", "We could not check your API key just now.")), context)).toMatchObject({ next: "retry" });
    expect(interpretResponse(save, raw(500, "oops", { contentType: "text/plain" }), context)).toMatchObject({ code: "server_error", message: MESSAGES.serverError, next: "retry" });
    expect(interpretResponse(save, raw(502, "", { contentType: null }), context)).toMatchObject({ code: "unavailable", message: MESSAGES.busy });
  });

  it("a redirect is never followed: the key must not travel to another address", () => {
    expect(interpretResponse(me, { status: 0, type: "opaqueredirect", contentType: null, retryAfter: null, text: "" }, context)).toMatchObject({
      code: "redirected",
      next: "settings",
    });
  });

  it("server text is shown as plain, short text; a malformed code is ignored", () => {
    const long = `Bad\u0000 news\u0007${"!".repeat(1000)}`;
    const outcome = interpretResponse(save, raw(400, { error: { code: "<script>", message: long } }), context);
    expect(outcome).toMatchObject({ code: "invalid_request", message: MESSAGES.invalid });
    expect(safeText(long)?.length).toBeLessThanOrEqual(400);
    expect(safeText(long)).not.toMatch(/[\u0000-\u001f]/);
    expect(readError({ error: { code: "not_found", message: "  Gone  " } })).toEqual({ code: "not_found", message: "Gone" });
    expect(readError("nope")).toEqual({ code: null, message: null });
  });
});

describe("account and allowances (GET /me)", () => {
  it("reads a list of allowances in the app's order, keeping unknown numbers unknown", () => {
    const account = readAccount({
      email: "owner@example.test",
      scopes: ["read", "research", "write"],
      allowances: [
        { kind: "drafts", limit: 10, used: 2, remaining: 8, reset_at: "2026-12-12T00:00:00.000Z" },
        { kind: "research", limit: 5, used: 5, remaining: 0, reset_at: "2026-12-12T00:00:00.000Z" },
        { kind: "deep_research", limit: null, used: 0, remaining: null },
        { kind: "grades", limit: "lots", used: null },
      ],
    });
    expect(account.email).toBe("owner@example.test");
    expect(account.allowances.map((line) => [line.label, line.text])).toEqual([
      ["Research", "0 of 5 left today"],
      ["Deep research", "No daily limit"],
      ["Creator reports", "—"],
      ["Content drafts", "8 of 10 left today"],
    ]);
    expect(account.allowances[2].remaining).toBeNull();
    expect(missingScopes(account)).toEqual([]);
  });

  it("reads allowances keyed by kind, under data, and works out what is left", () => {
    const account = readAccount({
      data: {
        account: { email: "a@example.test", name: "Ada" },
        scopes: ["read"],
        allowances: { followUps: { limit: 20, used: 4 }, apiResearch: { limit: 3, used: 1, remaining: 2 }, newThing: { limit: 1, used: 0 } },
      },
    });
    expect(account.email).toBe("a@example.test");
    expect(account.name).toBe("Ada");
    expect(account.allowances.map((line) => [line.label, line.text])).toEqual([
      ["Follow-up questions", "16 of 20 left today"],
      ["Research from the API and extension", "2 of 3 left today"],
      ["NewThing", "1 of 1 left today"],
    ]);
    expect(missingScopes(account)).toEqual(["research", "write"]);
  });

  it("copes with an answer that says nothing", () => {
    expect(readAccount(undefined)).toEqual({ email: null, name: null, scopes: null, allowances: [] });
    expect(missingScopes(readAccount({}))).toEqual([]);
  });
});

describe("waiting", () => {
  it("reads Retry-After as seconds or a date", () => {
    expect(retryAfterSeconds("30", NOW)).toBe(30);
    expect(retryAfterSeconds("0", NOW)).toBe(1);
    expect(retryAfterSeconds(new Date(NOW.getTime() + 90_000).toUTCString(), NOW)).toBe(90);
    expect(retryAfterSeconds("soon", NOW)).toBeNull();
    expect(retryAfterSeconds(null, NOW)).toBeNull();
  });

  it("says it plainly", () => {
    expect(waitPhrase(1)).toBe("in 1 second");
    expect(waitPhrase(45)).toBe("in 45 seconds");
    expect(waitPhrase(61)).toBe("in 2 minutes");
    expect(waitPhrase(3 * 3600)).toBe("in about 3 hours");
  });
});

describe("callApi", () => {
  function response(status: number, body: string, headers: Record<string, string> = { "content-type": "application/json" }) {
    return new Response(status === 204 ? null : body, { status, headers });
  }

  it("makes the built request and interprets the answer", async () => {
    const fetch = vi.fn(async () => response(202, JSON.stringify({ session_id: SESSION, run_id: "r" })));
    const outcome = await callApi(CONNECTION, investigate, { fetch, now: () => NOW });
    expect(outcome).toMatchObject({ ok: true, openUrl: `${BASE}/research/${SESSION}` });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/investigate`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.credentials).toBe("omit");
  });

  it("reads Retry-After from the response headers", async () => {
    const fetch = vi.fn(async () => response(429, JSON.stringify(apiError("rate_limited", "Slow down.")), { "content-type": "application/json", "retry-after": "12" }));
    expect(await callApi(CONNECTION, save, { fetch, now: () => NOW })).toMatchObject({ ok: false, retryAfterSeconds: 12, message: "Slow down." });
  });

  it("turns a network failure into a message, never an exception", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await callApi(CONNECTION, save, { fetch })).toEqual({ ok: false, action: "save", code: "network", message: MESSAGES.network, next: "retry", retryAfterSeconds: null });
  });

  it("gives up after the timeout", async () => {
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    expect(await callApi(CONNECTION, me, { fetch, timeoutMs: 20 })).toMatchObject({ ok: false, code: "timeout", message: MESSAGES.timeout, next: "retry" });
    // A slow investigation may still start on the server: the customer checks the app instead of starting it twice.
    expect(await callApi(CONNECTION, investigate, { fetch, timeoutMs: 20 })).toMatchObject({ ok: false, code: "timeout", message: MESSAGES.slow, next: "app" });
  });

  it("does not call the server at all for an invalid action", async () => {
    const fetch = vi.fn(async () => response(200, "{}"));
    expect(await callApi(CONNECTION, { type: "report", handle: "explore" }, { fetch })).toMatchObject({ ok: false, code: "invalid_request", message: MESSAGES.badHandle });
    expect(fetch).not.toHaveBeenCalled();
  });
});
