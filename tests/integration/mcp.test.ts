import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/auth/actor";
import { generateApiKey, type ApiKeyScope } from "@/lib/auth/api-keys";
import { themeKey, upsertFinding } from "@/lib/feed/store";
import type { JobKind } from "@/lib/jobs/types";
import { buckets, takeLimit } from "@/lib/limits";
import { handleMcpOther, handleMcpPost, type McpHooks } from "@/lib/mcp/server";
import { cancelRun } from "@/lib/research/sessions";
import { ReportSchema } from "@/lib/research/types";
import { saveReadBucket } from "@/lib/saved";
import type * as StoreModule from "@/lib/settings/store";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { configureFake } from "@/lib/xai/fake";
import { deleteJobs, drainJobs } from "../support/drain";

/**
 * The MCP endpoint end to end against the local database, with the demo provider: real API keys,
 * every tool, permissions, isolation between accounts and malformed requests. Requests go
 * through `handleMcpPost` exactly as the route passes them (the route only adds `after` and cache
 * refreshes). Only this file's own jobs are run, and every row it creates is removed afterwards.
 */

// Client addresses are read only on Vercel; each test request uses its own address, so the
// per-address limit on keys that do not work is this file's own.
process.env.VERCEL = "1";

let pauseResearch = false;
vi.mock("@/lib/settings/store", async (importOriginal) => {
  const actual = await importOriginal<typeof StoreModule>();
  return {
    ...actual,
    getPolicy: vi.fn(async (opts?: { fresh?: boolean }) => {
      const policy = await actual.getPolicy(opts);
      return pauseResearch ? { ...policy, pauses: { ...policy.pauses, userResearch: true } } : policy;
    }),
  };
});

const LONG = 240_000;
const SITE = "http://localhost:3000";
const BANNED = /\b(grok|xai|x\.ai|prompts?|tokens?|jobs?|queues?|workers?|pipelines?|schemas?|provider|ingest|corpus|outliers?|baselines?|qualified|unqualified|real-time|guaranteed|verified)\b/i;
const MINE: JobKind[] = ["research.plan", "research.search", "research.evaluate", "research.baseline", "research.synthesize", "research.followup", "content.generate", "creator.report"];

function randomWord(length: number): string {
  return Array.from({ length }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

const sfx = randomWord(5);
/** The subject of this file's research: the demo accounts and the topic are named after it. */
const tag = randomWord(6);
const GRADE_HANDLE = `itm${sfx}grade`;
const PASSWORD = `It-${sfx}-Pw-9x!`;

const userIds: string[] = [];
const ips = new Set<string>();
const findingIds: string[] = [];
const reportIds: string[] = [];
const revalidated: string[] = [];

type Account = { userId: string; key: string };
const accounts: Record<"alice" | "carol" | "reader" | "writer" | "dave", Account> = {
  alice: { userId: "", key: "" },
  carol: { userId: "", key: "" },
  reader: { userId: "", key: "" },
  writer: { userId: "", key: "" },
  dave: { userId: "", key: "" },
};
let revokedKey = "";
let expiredKey = "";

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

function testIp(): string {
  const part = () => Math.floor(Math.random() * 0xffff).toString(16);
  const ip = `2001:db8:${part()}:${part()}::7`;
  ips.add(ip);
  return ip;
}

async function createAccount(label: string): Promise<string> {
  const email = `it-${sfx}-${label}@example.test`;
  const { data, error } = await svc().auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (error || !data.user) throw new Error(`could not create test user ${label}: ${error?.message ?? "no user"}`);
  userIds.push(data.user.id);
  return data.user.id;
}

async function createKey(userId: string, scopes: ApiKeyScope[], over: { revoked?: boolean; expired?: boolean } = {}): Promise<string> {
  const generated = generateApiKey();
  unwrap(
    await svc()
      .from("api_keys")
      .insert({
        user_id: userId,
        name: `mcp test ${sfx}`,
        prefix: generated.prefix,
        key_hash: generated.hash,
        scopes,
        created_via: "app",
        revoked_at: over.revoked ? new Date().toISOString() : null,
        expires_at: over.expired ? new Date(Date.now() - 60_000).toISOString() : null,
      })
      .select("id"),
    "create test key",
  );
  return generated.key;
}

/** Each test may make many requests: start every one with an empty per-minute counter. */
async function resetRequests(): Promise<void> {
  unwrap(
    await svc()
      .from("rate_limits")
      .delete()
      .in(
        "bucket",
        userIds.map((id) => buckets.apiAccount(id)),
      ),
    "reset request counters",
  );
}

async function myRunIds(): Promise<string[]> {
  if (userIds.length === 0) return [];
  return unwrapRows(await svc().from("research_runs").select("id").in("user_id", userIds), "list my runs").map((r) => r.id);
}

async function drainMine(): Promise<void> {
  const runIds = await myRunIds();
  await drainJobs({ userIds, runIds, kinds: MINE, maxJobs: 300, match: (job) => reportIds.some((id) => job.dedupe_key === `creator-report:${id}`) });
}

/** A clock that moves only when the endpoint waits; each wait lets this file's queued work run. */
function workingClock() {
  let now = Date.now();
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      await drainMine();
      now += ms;
    },
  };
}

type Scheduled = (() => Promise<unknown>)[];

function hooks(scheduled: Scheduled = []): McpHooks {
  return { schedule: (task) => scheduled.push(task), revalidateCreator: (handle) => revalidated.push(handle) };
}

type Sent = { status: number; headers: Headers; body: Record<string, unknown> | Record<string, unknown>[] | null };

async function send(
  key: string | null,
  body: unknown,
  opts: { version?: string | null; headers?: Record<string, string>; scheduled?: Scheduled; working?: boolean } = {},
): Promise<Sent> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-vercel-forwarded-for": testIp(),
    ...(key ? { authorization: `Bearer ${key}` } : {}),
    ...(opts.version === null ? {} : { "mcp-protocol-version": opts.version ?? "2025-06-18" }),
    ...opts.headers,
  };
  const request = new Request(`${SITE}/api/mcp`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  const time = opts.working ? workingClock() : undefined;
  const response = await handleMcpPost(request, hooks(opts.scheduled), time ? { clock: time.clock, sleep: time.sleep } : {});
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? (JSON.parse(text) as Sent["body"]) : null };
}

type ToolResult = { content: { type: string; text: string }[]; structuredContent: Record<string, unknown>; isError: boolean };

let nextId = 1;

/** Call a tool and return its result (the JSON-RPC call itself must succeed). */
async function tool(key: string, name: string, args: Record<string, unknown> = {}, opts: { version?: string; scheduled?: Scheduled; working?: boolean } = {}): Promise<ToolResult> {
  const id = nextId++;
  const sent = await send(key, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, opts);
  expect(sent.status, `${name}: ${JSON.stringify(sent.body)}`).toBe(200);
  const body = sent.body as { id: number; result?: ToolResult; error?: unknown };
  expect(body.id).toBe(id);
  expect(body.error, `${name}: ${JSON.stringify(body.error)}`).toBeUndefined();
  const result = body.result as ToolResult;
  // The JSON text block always carries the same data as structuredContent.
  if (!result.isError) expect(JSON.parse(result.content[1].text)).toEqual(result.structuredContent);
  return result;
}

async function ok(key: string, name: string, args: Record<string, unknown> = {}, opts: { version?: string; scheduled?: Scheduled; working?: boolean } = {}): Promise<ToolResult> {
  const result = await tool(key, name, args, opts);
  expect(result.isError, `${name}: ${result.content[0]?.text}`).toBe(false);
  return result;
}

async function refused(key: string, name: string, args: Record<string, unknown>, code: string, opts: { version?: string } = {}): Promise<string> {
  const result = await tool(key, name, args, opts);
  expect(result.isError, `${name} should be refused`).toBe(true);
  expect(result.structuredContent).toMatchObject({ error: { code } });
  const message = result.content[0].text;
  expect(message).not.toMatch(BANNED);
  return message;
}

/** Customer-facing text a tool wrote itself (posts are other people's words; the demo provider labels its own output). */
function expectPlainWording(text: string): void {
  for (const line of text.split("\n")) {
    if (/Demo mode/.test(line)) continue;
    expect(line, `customer-facing text: ${line}`).not.toMatch(BANNED);
  }
}

/** The data layers' view of an account, for steps the test takes itself. */
function asActor(userId: string): Actor {
  return { userId, email: null, emailVerified: true, isAdmin: false, via: "api_key", scopes: ["read", "research", "write"], db: svc() };
}

function snowflakeAt(ms: number): string {
  return ((BigInt(ms) - BigInt("1288834974657")) * BigInt(4_194_304) + BigInt(Math.floor(Math.random() * 4_000_000))).toString();
}

/* ------------------------------------------------------------------------------------------------
 * Fixtures and clean-up
 * ---------------------------------------------------------------------------------------------- */

beforeAll(async () => {
  configureFake({ latency: false });
  for (const label of Object.keys(accounts) as (keyof typeof accounts)[]) {
    accounts[label].userId = await createAccount(label);
  }
  accounts.alice.key = await createKey(accounts.alice.userId, ["read", "research", "write"]);
  accounts.carol.key = await createKey(accounts.carol.userId, ["read", "research", "write"]);
  accounts.reader.key = await createKey(accounts.reader.userId, ["read"]);
  accounts.writer.key = await createKey(accounts.writer.userId, ["write"]);
  accounts.dave.key = await createKey(accounts.dave.userId, ["read"]);
  revokedKey = await createKey(accounts.alice.userId, ["read"], { revoked: true });
  expiredKey = await createKey(accounts.alice.userId, ["read"], { expired: true });
}, LONG);

afterAll(async () => {
  const db = svc();
  const runIds = await myRunIds();
  await deleteJobs({ userIds, runIds });
  for (const id of reportIds) await deleteJobs({ dedupePrefix: `creator-report:${id}` });
  const topicIds = unwrapRows(await db.from("topics").select("id").like("slug", `${tag}-%`), "find test topics").map((t) => t.id);
  if (userIds.length > 0) {
    unwrap(await db.from("provider_calls").delete().in("user_id", userIds), "delete provider calls");
    unwrap(await db.from("saved_items").delete().in("user_id", userIds), "delete saved items");
    unwrap(await db.from("content_drafts").delete().in("user_id", userIds), "delete drafts");
    unwrap(await db.from("research_sessions").delete().in("user_id", userIds), "delete conversations");
    unwrap(await db.from("research_runs").delete().in("user_id", userIds), "delete runs");
    unwrap(await db.from("user_topics").delete().in("user_id", userIds), "delete followed topics");
    unwrap(await db.from("creator_reports").delete().in("requested_by", userIds), "delete creator reports");
  }
  if (runIds.length > 0) {
    unwrap(await db.from("provider_calls").delete().in("run_id", runIds), "delete run provider calls");
    unwrap(await db.from("system_events").delete().in("detail->>runId", runIds), "delete run events");
  }
  if (reportIds.length > 0) unwrap(await db.from("creator_reports").delete().in("id", reportIds), "delete reports");
  if (findingIds.length > 0) unwrap(await db.from("findings").delete().in("id", findingIds), "delete findings");
  if (topicIds.length > 0) {
    unwrap(await db.from("search_ledger").delete().in("topic_id", topicIds), "delete search ledger rows");
    unwrap(await db.from("topics").delete().in("id", topicIds), "delete topics");
  }
  unwrap(await db.from("creators").delete().ilike("handle", `demo_${tag}%`), "delete demo creators");
  unwrap(await db.from("creators").delete().like("handle_lower", `itm${sfx}%`), "delete graded creators");
  const counters = userIds.flatMap((id) => [
    buckets.apiAccount(id),
    saveReadBucket(id),
    ...["research", "deepResearch", "followUps", "grades", "drafts", "apiResearch"].map((kind) => buckets.usage(kind, id)),
  ]);
  if (counters.length > 0) unwrap(await db.from("rate_limits").delete().in("bucket", counters), "delete counters");
  const ipBuckets = [...ips].map((ip) => buckets.apiBadKeyIp(ip));
  for (let i = 0; i < ipBuckets.length; i += 100) unwrap(await db.from("rate_limits").delete().in("bucket", ipBuckets.slice(i, i + 100)), "delete address counters");
  if (userIds.length > 0) unwrap(await db.from("api_keys").delete().in("user_id", userIds), "delete keys");
  for (const id of userIds) await db.auth.admin.deleteUser(id);
  configureFake();
}, LONG);

/* ------------------------------------------------------------------------------------------------
 * Protocol
 * ---------------------------------------------------------------------------------------------- */

describe("connecting", () => {
  it("negotiates the protocol version and tells the client what the tools measure", async () => {
    await resetRequests();
    for (const [asked, answered] of [
      ["2025-03-26", "2025-03-26"],
      ["2025-06-18", "2025-06-18"],
      ["2025-11-25", "2025-11-25"],
      ["2024-11-05", "2025-06-18"],
    ]) {
      const sent = await send(accounts.reader.key, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: "test", version: "1" } } }, { version: null });
      expect(sent.status).toBe(200);
      expect(sent.body).toMatchObject({ id: 1, result: { protocolVersion: answered, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "legiit-intelligence" } } });
      expect(sent.headers.get("mcp-session-id")).toBeNull();
    }
    const policy = await getPolicy();
    const sent = await send(accounts.reader.key, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(sent.status).toBe(202);
    expect(sent.body).toBeNull();
    expect(sent.headers.get("x-ratelimit-limit")).toBe(String(policy.usage.apiRequestsPerMinute));
    expect(Number(sent.headers.get("x-ratelimit-remaining"))).toBe(policy.usage.apiRequestsPerMinute - 5);
    expect(Number(sent.headers.get("x-ratelimit-reset"))).toBeGreaterThan(Date.now() / 1000);
  });

  it("lists the twelve tools to any valid key, whatever it may do", async () => {
    await resetRequests();
    for (const key of [accounts.reader.key, accounts.writer.key, accounts.alice.key]) {
      const sent = await send(key, { jsonrpc: "2.0", id: 2, method: "tools/list" });
      expect(sent.status).toBe(200);
      const tools = (sent.body as { result: { tools: { name: string; inputSchema: { type: string } }[] } }).result.tools;
      expect(tools.map((t) => t.name)).toHaveLength(12);
      for (const t of tools) expect(t.inputSchema.type).toBe("object");
    }
    expect((await send(accounts.reader.key, { jsonrpc: "2.0", id: 3, method: "ping" })).body).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });

  it("refuses missing, unknown, revoked and expired keys with 401 and a Bearer challenge", async () => {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const missing = await send(null, ping);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe('Bearer realm="legiit-intelligence"');
    expect(missing.body).toMatchObject({ id: null, error: { code: -32001 } });
    for (const key of ["nonsense", generateApiKey().key, revokedKey, expiredKey]) {
      const sent = await send(key, ping);
      expect(sent.status, key).toBe(401);
      expect(sent.headers.get("www-authenticate")).toBe('Bearer realm="legiit-intelligence", error="invalid_token"');
      expect((sent.body as { error: { message: string } }).error.message).not.toMatch(BANNED);
    }
    expect(((await send(revokedKey, ping)).body as { error: { message: string } }).error.message).toMatch(/revoked/);
    expect(((await send(expiredKey, ping)).body as { error: { message: string } }).error.message).toMatch(/expired/);
    // A key sent in the wrong form is not a key.
    expect((await send(null, ping, { headers: { authorization: `Basic ${accounts.reader.key}` } })).status).toBe(401);
  });

  it("counts every request of an account against its per-minute limit, all keys together", async () => {
    await resetRequests();
    const policy = await getPolicy();
    const limit = policy.usage.apiRequestsPerMinute;
    await takeLimit(buckets.apiAccount(accounts.dave.userId), { limit, windowSeconds: 60, cost: limit });
    const sent = await send(accounts.dave.key, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(sent.status).toBe(429);
    expect(Number(sent.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(sent.headers.get("x-ratelimit-limit")).toBe(String(limit));
    expect(sent.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(sent.body).toMatchObject({ id: null, error: { code: -32003 } });
  });

  it("answers malformed requests with the JSON-RPC errors for them", async () => {
    await resetRequests();
    const key = accounts.reader.key;
    expect((await send(key, "{not json")).status).toBe(400);
    expect((await send(key, "{not json")).body).toMatchObject({ error: { code: -32700 } });
    expect((await send(key, { jsonrpc: "2.0", id: 1, method: "sampling/createMessage" })).body).toMatchObject({ id: 1, error: { code: -32601 } });
    expect((await send(key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drop_everything" } })).body).toMatchObject({ error: { code: -32602 } });
    // Before 2025-11-25 bad arguments are a protocol error; from 2025-11-25 a tool result the assistant can correct.
    const older = await send(key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_research", arguments: { wait_seconds: 99 } } });
    expect(older.body).toMatchObject({ error: { code: -32602 } });
    const newer = await tool(key, "get_research", { wait_seconds: 99 }, { version: "2025-11-25" });
    expect(newer).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_arguments" } } });
    expect(newer.content[0].text).toMatch(/wait_seconds: Can be at most 50/);
    expect((await send(key, [{ jsonrpc: "2.0", id: 1, method: "ping" }])).status).toBe(400);
    expect((await send(key, { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { origin: "https://elsewhere.example" } })).status).toBe(403);
    expect((await send(key, { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { origin: SITE } })).status).toBe(200);
    expect(handleMcpOther(new Request(`${SITE}/api/mcp`, { method: "GET" })).status).toBe(405);
  });

  it("answers a batch in 2025-03-26, counting each message as a request", async () => {
    await resetRequests();
    const policy = await getPolicy();
    const sent = await send(
      accounts.reader.key,
      [
        { jsonrpc: "2.0", id: "a", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: "b", method: "tools/call", params: { name: "get_usage" } },
      ],
      { version: null },
    );
    expect(sent.status).toBe(200);
    const body = sent.body as { id: string; result?: { isError: boolean } }[];
    expect(body.map((r) => r.id)).toEqual(["a", "b"]);
    expect(body[1].result?.isError).toBe(false);
    expect(Number(sent.headers.get("x-ratelimit-remaining"))).toBe(policy.usage.apiRequestsPerMinute - 3);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Permissions
 * ---------------------------------------------------------------------------------------------- */

describe("permissions", () => {
  it("lets each key use only the tools its permissions allow", async () => {
    await resetRequests();
    const message = await refused(accounts.reader.key, "start_research", { question: `What is working for ${tag} gardens?` }, "forbidden");
    expect(message).toMatch(/research/);
    await refused(accounts.reader.key, "investigate_post", { post_url: "https://x.com/a/status/1800000000000000000" }, "forbidden");
    await refused(accounts.reader.key, "grade_creator", { handle: GRADE_HANDLE }, "forbidden");
    await refused(accounts.reader.key, "create_content", { kind: "hooks", finding_id: "x" }, "forbidden");
    await refused(accounts.reader.key, "ask_followup", { session_id: "x", text: "Why?" }, "forbidden");
    await refused(accounts.reader.key, "save_item", { finding_id: "x" }, "forbidden");
    await refused(accounts.writer.key, "get_usage", {}, "forbidden");
    await refused(accounts.writer.key, "search_library", {}, "forbidden");
    const usage = await ok(accounts.reader.key, "get_usage");
    expect(usage.structuredContent).toMatchObject({ today: { research_runs: { used: 0 }, reads_of_unmeasured_posts: { limit: 40, used: 0 } } });
    // Nothing was started by the refused calls.
    expect(await myRunIds()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * The tools, end to end
 * ---------------------------------------------------------------------------------------------- */

describe("research through MCP", () => {
  const state = { sessionId: "", runId: "", topicSlug: "", topicId: "", postId: "", postUrl: "", findingId: "", draftId: "", reportId: "" };

  it(
    "starts research, answers at once with ids, and wakes the worker after answering",
    async () => {
      await resetRequests();
      const scheduled: Scheduled = [];
      const started = await ok(accounts.alice.key, "start_research", { question: `What is working for ${tag} gardens?`, depth: "quick" }, { scheduled });
      expect(started.structuredContent).toMatchObject({ status: "queued", next: { tool: "get_research" } });
      state.sessionId = String(started.structuredContent.session_id);
      state.runId = String(started.structuredContent.run_id);
      expect(scheduled).toHaveLength(1);
      expectPlainWording(started.content[0].text);

      const session = unwrap(await svc().from("research_sessions").select("origin, user_id").eq("id", state.sessionId).single(), "load session");
      expect(session).toEqual({ origin: "mcp", user_id: accounts.alice.userId });

      const now = await ok(accounts.alice.key, "get_research", { run_id: state.runId });
      expect(now.structuredContent).toMatchObject({ run_id: state.runId, finished: false, report: null });
      expect(now.content[0].text).toMatch(/get_research/);

      const usage = await ok(accounts.alice.key, "get_usage");
      expect(usage.structuredContent).toMatchObject({ today: { research_runs: { used: 1 }, api_and_mcp_research_runs: { used: 1 } } });
    },
    LONG,
  );

  it(
    "waits for the report with wait_seconds, polling the stored run, and returns the summary or everything",
    async () => {
      await resetRequests();
      const waited = await ok(accounts.alice.key, "get_research", { run_id: state.runId, wait_seconds: 50 }, { working: true });
      const data = waited.structuredContent;
      expect(data).toMatchObject({ run_id: state.runId, finished: true });
      expect(["complete", "partial"]).toContain(data.status);
      const report = data.report as Record<string, unknown>;
      expect(report).toMatchObject({ headline: expect.any(String), answer: expect.any(String) });
      expect(report).toHaveProperty("left_out");
      const posts = report.evidence as { post_id: string; url: string; class: string; counts_as_proof: boolean; metrics: Record<string, unknown> }[];
      expect(posts.length).toBeGreaterThan(0);
      expect(posts.length).toBeLessThanOrEqual(8);
      for (const post of posts) {
        expect(["breakout", "high_performer", "emerging", "discussion"]).toContain(post.class);
        expect(Object.keys(post.metrics).sort()).toEqual(["bookmarks", "likes", "quotes", "replies", "reposts", "views"]);
      }
      expectPlainWording(waited.content[0].text);
      state.postId = posts[0].post_id;
      state.postUrl = posts[0].url;

      const full = await ok(accounts.alice.key, "get_research", { run_id: state.runId, detail: "full" });
      const fullReport = full.structuredContent.report as Record<string, unknown>;
      expect(fullReport).toHaveProperty("audience");
      expect(fullReport).not.toHaveProperty("left_out");
      expect((fullReport.evidence as unknown[]).length).toBeGreaterThanOrEqual(posts.length);
      expect(full.structuredContent).toHaveProperty("progress");

      const run = unwrap(await svc().from("research_runs").select("viewed_at").eq("id", state.runId).single(), "load run");
      expect(run?.viewed_at ?? null).not.toBeNull();

      const topic = unwrap(await svc().from("topics").select("id, slug").like("slug", `${tag}-%`).limit(1).maybeSingle(), "load topic");
      expect(topic).not.toBeNull();
      state.topicId = topic?.id ?? "";
      state.topicSlug = topic?.slug ?? "";
    },
    LONG,
  );

  it(
    "answers a follow-up in the same conversation",
    async () => {
      await resetRequests();
      const scheduled: Scheduled = [];
      const asked = await ok(accounts.alice.key, "ask_followup", { session_id: state.sessionId, text: "Which of these hooks would suit a small account?" }, { scheduled });
      expect(asked.structuredContent).toMatchObject({ session_id: state.sessionId, status: "pending" });
      expect(scheduled).toHaveLength(1);
      const reply = await ok(accounts.alice.key, "get_research", { session_id: state.sessionId, wait_seconds: 50 }, { working: true });
      expect(reply.structuredContent).toMatchObject({ session_id: state.sessionId, finished: true, working_on: null });
      const exchange = reply.structuredContent.latest_exchange as { from: string; message_id: string }[];
      expect(exchange[0]).toMatchObject({ from: "you", message_id: asked.structuredContent.message_id });
      expect(exchange.some((m) => m.from === "legiit_intelligence")).toBe(true);
      expect(reply.content[0].text.length).toBeGreaterThan(0);
    },
    LONG,
  );

  it("searches measured posts by words, topic, class and recency, page by page", async () => {
    await resetRequests();
    unwrap(await svc().from("topics").update({ is_public: false }).eq("id", state.topicId).select("id"), "keep topic private");
    unwrap(
      await svc().from("user_topics").upsert({ user_id: accounts.alice.userId, topic_id: state.topicId, source: "manual" }, { onConflict: "user_id,topic_id" }).select("topic_id"),
      "follow topic",
    );

    const byTopic = await ok(accounts.alice.key, "search_library", { topic: state.topicSlug, limit: 25 });
    const posts = byTopic.structuredContent.posts as { post_id: string; class: string; counts_as_proof: boolean; author: { handle: string } }[];
    expect(posts.length).toBeGreaterThan(0);
    for (const post of posts) {
      expect(post.class).not.toBe("low_reach");
      expect(post.author.handle.toLowerCase().startsWith(`demo_${tag}`)).toBe(true);
    }
    expectPlainWording(byTopic.content[0].text);

    const breakouts = await ok(accounts.alice.key, "search_library", { topic: state.topicId, classes: ["breakout"], since_days: 365 });
    for (const post of breakouts.structuredContent.posts as { class: string }[]) expect(post.class).toBe("breakout");

    const first = await ok(accounts.alice.key, "search_library", { topic: state.topicSlug, limit: 1 });
    expect(first.structuredContent.count).toBe(1);
    if (posts.length > 1) {
      const cursor = first.structuredContent.next_cursor as string;
      expect(typeof cursor).toBe("string");
      const second = await ok(accounts.alice.key, "search_library", { topic: state.topicSlug, limit: 1, cursor });
      expect((second.structuredContent.posts as { post_id: string }[])[0].post_id).not.toBe((first.structuredContent.posts as { post_id: string }[])[0].post_id);
    }
    await refused(accounts.alice.key, "search_library", { cursor: "not-a-cursor" }, "invalid_input");

    const byWords = await ok(accounts.alice.key, "search_library", { query: "zzqqxxyy-no-such-word" });
    expect(byWords.structuredContent.count).toBe(0);

    // A topic carol neither follows nor can read publicly behaves as one that does not exist.
    await refused(accounts.carol.key, "search_library", { topic: state.topicSlug }, "not_found");
  });

  it("lists current findings for the topics the customer follows", async () => {
    await resetRequests();
    const stored = unwrap(await svc().from("research_runs").select("report").eq("id", state.runId).single(), "load report");
    const first = ReportSchema.parse(stored?.report).evidence[0];
    const title = `Start with the result ${sfx}`;
    const finding = await upsertFinding(
      {
        kind: "pattern",
        topicId: state.topicId,
        title,
        summary: "Posts that open with the result did well.",
        body: { kind: "pattern", pattern_kind: "hook", observed: "They open with the outcome.", interpretation: "It may set expectations early.", evidence: [first] },
        evidenceLevel: "signal",
        independentCreators: 1,
        score: 40,
        lens: "patterns",
        sourceRunId: null,
        noveltyKey: themeKey(title),
        postIds: [first.post_id],
      },
      new Date(),
    );
    findingIds.push(finding.id);
    state.findingId = finding.id;

    const feed = await ok(accounts.alice.key, "get_feed", { topic: state.topicSlug });
    const findings = feed.structuredContent.findings as { finding_id: string; kind_label: string; posts: unknown[] }[];
    expect(findings.map((f) => f.finding_id)).toContain(finding.id);
    const mine = findings.find((f) => f.finding_id === finding.id);
    expect(mine?.kind_label).toBe("What keeps working");
    expect(mine?.posts.length).toBe(1);
    const all = await ok(accounts.alice.key, "get_feed", { kinds: ["pattern"] });
    expect((all.structuredContent.findings as { finding_id: string }[]).map((f) => f.finding_id)).toContain(finding.id);

    await refused(accounts.carol.key, "get_feed", { topic: state.topicSlug }, "not_found");
    const carolFeed = await ok(accounts.carol.key, "get_feed", {});
    expect((carolFeed.structuredContent.findings as { finding_id: string }[]).map((f) => f.finding_id)).not.toContain(finding.id);
  });

  it("saves posts, findings and conversations, once each", async () => {
    await resetRequests();
    const byId = await ok(accounts.alice.key, "save_item", { post_id: state.postId, note: "Good opener", tags: ["Hooks"] });
    expect(byId.structuredContent).toMatchObject({ kind: "post", state: "available", note: "Good opener", tags: ["hooks"], post: { post_id: state.postId } });
    const label = (byId.structuredContent.post as { class_label: string }).class_label;
    expect(["Breakout", "High performer", "Emerging", "Discussion", "Low reach"]).toContain(label);
    expect(byId.content[0].text).toContain(`(${label})`);

    const byUrl = await ok(accounts.alice.key, "save_item", { post_url: state.postUrl });
    expect(byUrl.structuredContent.saved_item_id).toBe(byId.structuredContent.saved_item_id);

    const finding = await ok(accounts.alice.key, "save_item", { finding_id: state.findingId });
    expect(finding.structuredContent).toMatchObject({ kind: "finding", state: "current" });
    const research = await ok(accounts.alice.key, "save_item", { session_id: state.sessionId });
    expect(research.structuredContent).toMatchObject({ kind: "research", state: "available", session_id: state.sessionId });

    const rows = unwrapRows(await svc().from("saved_items").select("kind, source").eq("user_id", accounts.alice.userId), "load saved items");
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.source).toBe("mcp");

    await refused(accounts.carol.key, "save_item", { session_id: state.sessionId }, "not_found");
    await refused(accounts.alice.key, "save_item", { post_url: "https://example.com/not-a-post" }, "invalid_input");
  });

  it(
    "creates content from the conversation and returns it when ready",
    async () => {
      await resetRequests();
      const scheduled: Scheduled = [];
      const created = await ok(accounts.alice.key, "create_content", { session_id: state.sessionId, kind: "hooks", platform: "linkedin", count: 3, instructions: "For founders" }, { scheduled });
      state.draftId = String(created.structuredContent.draft_id);
      expect(created.structuredContent).toMatchObject({ status: "pending", next: { tool: "get_draft" } });
      expect(scheduled).toHaveLength(1);

      const draft = await ok(accounts.alice.key, "get_draft", { draft_id: state.draftId, wait_seconds: 50 }, { working: true });
      expect(draft.structuredContent).toMatchObject({ draft_id: state.draftId, status: "ready", finished: true, kind: "hooks", platform: "linkedin" });
      expect((draft.structuredContent.items as unknown[]).length).toBeGreaterThan(0);
      expect(draft.content[0].text).toMatch(/^Hooks: /);

      const fromFinding = await ok(accounts.alice.key, "create_content", { finding_id: state.findingId, kind: "post" });
      expect(fromFinding.structuredContent.status).toBe("pending");
      // A draft made from a finding is counted as MCP use, not app use.
      const stored = unwrap(await svc().from("content_drafts").select("source").eq("id", String(fromFinding.structuredContent.draft_id)).single(), "load draft");
      expect(stored?.source).toMatchObject({ finding_id: state.findingId, origin: "mcp" });
    },
    LONG,
  );

  it(
    "investigates one post by its link",
    async () => {
      await resetRequests();
      await drainMine();
      // The default question: checked as stored, then stopped before it runs (the demo provider would
      // name its accounts after the question's words, which are not unique to this file).
      const plain = await ok(accounts.alice.key, "investigate_post", { post_url: state.postUrl });
      const plainRun = String(plain.structuredContent.run_id);
      const stored = unwrap(await svc().from("research_runs").select("question").eq("id", plainRun).single(), "load run")?.question ?? "";
      expect(stored).toContain("break out");
      expect(stored).toContain(state.postUrl.split("/").pop() ?? "");
      await deleteJobs({ runIds: [plainRun] });
      expect(await cancelRun(asActor(accounts.alice.userId), plainRun)).toBe(true);
      const stopped = await ok(accounts.alice.key, "get_research", { run_id: plainRun });
      expect(stopped.structuredContent).toMatchObject({ status: "cancelled", finished: true, report: null });
      expect(stopped.content[0].text).toMatch(/stopped/);

      const started = await ok(accounts.alice.key, "investigate_post", { post_url: state.postUrl, question: `What is working for ${tag} gardens?`, depth: "quick" });
      const runId = String(started.structuredContent.run_id);
      const waited = await ok(accounts.alice.key, "get_research", { run_id: runId, wait_seconds: 50 }, { working: true });
      expect(waited.structuredContent).toMatchObject({ run_id: runId, finished: true, now: null });
      await refused(accounts.alice.key, "investigate_post", { post_url: "https://example.com/nothing" }, "invalid_input");
    },
    LONG,
  );

  it(
    "grades a creator and returns the report once complete",
    async () => {
      await resetRequests();
      const scheduled: Scheduled = [];
      const started = await ok(accounts.alice.key, "grade_creator", { handle: `@${GRADE_HANDLE}` }, { scheduled });
      state.reportId = String(started.structuredContent.report_id);
      reportIds.push(state.reportId);
      expect(started.structuredContent).toMatchObject({ handle: GRADE_HANDLE.toLowerCase(), reused: false, finished: false });
      expect(scheduled).toHaveLength(1);

      const report = await ok(accounts.alice.key, "get_creator_report", { report_id: state.reportId, wait_seconds: 50 }, { working: true });
      expect(report.structuredContent).toMatchObject({ report_id: state.reportId, status: "complete", finished: true });
      const body = report.structuredContent.report as Record<string, unknown>;
      expect(body).toHaveProperty("grade");
      expect(body).toHaveProperty("measured_parts");
      expect((body.profile as Record<string, unknown>).bio).toBeUndefined();
      expect(revalidated).toContain(GRADE_HANDLE.toLowerCase());
      expectPlainWording(report.content[0].text);

      const full = await ok(accounts.alice.key, "get_creator_report", { report_id: state.reportId, detail: "full" });
      expect((full.structuredContent.report as Record<string, unknown>).profile).toHaveProperty("bio");

      // Asking again soon reuses the fresh report at no cost.
      const again = await ok(accounts.alice.key, "grade_creator", { handle: GRADE_HANDLE });
      reportIds.push(String(again.structuredContent.report_id));
      expect(again.structuredContent).toMatchObject({ reused: true, status: "complete" });
    },
    LONG,
  );

  it("keeps every account's research, drafts and reports to itself", async () => {
    await resetRequests();
    const carol = accounts.carol.key;
    await refused(carol, "get_research", { run_id: state.runId }, "not_found");
    await refused(carol, "get_research", { session_id: state.sessionId }, "not_found");
    await refused(carol, "ask_followup", { session_id: state.sessionId, text: "Tell me more" }, "not_found");
    await refused(carol, "get_draft", { draft_id: state.draftId }, "not_found");
    await refused(carol, "get_creator_report", { report_id: state.reportId }, "not_found");
    await refused(carol, "create_content", { session_id: state.sessionId, kind: "hooks" }, "not_found");
    await refused(carol, "start_research", { question: "Continue this", session_id: state.sessionId }, "not_found");
    // Ids that do not exist at all behave the same way.
    await refused(carol, "get_research", { run_id: "00000000-0000-4000-8000-000000000000" }, "not_found");
    await refused(carol, "get_draft", { draft_id: "not-an-id" }, "not_found");
    expect(unwrapRows(await svc().from("research_runs").select("id").eq("user_id", accounts.carol.userId), "carol runs")).toEqual([]);
  });
});

describe("refusals from the data layers", () => {
  it("passes on a pause as a tool error the assistant can explain", async () => {
    await resetRequests();
    pauseResearch = true;
    try {
      const message = await refused(accounts.carol.key, "start_research", { question: `What is working for ${tag} gardens?` }, "paused");
      expect(message).toMatch(/paused/);
      await refused(accounts.carol.key, "grade_creator", { handle: GRADE_HANDLE }, "paused");
      // Saving a post we have not measured needs a read, which the same pause holds.
      const unknown = `https://x.com/someone/status/${snowflakeAt(Date.now() - 3 * 86_400_000)}`;
      await refused(accounts.carol.key, "save_item", { post_url: unknown }, "paused");
    } finally {
      pauseResearch = false;
    }
    expect(unwrapRows(await svc().from("research_runs").select("id").eq("user_id", accounts.carol.userId), "carol runs")).toEqual([]);
  });

  it("refuses a question that is too short, with the data layer's own words", async () => {
    await resetRequests();
    const message = await refused(accounts.carol.key, "start_research", { question: "   ab   " }, "invalid_arguments", { version: "2025-11-25" });
    expect(message).toMatch(/at least 3 characters/);
  });
});
