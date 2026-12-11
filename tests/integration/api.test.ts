import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { callApi, missingScopes } from "../../extension/lib/api.js";
import * as catchAllRoute from "@/app/api/v1/[[...path]]/route";
import * as creatorRoute from "@/app/api/v1/creators/[handle]/route";
import * as creatorReportRoute from "@/app/api/v1/creators/reports/[id]/route";
import * as creatorReportsRoute from "@/app/api/v1/creators/reports/route";
import * as draftRoute from "@/app/api/v1/drafts/[id]/route";
import * as draftsRoute from "@/app/api/v1/drafts/route";
import * as feedRoute from "@/app/api/v1/feed/route";
import * as findingRoute from "@/app/api/v1/findings/[id]/route";
import * as investigateRoute from "@/app/api/v1/investigate/route";
import * as meRoute from "@/app/api/v1/me/route";
import * as openApiRoute from "@/app/api/v1/openapi.json/route";
import * as postRoute from "@/app/api/v1/posts/[id]/route";
import * as postsRoute from "@/app/api/v1/posts/route";
import * as messagesRoute from "@/app/api/v1/research/[session_id]/messages/route";
import * as sessionRoute from "@/app/api/v1/research/[session_id]/route";
import * as researchRoute from "@/app/api/v1/research/route";
import * as runRoute from "@/app/api/v1/research/runs/[run_id]/route";
import * as savedItemRoute from "@/app/api/v1/saved/[id]/route";
import * as savedRoute from "@/app/api/v1/saved/route";
import * as topicRoute from "@/app/api/v1/topics/[id]/route";
import * as topicsRoute from "@/app/api/v1/topics/route";
import { DEFAULT_INVESTIGATE_QUESTION } from "@/lib/api/handlers/research";
import {
  AccountSchema,
  CreatorReportStatusSchema,
  DraftListSchema,
  DraftSchema,
  FindingListSchema,
  FindingSchema,
  LibraryPostDetailSchema,
  LibraryPostListSchema,
  PublicCreatorSchema,
  RunSchema,
  SavedItemSchema,
  SavedListSchema,
  SessionListSchema,
  SessionSchema,
  TopicFollowedSchema,
  TopicListSchema,
} from "@/lib/api/schemas";
import { sweepJobKey } from "@/lib/agents/requests";
import { generateApiKey } from "@/lib/auth/api-keys";
import { ensureProfileForAccount } from "@/lib/auth/profile";
import { visitorReportBucket } from "@/lib/creators/report";
import { themeKey, upsertFinding } from "@/lib/feed/store";
import { topicAdditionsBucket } from "@/lib/feed/topics";
import type { Assessment, Classification } from "@/lib/intel/types";
import { buckets, takeLimit, type AllowanceKind } from "@/lib/limits";
import { AUTH_LIMITS } from "@/lib/limits/rate";
import type { Strategy } from "@/lib/research/context";
import { enqueueRunJob, runJobKey } from "@/lib/research/dispatch";
import { attachPosts, beginRun, loadRun, saveRunPosts, transition } from "@/lib/research/runs";
import { EvidenceItemSchema, type Brief, type EvidenceItem } from "@/lib/research/types";
import { saveReadBucket } from "@/lib/saved";
import { getPolicy } from "@/lib/settings/store";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import { configureFake } from "@/lib/xai/fake";
import { deleteJobs, drainJobs } from "../support/drain";

/**
 * The public REST API end to end: every route handler of /api/v1 called the way Next calls it,
 * against the local database, with the demo provider. Accounts, keys, topics, posts, findings and
 * creators are created here with unique names and removed afterwards; only this file's own jobs
 * are run (planning and searching belong to other modules: a test investigation is brought to the
 * writing step by hand).
 */

// Client addresses are trusted only on the platform; these tests act as if on Vercel so each
// request can carry its own test address.
process.env.VERCEL = "1";

/** Work handed to `after()` (waking the background runner): counted, never run. */
const deferred = vi.hoisted(() => ({ count: 0 }));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: vi.fn(() => {
      deferred.count += 1;
    }),
  };
});

/**
 * The database is shared, and a background runner elsewhere may claim any job that is due. Every
 * job this file queues is therefore due an hour from now: only this file runs them (drainJobs runs
 * jobs that are not due yet), and nothing it queued can change shared data after its clean-up.
 */
vi.mock("@/lib/jobs/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/jobs/queue")>();
  const later = (runAt: Date | undefined): Date => new Date(Math.max(runAt?.getTime() ?? 0, Date.now() + 3_600_000));
  return {
    ...actual,
    enqueue: (async (kind, payload, opts = {}) => actual.enqueue(kind, payload, { ...opts, runAt: later(opts.runAt) })) as typeof actual.enqueue,
    enqueueMany: (async (items) => actual.enqueueMany(items.map((item) => ({ ...item, opts: { ...item.opts, runAt: later(item.opts?.runAt) } })))) as typeof actual.enqueueMany,
  };
});

vi.mock("next/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/cache")>();
  return { ...actual, revalidateTag: vi.fn() };
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LONG = 120_000;
const sfx = Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
/** A word only this file's posts contain, so a library search can be checked exactly. */
const WORD = `zq${sfx}kw`;
/** Handles made here start with this (creators are removed by it). */
const PREFIX = `ap${sfx}`;
const SITE = "https://intel.example.test";
/** Words customers never read. */
const BANNED = /\b(grok|xai|x\.ai|prompts?|tokens?|jobs?|queues?|workers?|pipelines?|schemas?|provider|ingest|corpus|outliers?|baselines?|qualified|unqualified|real-time|guaranteed|verified)\b/i;

const userIds: string[] = [];
const topicIds: string[] = [];
const findingIds: string[] = [];
const runIds = new Set<string>();
const reportIds = new Set<string>();
const ips = new Set<string>();
let lowBits = Math.floor(Math.random() * 1_000_000);

/* ------------------------------------------------------------------------------------------------
 * Calling the API the way Next does
 * ---------------------------------------------------------------------------------------------- */

type Handler = (request: Request, context: { params: Promise<Record<string, string | string[]>> }) => Promise<Response>;
type RouteModule = Record<string, unknown>;

/** Every route file, fixed paths before dynamic ones (as Next matches them). */
const ROUTES: [RegExp, string[], RouteModule][] = [
  [/^\/openapi\.json$/, [], openApiRoute],
  [/^\/me$/, [], meRoute],
  [/^\/topics$/, [], topicsRoute],
  [/^\/topics\/([^/]+)$/, ["id"], topicRoute],
  [/^\/feed$/, [], feedRoute],
  [/^\/findings\/([^/]+)$/, ["id"], findingRoute],
  [/^\/posts$/, [], postsRoute],
  [/^\/posts\/([^/]+)$/, ["id"], postRoute],
  [/^\/research$/, [], researchRoute],
  [/^\/research\/runs\/([^/]+)$/, ["run_id"], runRoute],
  [/^\/research\/([^/]+)\/messages$/, ["session_id"], messagesRoute],
  [/^\/research\/([^/]+)$/, ["session_id"], sessionRoute],
  [/^\/investigate$/, [], investigateRoute],
  [/^\/creators\/reports$/, [], creatorReportsRoute],
  [/^\/creators\/reports\/([^/]+)$/, ["id"], creatorReportRoute],
  [/^\/creators\/([^/]+)$/, ["handle"], creatorRoute],
  [/^\/saved$/, [], savedRoute],
  [/^\/saved\/([^/]+)$/, ["id"], savedItemRoute],
  [/^\/drafts$/, [], draftsRoute],
  [/^\/drafts\/([^/]+)$/, ["id"], draftRoute],
];

/** Hand a request to the route file Next would pick for it. */
async function dispatch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/v1")) throw new Error(`not an API address: ${url.pathname}`);
  const rest = url.pathname.slice("/api/v1".length);
  let mod: RouteModule = catchAllRoute;
  let params: Record<string, string | string[]> = { path: rest.split("/").filter(Boolean) };
  for (const [pattern, names, candidate] of ROUTES) {
    const match = pattern.exec(rest);
    if (!match) continue;
    mod = candidate;
    params = Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1] ?? "")]));
    break;
  }
  const handler = mod[request.method];
  if (typeof handler !== "function") throw new Error(`${request.method} ${url.pathname} has no handler`);
  return (handler as Handler)(request, { params: Promise.resolve(params) });
}

type Answer = { status: number; headers: Headers; body: unknown; json: Record<string, unknown> };

type CallInit = { key?: string | null; body?: unknown; raw?: string; headers?: Record<string, string>; ip?: string };

async function api(method: "GET" | "POST" | "DELETE" | "PUT" | "PATCH", path: string, init: CallInit = {}): Promise<Answer> {
  const headers: Record<string, string> = { accept: "application/json", "x-vercel-forwarded-for": init.ip ?? testIp, ...init.headers };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  let body: string | undefined;
  if (init.raw !== undefined) body = init.raw;
  else if (init.body !== undefined) body = JSON.stringify(init.body);
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await dispatch(new Request(`${SITE}/api/v1${path}`, { method, headers, body }));
  const text = await response.text();
  expect(response.headers.get("content-type"), `${method} ${path}`).toMatch(/^application\/json/);
  expect(response.status >= 300 && response.status < 400, `${method} ${path} never redirects`).toBe(false);
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  const json = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  if (response.status >= 400) expect(errorShape.safeParse(parsed).success, `${method} ${path}: ${text}`).toBe(true);
  return { status: response.status, headers: response.headers, body: parsed, json };
}

const errorShape = z.object({ error: z.object({ code: z.string(), message: z.string().min(1) }).strict() }).strict();

function errorCode(answer: Answer): string {
  return errorShape.parse(answer.body).error.code;
}

function errorMessage(answer: Answer): string {
  return errorShape.parse(answer.body).error.message;
}

/** The body, checked against its documented schema (zod drops unknown keys, so equality proves there are none). */
function documented<S extends z.ZodType>(schema: S, answer: Answer): z.output<S> {
  const parsed = schema.safeParse(answer.body);
  if (!parsed.success) throw new Error(`answer does not match the documented schema: ${parsed.error.message}\n${JSON.stringify(answer.body).slice(0, 2000)}`);
  expect(JSON.parse(JSON.stringify(parsed.data))).toEqual(answer.body);
  return parsed.data;
}

function expectIso(value: unknown): void {
  expect(typeof value).toBe("string");
  expect(new Date(String(value)).toISOString()).toBe(value);
}

/** The extension, with its own request code, talking to these route handlers. */
function extension(key: string) {
  return {
    connection: { baseUrl: SITE, apiKey: key, version: "1.2.0" },
    deps: { fetch: async (url: string, init: RequestInit) => dispatch(new Request(url, init)), now: () => new Date() },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Accounts, keys and fixtures
 * ---------------------------------------------------------------------------------------------- */

function newIp(): string {
  const part = () => Math.floor(Math.random() * 0xffff).toString(16);
  const ip = `2001:db8:${part()}:${part()}::7`;
  ips.add(ip);
  return ip;
}

const testIp = newIp();

type User = { id: string; email: string };

async function makeUser(label: string, opts: { confirmed?: boolean; name?: string } = {}): Promise<User> {
  const email = `it-${sfx}-${label}@example.test`;
  const { data, error } = await svc().auth.admin.createUser({ email, password: `Api-${randomUUID()}`, email_confirm: opts.confirmed ?? true });
  if (error || !data.user) throw new Error(`could not create test user ${label}: ${error?.message ?? "no user"}`);
  userIds.push(data.user.id);
  await ensureProfileForAccount(data.user.id);
  if (opts.name) unwrap(await svc().from("profiles").update({ display_name: opts.name }).eq("user_id", data.user.id).select("user_id"), "name test user");
  return { id: data.user.id, email };
}

async function makeKey(user: User, scopes: string[], over: { revoked?: boolean; expired?: boolean } = {}): Promise<string> {
  const { key, prefix, hash } = generateApiKey();
  unwrap(
    await svc()
      .from("api_keys")
      .insert({
        user_id: user.id,
        name: `api test ${sfx}`,
        prefix,
        key_hash: hash,
        scopes,
        revoked_at: over.revoked ? new Date().toISOString() : null,
        expires_at: over.expired ? new Date(Date.now() - 60_000).toISOString() : null,
      })
      .select("id"),
    "insert API key",
  );
  return key;
}

function snowflake(postedMs: number): string {
  lowBits = (lowBits + 1) % 4_000_000;
  return ((BigInt(postedMs) - BigInt("1288834974657")) * BigInt(4_194_304) + BigInt(lowBits)).toString();
}

function asJson(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

const SCORE: Record<Classification, number> = { verified_outlier: 90, high_performer: 75, emerging: 60, discussion: 30, unqualified: 5 };

function assessment(classification: Classification, views: number, followers: number, ageHours: number, score: number): Assessment {
  const compared = classification === "verified_outlier";
  return {
    version: 1,
    classification,
    score,
    facts: {
      ageHours,
      engagement: Math.round(views * 0.03),
      engagementRate: 0.03,
      followerReach: views / followers,
      baselineMedianViews: compared ? 3000 : null,
      baselineSample: compared ? 20 : null,
      baselineReliability: compared ? "reliable" : null,
      outlierRatio: compared ? views / 3000 : null,
      outlierZ: compared ? 3.2 : null,
      averageVelocity: views / ageHours,
      observedVelocity: null,
      acceleration: null,
      nichePercentile: classification === "unqualified" ? 0.05 : 0.9,
      reachFloor: 500,
      nicheSource: "prior",
    },
    flags: {
      viewsUnavailable: false,
      typicalForAccount: false,
      largeAccountUnverified: false,
      stillGrowing: classification === "emerging",
      exceptional: false,
      smallAccount: followers < 10_000,
      belowAccountUsual: false,
      weakEngagement: false,
      needsBaseline: classification === "high_performer",
    },
    reasons: [],
    summary: `${views.toLocaleString("en-US")} views.`,
  };
}

type Post = { key: string; id: string; platformId: string; handle: string; classification: Classification; score: number };

async function makePost(key: string, classification: Classification, o: { followers: number; views: number; ageHours: number; text: string; score?: number }): Promise<Post> {
  const handle = `${PREFIX}${key}`;
  const creator = unwrapOne(await svc().from("creators").insert({ handle, followers: o.followers }).select("id").single(), "insert creator");
  const posted = Date.now() - o.ageHours * HOUR;
  const pid = snowflake(posted);
  const score = o.score ?? SCORE[classification];
  const a = assessment(classification, o.views, o.followers, o.ageHours, score);
  const row = unwrapOne(
    await svc()
      .from("posts")
      .insert({
        platform_post_id: pid,
        creator_id: creator.id,
        url: `https://x.com/${handle}/status/${pid}`,
        text: `${o.text} ${WORD}`,
        lang: "en",
        posted_at: new Date(posted).toISOString(),
        post_type: "original",
        media_type: "none",
        views: o.views,
        likes: Math.round(o.views * 0.02),
        replies: Math.round(o.views * 0.004),
        reposts: Math.round(o.views * 0.003),
        quotes: 2,
        bookmarks: Math.round(o.views * 0.002),
        author_followers: o.followers,
        metrics_observed_at: new Date(Date.now() - HOUR).toISOString(),
        observation_count: 1,
        classification,
        assessment: asJson(a),
        assessed_at: new Date(Date.now() - HOUR).toISOString(),
        performance_score: score,
      })
      .select("id")
      .single(),
    "insert post",
  );
  unwrap(await svc().from("post_topics").insert({ post_id: row.id, topic_id: topic.id, relevance: 0.9 }), "link post to topic");
  return { key, id: row.id, platformId: pid, handle, classification, score };
}

const BRIEF: Brief = {
  objective: "Find pricing page posts that worked for SaaS founders",
  mode: "discover_content",
  topic: { name: "SaaS pricing pages", description: "How software companies present their plans and prices." },
  relevance: {
    scope: "Posts about designing, writing or testing pricing pages for software products.",
    include: ["plan comparison", "annual billing toggle"],
    exclude: ["grocery prices", "stock prices"],
  },
  audience: "SaaS founders",
  window_days: 30,
  language: "en",
  wants: ["examples", "patterns", "opportunities"],
  handles: [],
  post_urls: [],
  assumptions: [],
};

const STRATEGY: Strategy = {
  diagnoses: [],
  provenByRound: [3],
  relevantByRound: [5],
  baselinesUsed: 0,
  measured: [],
  stopReason: null,
  investigation: null,
  lastDecision: { action: "synthesize", sufficient: true, reasons: ["targets_met"], gaps: [] },
};

/** Bring an investigation started through the API to its written report (planning and searching are other modules' work). */
async function writeReport(runId: string, evidence: Post[]): Promise<void> {
  unwrap(await svc().from("jobs").delete().eq("run_id", runId).eq("kind", "research.plan").select("id"), "remove planning step");
  expect(await beginRun(runId)).toBe(true);
  expect(await transition(runId, { phases: ["planning"] }, { phase: "writing", patch: { brief: BRIEF, strategy: STRATEGY, topicId: topic.id } })).toBe(true);
  await attachPosts(
    runId,
    evidence.map((p) => ({ postId: p.id, source: "live" as const, round: 1 })),
  );
  await saveRunPosts(
    evidence.map((p, i) => ({
      runId,
      postId: p.id,
      source: "live",
      round: 1,
      searchId: null,
      relevance: 0.9,
      relevanceReason: "On topic",
      classification: p.classification,
      role: p.classification === "emerging" || p.classification === "discussion" ? ("discussion" as const) : ("example" as const),
      rejectReason: null,
      rank: i + 1,
      alias: null,
    })),
  );
  const run = await loadRun(runId);
  if (!run) throw new Error("run is missing");
  await enqueueRunJob(run, "research.synthesize", { runId }, { dedupeKey: runJobKey.write(runId) });
  const drained = await drainJobs({ runIds: [runId], kinds: ["research.synthesize"] });
  expect(drained.errors).toEqual([]);
}

async function resetCounters(): Promise<void> {
  const counters = [...userIds.map((id) => buckets.apiAccount(id)), ...[...ips].map((ip) => buckets.apiBadKeyIp(ip))];
  if (counters.length > 0) unwrap(await svc().from("rate_limits").delete().in("bucket", counters).select("bucket"), "reset request counters");
}

let A: User;
let B: User;
let C: User;
const keys = { aFull: "", aRead: "", aWrite: "", aResearch: "", aRevoked: "", aExpired: "", bFull: "", cFull: "" };
let topic: { id: string; slug: string; name: string };
const posts: Record<string, Post> = {};
const main = { sessionId: "", runId: "", evidence: null as EvidenceItem | null, draftId: "", findingDraftId: "" };
const findings: string[] = [];
let addedTopicId = "";

beforeAll(async () => {
  configureFake({ latency: false });
  [A, B, C] = await Promise.all([makeUser("a", { name: "Ada Tester" }), makeUser("b"), makeUser("c", { confirmed: false })]);
  keys.aFull = await makeKey(A, ["read", "research", "write"]);
  keys.aRead = await makeKey(A, ["read"]);
  keys.aWrite = await makeKey(A, ["write"]);
  keys.aResearch = await makeKey(A, ["research"]);
  keys.aRevoked = await makeKey(A, ["read", "research", "write"], { revoked: true });
  keys.aExpired = await makeKey(A, ["read", "research", "write"], { expired: true });
  keys.bFull = await makeKey(B, ["read", "research", "write"]);
  keys.cFull = await makeKey(C, ["read", "research", "write"]);

  topic = unwrapOne(
    await svc()
      .from("topics")
      .insert({ slug: `api-pricing-${sfx}`, name: `API pricing pages ${sfx}`, status: "active", origin: "admin", is_public: false })
      .select("id, slug, name")
      .single(),
    "insert topic",
  );
  topicIds.push(topic.id);
  unwrap(await svc().from("user_topics").insert({ user_id: A.id, topic_id: topic.id, source: "manual" }), "follow topic");

  const specs: [string, Classification, { followers: number; views: number; ageHours: number; text: string; score?: number }][] = [
    ["br1", "verified_outlier", { followers: 6_000, views: 24_000, ageHours: 72, text: "Pricing page teardown: we put the plan most customers choose in the middle column and named who each plan is for.", score: 92 }],
    ["br2", "verified_outlier", { followers: 40_000, views: 180_000, ageHours: 80, text: "Stop hiding your prices behind a demo request. Show a clear starting price and one sentence about each tier.", score: 88 }],
    ["hp1", "high_performer", { followers: 9_000, views: 15_000, ageHours: 70, text: "My rules for every SaaS pricing page: lead with the outcome, keep the comparison table short, answer the refund question." }],
    ["em1", "emerging", { followers: 3_000, views: 4_000, ageHours: 20, text: "Testing usage based pricing on our landing page this week with a calculator for team size." }],
    ["di1", "discussion", { followers: 2_000, views: 600, ageHours: 60, text: "Honest question for SaaS founders: do you show annual prices by default on your pricing page, or monthly?" }],
    ["lo1", "unqualified", { followers: 1_500, views: 40, ageHours: 50, text: "pricing page finally done, shipping tomorrow, wish me luck with the new plan names" }],
  ];
  for (const [key, cls, o] of specs) posts[key] = await makePost(key, cls, o);
  // Two observations of the first post, newest inserted first.
  unwrap(
    await svc()
      .from("post_observations")
      .insert([
        { post_id: posts.br1.id, observed_at: new Date(Date.now() - 2 * HOUR).toISOString(), views: 24_000, likes: 480, replies: 96, reposts: 72, quotes: 2, bookmarks: 48, source: "search" },
        { post_id: posts.br1.id, observed_at: new Date(Date.now() - 30 * HOUR).toISOString(), views: 9_000, likes: 200, replies: 30, reposts: 20, quotes: 1, bookmarks: 10, source: "search" },
      ])
      .select("id"),
    "insert observations",
  );
}, LONG);

beforeEach(async () => {
  // Each account may make 60 requests a minute; this file makes more than that, so each test starts afresh.
  await resetCounters();
});

afterAll(async () => {
  const db = svc();
  const allRuns = new Set(runIds);
  if (userIds.length > 0) for (const r of unwrapRows(await db.from("research_runs").select("id").in("user_id", userIds), "list runs")) allRuns.add(r.id);
  if (topicIds.length > 0) for (const r of unwrapRows(await db.from("research_runs").select("id").in("topic_id", topicIds), "list topic runs")) allRuns.add(r.id);
  const runList = [...allRuns];
  await deleteJobs({ userIds, runIds: runList });
  for (const id of topicIds) await deleteJobs({ dedupePrefix: sweepJobKey(id) });
  const reportKeys = [...reportIds].map((id) => `creator-report:${id}`);
  const reportJobIds: string[] = [];
  for (const key of reportKeys) reportJobIds.push(...unwrapRows(await db.from("jobs").select("id").eq("dedupe_key", key), "list report jobs").map((j) => j.id));
  for (const key of reportKeys) await deleteJobs({ dedupePrefix: key });
  if (reportJobIds.length > 0) {
    await db.from("provider_calls").delete().in("job_id", reportJobIds);
    await db.from("system_events").delete().in("job_id", reportJobIds);
  }
  if (userIds.length > 0) {
    await db.from("provider_calls").delete().in("user_id", userIds);
    await db.from("saved_items").delete().in("user_id", userIds);
    await db.from("content_drafts").delete().in("user_id", userIds);
    await db.from("research_sessions").delete().in("user_id", userIds);
    await db.from("research_runs").delete().in("user_id", userIds);
    await db.from("user_topics").delete().in("user_id", userIds);
    await db.from("creator_reports").delete().in("requested_by", userIds);
  }
  if (runList.length > 0) {
    await db.from("provider_calls").delete().in("run_id", runList);
    await db.from("system_events").delete().in("detail->>runId", runList);
    await db.from("research_runs").delete().in("id", runList);
  }
  if (findingIds.length > 0) await db.from("findings").delete().in("id", findingIds);
  if (topicIds.length > 0) await db.from("topics").delete().in("id", topicIds);
  await db.from("creator_reports").delete().like("handle", `${PREFIX}%`);
  // Removes their posts, observations and links too.
  await db.from("creators").delete().like("handle_lower", `${PREFIX}%`);
  const kinds: AllowanceKind[] = ["research", "deepResearch", "followUps", "grades", "drafts", "apiResearch"];
  const counters = [
    ...userIds.flatMap((id) => [...kinds.map((k) => buckets.usage(k, id)), buckets.apiAccount(id), topicAdditionsBucket(id), saveReadBucket(id)]),
    ...[...ips].flatMap((ip) => [buckets.apiBadKeyIp(ip), visitorReportBucket(ip)]),
  ];
  await db.from("rate_limits").delete().in("bucket", counters);
  for (const id of userIds) await db.auth.admin.deleteUser(id);
  configureFake();
}, LONG);

/* ------------------------------------------------------------------------------------------------
 * Keys, permissions and limits
 * ---------------------------------------------------------------------------------------------- */

describe("authentication", () => {
  it("refuses a missing, malformed, unknown, revoked or expired key with 401 and no rate-limit headers", async () => {
    const attempts: [CallInit, RegExp | null][] = [
      [{}, null],
      [{ key: "nonsense" }, null],
      [{ key: generateApiKey().key }, null],
      [{ key: keys.aRevoked }, /revoked/i],
      [{ key: keys.aExpired }, /expired/i],
      [{ headers: { authorization: `Basic ${Buffer.from("a:b").toString("base64")}` } }, null],
    ];
    for (const [init, message] of attempts) {
      const answer = await api("GET", "/me", init);
      expect(answer.status).toBe(401);
      expect(errorCode(answer)).toBe("unauthorized");
      if (message) expect(errorMessage(answer)).toMatch(message);
      expect(answer.headers.get("x-ratelimit-limit")).toBeNull();
      expect(answer.headers.get("cache-control")).toBe("no-store");
    }
    // The key is checked before the body is read: no key and a broken body is still a 401.
    expect((await api("POST", "/research", { raw: "{broken" })).status).toBe(401);
  });

  it("requires the operation's permission", async () => {
    const refusals: [string, "GET" | "POST" | "DELETE", string, unknown][] = [
      [keys.aRead, "POST", "/research", { question: "Which pricing pages work?" }],
      [keys.aRead, "POST", "/investigate", { post_url: `https://x.com/${posts.br1.handle}/status/${posts.br1.platformId}` }],
      [keys.aRead, "POST", "/creators/reports", { handle: `${PREFIX}zz` }],
      [keys.aRead, "POST", "/drafts", { session_id: randomUUID(), kind: "hooks" }],
      [keys.aRead, "POST", "/saved", { post_id: posts.br1.id }],
      [keys.aRead, "POST", "/topics", { name: "Anything" }],
      [keys.aRead, "DELETE", `/topics/${topic.id}`, undefined],
      [keys.aRead, "DELETE", `/research/${randomUUID()}`, undefined],
      [keys.aRead, "DELETE", `/saved/${randomUUID()}`, undefined],
      [keys.aWrite, "GET", "/me", undefined],
      [keys.aWrite, "GET", "/feed", undefined],
      [keys.aWrite, "POST", `/research/${randomUUID()}/messages`, { text: "More?" }],
      [keys.aResearch, "GET", "/saved", undefined],
      [keys.aResearch, "POST", "/saved", { post_id: posts.br1.id }],
    ];
    for (const [key, method, path, body] of refusals) {
      const answer = await api(method, path, { key, body });
      expect(answer.status, `${method} ${path}`).toBe(403);
      expect(errorCode(answer)).toBe("forbidden");
      expect(errorMessage(answer)).toMatch(/permission/);
    }
    // Nothing was started or changed by a refused request.
    expect(unwrapRows(await svc().from("research_sessions").select("id").eq("user_id", A.id), "sessions")).toEqual([]);
    expect(unwrapRows(await svc().from("user_topics").select("topic_id").eq("user_id", A.id), "follows")).toEqual([{ topic_id: topic.id }]);
  });

  it("counts requests per account and answers 429 with Retry-After when the minute's budget is spent", async () => {
    const limit = (await getPolicy({ fresh: true })).usage.apiRequestsPerMinute;
    const ok = await api("GET", "/me", { key: keys.bFull });
    expect(ok.status).toBe(200);
    expect(Number(ok.headers.get("x-ratelimit-limit"))).toBe(limit);
    expect(Number(ok.headers.get("x-ratelimit-remaining"))).toBe(limit - 1);
    const reset = Number(ok.headers.get("x-ratelimit-reset"));
    expect(reset * 1000).toBeGreaterThan(Date.now());
    expect(reset * 1000).toBeLessThanOrEqual(Date.now() + 61_000);

    const intoMinute = Date.now() % 60_000;
    if (intoMinute > 55_000) await new Promise((resolve) => setTimeout(resolve, 60_500 - intoMinute));
    await takeLimit(buckets.apiAccount(B.id), { limit: limit * 2, windowSeconds: 60, cost: limit });
    const limited = await api("GET", "/me", { key: keys.bFull });
    expect(limited.status).toBe(429);
    expect(errorCode(limited)).toBe("rate_limited");
    const retry = Number(limited.headers.get("retry-after"));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(60);
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");
  }, LONG);

  it("limits keys that do not work per address", async () => {
    const ip = newIp();
    await takeLimit(buckets.apiBadKeyIp(ip), { ...AUTH_LIMITS.apiBadKeyPerIp, cost: AUTH_LIMITS.apiBadKeyPerIp.limit });
    const refused = await api("GET", "/me", { key: generateApiKey().key, ip });
    expect(refused.status).toBe(429);
    expect(errorCode(refused)).toBe("rate_limited");
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    // A working key from the same address is served.
    expect((await api("GET", "/me", { key: keys.aFull, ip })).status).toBe(200);
  });

  it("refuses work that needs a confirmed email with 403", async () => {
    const answer = await api("POST", "/research", { key: keys.cFull, body: { question: "Which onboarding emails get replies?" } });
    expect(answer.status).toBe(403);
    expect(errorCode(answer)).toBe("forbidden");
    expect(errorMessage(answer)).toMatch(/confirm your email/i);
  });
});

describe("addresses", () => {
  it("serves the OpenAPI document without a key", async () => {
    const answer = await api("GET", "/openapi.json");
    expect(answer.status).toBe(200);
    expect(answer.json.openapi).toBe("3.1.0");
    expect(Object.keys(answer.json.paths as object)).toEqual(expect.arrayContaining(["/me", "/research", "/saved", "/drafts/{id}"]));
  });

  it("answers unknown addresses and unsupported methods as JSON", async () => {
    for (const path of ["", "/", "/nothing/here", "/research/runs"]) {
      const answer = await api("GET", path, { key: keys.aFull });
      expect(answer.status, path).toBe(404);
      expect(errorCode(answer)).toBe("not_found");
    }
    const wrongMethod = await api("PUT", "/me", { key: keys.aFull, body: {} });
    expect(wrongMethod.status).toBe(405);
    expect(errorCode(wrongMethod)).toBe("method_not_allowed");
    expect(wrongMethod.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    expect((await api("GET", "/investigate", { key: keys.aFull })).status).toBe(405);
    expect((await api("DELETE", "/drafts", { key: keys.aFull })).status).toBe(405);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Account and topics
 * ---------------------------------------------------------------------------------------------- */

describe("GET /me", () => {
  it("returns the account, the key's permissions, today's allowances and the request budget", async () => {
    const me = documented(AccountSchema, await api("GET", "/me", { key: keys.aFull }));
    expect(me).toMatchObject({ email: A.email, name: "Ada Tester", email_confirmed: true, scopes: ["read", "research", "write"] });
    expect(me.allowances.map((a) => a.kind)).toEqual(expect.arrayContaining(["research", "deep_research", "follow_ups", "creator_reports", "drafts", "api_research"]));
    for (const allowance of me.allowances) {
      expectIso(allowance.reset_at);
      expect(allowance.label).not.toMatch(BANNED);
    }
    expect(me.rate_limit?.limit).toBeGreaterThan(0);

    const readOnly = documented(AccountSchema, await api("GET", "/me", { key: keys.aRead }));
    expect(readOnly.scopes).toEqual(["read"]);
    const nameless = documented(AccountSchema, await api("GET", "/me", { key: keys.bFull }));
    expect(nameless).toMatchObject({ email: B.email, name: null });
    const unconfirmed = documented(AccountSchema, await api("GET", "/me", { key: keys.cFull }));
    expect(unconfirmed.email_confirmed).toBe(false);
  });

  it("is read by the browser extension", async () => {
    const { connection, deps } = extension(keys.aFull);
    const outcome = await callApi(connection, { type: "me" }, deps);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || !outcome.account) throw new Error("not connected");
    expect(outcome.account).toMatchObject({ email: A.email, name: "Ada Tester", scopes: ["read", "research", "write"] });
    expect(missingScopes(outcome.account)).toEqual([]);
    expect(outcome.account.allowances.map((a) => a.key)).toEqual(expect.arrayContaining(["research", "creatorreports", "apiresearch"]));
    for (const line of outcome.account.allowances) expect(line.text).not.toBe("—");

    const readOnly = await callApi(extension(keys.aRead).connection, { type: "me" }, extension(keys.aRead).deps);
    if (!readOnly.ok || !readOnly.account) throw new Error("not connected");
    expect(missingScopes(readOnly.account)).toEqual(["research", "write"]);

    const revoked = await callApi(extension(keys.aRevoked).connection, { type: "me" }, extension(keys.aRevoked).deps);
    expect(revoked).toMatchObject({ ok: false, code: "unauthorized", next: "settings" });
  });
});

describe("topics", () => {
  it("follows a short subject, says so when it is already followed, lists and stops following", async () => {
    const name = `Sourdough starters ${sfx}`;
    const wakesBefore = deferred.count;
    const created = await api("POST", "/topics", { key: keys.aFull, body: { name } });
    expect(created.status).toBe(201);
    const followed = documented(TopicFollowedSchema, created);
    expect(followed).toMatchObject({ status: "followed", already_following: false, topic: { name, added_by: "manual" } });
    addedTopicId = followed.topic.id;
    topicIds.push(addedTopicId);
    if (followed.research === "started") expect(deferred.count).toBe(wakesBefore + 1);

    const again = await api("POST", "/topics", { key: keys.aWrite, body: { name: name.toUpperCase() } });
    expect(again.status).toBe(200);
    expect(documented(TopicFollowedSchema, again)).toMatchObject({ already_following: true, topic: { id: addedTopicId } });

    const list = documented(TopicListSchema, await api("GET", "/topics", { key: keys.aRead }));
    expect(list.next_cursor).toBeNull();
    expect(list.data.map((t) => t.id).sort()).toEqual([topic.id, addedTopicId].sort());
    for (const t of list.data) expectIso(t.followed_at);

    // Another account never sees or changes this account's topics.
    expect(documented(TopicListSchema, await api("GET", "/topics", { key: keys.bFull })).data).toEqual([]);
    expect((await api("DELETE", `/topics/${addedTopicId}`, { key: keys.bFull })).status).toBe(404);

    const removed = await api("DELETE", `/topics/${addedTopicId}`, { key: keys.aWrite });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ id: addedTopicId, deleted: true });
    const twice = await api("DELETE", `/topics/${addedTopicId}`, { key: keys.aWrite });
    expect(twice.status).toBe(404);
    expect((await api("DELETE", "/topics/not-a-topic", { key: keys.aWrite })).status).toBe(404);
  });

  it("hands a longer description to the background and answers 202", async () => {
    const wakesBefore = deferred.count;
    const answer = await api("POST", "/topics", { key: keys.bFull, body: { name: `I run a small bakery and write about sourdough for home bakers, mostly short threads ${sfx}.` } });
    expect(answer.status).toBe(202);
    expect(answer.body).toEqual({ status: "queued" });
    expect(deferred.count).toBe(wakesBefore + 1);
  });

  it("refuses requests it cannot read (400) and values it cannot accept (422)", async () => {
    expect((await api("POST", "/topics", { key: keys.aFull, raw: "{name:" })).status).toBe(400);
    expect((await api("POST", "/topics", { key: keys.aFull, raw: "[]" })).status).toBe(400);
    expect((await api("POST", "/topics", { key: keys.aFull })).status).toBe(400);
    for (const body of [{}, { name: 5 }, { name: "   " }, { name: "x".repeat(1501) }]) {
      const answer = await api("POST", "/topics", { key: keys.aFull, body });
      expect(answer.status, JSON.stringify(body).slice(0, 40)).toBe(422);
      expect(errorCode(answer)).toBe("unprocessable");
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * The library
 * ---------------------------------------------------------------------------------------------- */

describe("posts", () => {
  it("searches measured posts strongest first, never listing Low reach, page by page", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const answer = await api("GET", `/posts?q=${WORD}&limit=2${cursor ? `&cursor=${cursor}` : ""}`, { key: keys.aRead });
      expect(answer.status).toBe(200);
      const list = documented(LibraryPostListSchema, answer);
      expect(list.data.length).toBeLessThanOrEqual(2);
      seen.push(...list.data.map((p) => p.id));
      for (const item of list.data) {
        expect(item.class_label).not.toBe("Low reach");
        expect(item.post.classification).not.toBe("unqualified");
      }
      cursor = list.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([posts.br1.id, posts.br2.id, posts.hp1.id, posts.em1.id, posts.di1.id]);

    const first = documented(LibraryPostListSchema, await api("GET", `/posts?q=${WORD}&limit=5`, { key: keys.bFull }));
    expect(first.data.map((p) => [p.class_label, p.proven])).toEqual([
      ["Breakout", true],
      ["Breakout", true],
      ["High performer", expect.any(Boolean)],
      ["Emerging", false],
      ["Discussion", false],
    ]);
    expect(first.data[0]?.post).toMatchObject({ handle: posts.br1.handle, platform_post_id: posts.br1.platformId });
  });

  it("narrows by class, topic and date", async () => {
    const emerging = documented(LibraryPostListSchema, await api("GET", `/posts?q=${WORD}&class=emerging`, { key: keys.aRead }));
    expect(emerging.data.map((p) => p.id)).toEqual([posts.em1.id]);
    const both = documented(LibraryPostListSchema, await api("GET", `/posts?q=${WORD}&class=breakout,discussion`, { key: keys.aRead }));
    expect(both.data.map((p) => p.id)).toEqual([posts.br1.id, posts.br2.id, posts.di1.id]);
    const recent = documented(LibraryPostListSchema, await api("GET", `/posts?q=${WORD}&since=${new Date(Date.now() - 30 * HOUR).toISOString()}`, { key: keys.aRead }));
    expect(recent.data.map((p) => p.id)).toEqual([posts.em1.id]);

    const byTopic = documented(LibraryPostListSchema, await api("GET", `/posts?topic=${topic.slug}&q=${WORD}`, { key: keys.aRead }));
    expect(byTopic.data).toHaveLength(5);
    const byTopicId = documented(LibraryPostListSchema, await api("GET", `/posts?topic=${topic.id}&q=${WORD}`, { key: keys.aRead }));
    expect(byTopicId.data).toHaveLength(5);
    // A topic this account neither follows nor can see publicly is "not found".
    const hidden = await api("GET", `/posts?topic=${topic.id}`, { key: keys.bFull });
    expect(hidden.status).toBe(404);
    expect(errorCode(hidden)).toBe("not_found");
  });

  it("refuses bad filters with 400", async () => {
    for (const query of ["class=low_reach", "limit=0", "limit=51", "cursor=not-ours", "since=yesterday", `q=${"x".repeat(201)}`]) {
      const answer = await api("GET", `/posts?${query}`, { key: keys.aRead });
      expect(answer.status, query).toBe(400);
      expect(errorCode(answer)).toBe("invalid_request");
    }
  });

  it("returns one post by library id or X id, Low reach included, with its observations oldest first", async () => {
    const detail = documented(LibraryPostDetailSchema, await api("GET", `/posts/${posts.br1.id}`, { key: keys.aRead }));
    expect(detail).toMatchObject({ id: posts.br1.id, class_label: "Breakout", proven: true });
    expect(detail.observations.map((o) => o.views)).toEqual([9_000, 24_000]);
    for (const o of detail.observations) expectIso(o.observed_at);
    const byXid = documented(LibraryPostDetailSchema, await api("GET", `/posts/${posts.br1.platformId}`, { key: keys.bFull }));
    expect(byXid.id).toBe(posts.br1.id);
    const low = documented(LibraryPostDetailSchema, await api("GET", `/posts/${posts.lo1.id}`, { key: keys.aRead }));
    expect(low).toMatchObject({ class_label: "Low reach", proven: false });
    expect(low.post.role).not.toBe("example");
    expect((await api("GET", `/posts/${randomUUID()}`, { key: keys.aRead })).status).toBe(404);
    expect((await api("GET", "/posts/hello", { key: keys.aRead })).status).toBe(404);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Research
 * ---------------------------------------------------------------------------------------------- */

describe("research", () => {
  it(
    "starts research (202 with ids to poll), and the investigation's report can be read when it is written",
    async () => {
      const wakesBefore = deferred.count;
      const started = await api("POST", "/research", { key: keys.aFull, body: { question: "Which SaaS pricing page posts are working right now?", depth: "quick" } });
      expect(started.status).toBe(202);
      const ids = z.object({ session_id: z.string().uuid(), run_id: z.string().uuid(), message_id: z.string().uuid() }).parse(started.body);
      main.sessionId = ids.session_id;
      main.runId = ids.run_id;
      runIds.add(ids.run_id);
      expect(deferred.count).toBe(wakesBefore + 1);
      expect(unwrapOne(await svc().from("research_sessions").select("origin").eq("id", ids.session_id).single(), "session").origin).toBe("api");
      expect(unwrapOne(await svc().from("research_runs").select("origin, depth").eq("id", ids.run_id).single(), "run")).toMatchObject({ origin: "api", depth: "quick" });

      // Its first step is queued (for later: see the note on the job queue at the top of this file).
      const planned = unwrapRows(await svc().from("jobs").select("kind, run_at").eq("run_id", ids.run_id), "planning step");
      expect(planned.map((j) => j.kind)).toEqual(["research.plan"]);
      expect(Date.parse(planned[0]?.run_at ?? "")).toBeGreaterThan(Date.now() + 30 * 60_000);

      const queued = documented(RunSchema, await api("GET", `/research/runs/${ids.run_id}`, { key: keys.aRead }));
      expect(queued).toMatchObject({ id: ids.run_id, session_id: ids.session_id, report: null, completed_at: null });
      expect(["queued", "running"]).toContain(queued.status);
      expectIso(queued.created_at);

      await writeReport(ids.run_id, [posts.br1, posts.br2, posts.hp1, posts.em1, posts.di1]);

      const run = documented(RunSchema, await api("GET", `/research/runs/${ids.run_id}`, { key: keys.aRead }));
      expect(["complete", "partial"]).toContain(run.status);
      expect(run.report).not.toBeNull();
      expectIso(run.completed_at);
      const evidence = run.report?.evidence ?? [];
      expect(evidence.length).toBeGreaterThan(0);
      expect(evidence[0]?.role).toBe("example");
      for (const e of evidence) expect(e.classification).not.toBe("unqualified");
      main.evidence = EvidenceItemSchema.parse(evidence[0]);

      const session = documented(SessionSchema, await api("GET", `/research/${ids.session_id}`, { key: keys.aRead }));
      expect(session).toMatchObject({ id: ids.session_id, origin: "api", busy: null });
      expect(session.messages.map((m) => m.kind)).toEqual(expect.arrayContaining(["question", "report"]));
      expect(session.runs.map((r) => r.id)).toEqual([ids.run_id]);
      expect(session.messages.find((m) => m.kind === "question")?.text).toBe("Which SaaS pricing page posts are working right now?");
    },
    LONG,
  );

  it("refuses research requests it cannot accept", async () => {
    expect((await api("POST", "/research", { key: keys.aFull, raw: "not json" })).status).toBe(400);
    for (const body of [{}, { question: "" }, { question: 42 }, { question: "x".repeat(2001) }, { question: "A fine question?", depth: "huge" }, { question: "A fine question?", session_id: 7 }]) {
      const answer = await api("POST", "/research", { key: keys.aFull, body });
      expect(answer.status, JSON.stringify(body).slice(0, 60)).toBe(422);
      expect(errorCode(answer)).toBe("unprocessable");
    }
    // Continuing a conversation that does not exist, or is not this account's, is "not found".
    expect((await api("POST", "/research", { key: keys.aFull, body: { question: "A fine question?", session_id: "nope" } })).status).toBe(404);
    const foreign = await api("POST", "/research", { key: keys.bFull, body: { question: "Continue this please", session_id: main.sessionId } });
    expect(foreign.status).toBe(404);
  });

  it("keeps every account's research to itself", async () => {
    for (const [method, path, body] of [
      ["GET", `/research/${main.sessionId}`, undefined],
      ["GET", `/research/runs/${main.runId}`, undefined],
      ["POST", `/research/${main.sessionId}/messages`, { text: "And for agencies?" }],
      ["DELETE", `/research/${main.sessionId}`, undefined],
    ] as const) {
      const answer = await api(method, path, { key: keys.bFull, body });
      expect(answer.status, `${method} ${path}`).toBe(404);
      expect(errorCode(answer)).toBe("not_found");
      // Exactly what a session that does not exist answers.
      const missing = await api(method, path.replace(main.sessionId, randomUUID()).replace(main.runId, randomUUID()), { key: keys.aFull, body });
      expect(missing.status).toBe(404);
      expect(errorMessage(missing)).toBe(errorMessage(answer));
    }
    expect(documented(SessionListSchema, await api("GET", "/research", { key: keys.bFull })).data).toEqual([]);
    expect(unwrapOne(await svc().from("research_sessions").select("id").eq("id", main.sessionId).single(), "still there").id).toBe(main.sessionId);
  });

  it("investigates a post on X, from the extension and from the API, and limits work in progress", async () => {
    const url = `https://x.com/${posts.hp1.handle}/status/${posts.hp1.platformId}`;
    const fromExtension = await callApi(extension(keys.aFull).connection, { type: "investigate", postId: posts.hp1.platformId, handle: posts.hp1.handle }, extension(keys.aFull).deps);
    expect(fromExtension).toMatchObject({ ok: true, action: "investigate" });
    const extSession = unwrapRows(await svc().from("research_sessions").select("id, origin").eq("user_id", A.id).eq("origin", "extension"), "extension sessions");
    expect(extSession).toHaveLength(1);
    const extRun = unwrapOne(await svc().from("research_runs").select("id, origin, question").eq("session_id", extSession[0].id).single(), "extension run");
    runIds.add(extRun.id);
    expect(extRun.origin).toBe("extension");
    expect(extRun.question).toContain(posts.hp1.platformId);
    expect(extRun.question).toContain(DEFAULT_INVESTIGATE_QUESTION);

    const wakesBefore = deferred.count;
    const direct = await api("POST", "/investigate", { key: keys.aResearch, body: { post_url: url, question: "What made this one travel?" } });
    expect(direct.status).toBe(202);
    const ids = z.object({ session_id: z.string(), run_id: z.string(), message_id: z.string() }).parse(direct.body);
    runIds.add(ids.run_id);
    expect(deferred.count).toBe(wakesBefore + 1);
    expect(unwrapOne(await svc().from("research_runs").select("origin, question").eq("id", ids.run_id).single(), "run")).toMatchObject({ origin: "api", question: expect.stringContaining("What made this one travel?") });

    // Two investigations are in progress: a third waits.
    const third = await api("POST", "/research", { key: keys.aFull, body: { question: "And what about onboarding emails?" } });
    expect(third.status).toBe(429);
    expect(errorCode(third)).toBe("rate_limited");
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
    const busyExtension = await callApi(extension(keys.aFull).connection, { type: "investigate", postId: posts.br2.platformId, handle: posts.br2.handle }, extension(keys.aFull).deps);
    expect(busyExtension).toMatchObject({ ok: false, code: "rate_limited", next: "wait" });

    expect((await api("POST", "/investigate", { key: keys.aFull, body: { post_url: "https://example.com/not-x" } })).status).toBe(422);
    expect((await api("POST", "/investigate", { key: keys.aFull, body: {} })).status).toBe(422);

    // Lists page by page, most recently active first; deleting needs the write permission.
    const pageOne = documented(SessionListSchema, await api("GET", "/research?limit=2", { key: keys.aRead }));
    expect(pageOne.data).toHaveLength(2);
    expect(pageOne.next_cursor).not.toBeNull();
    const pageTwo = documented(SessionListSchema, await api("GET", `/research?limit=2&cursor=${encodeURIComponent(pageOne.next_cursor ?? "")}`, { key: keys.aRead }));
    const all = [...pageOne.data, ...pageTwo.data].map((s) => s.id);
    expect(new Set(all)).toEqual(new Set([main.sessionId, extSession[0].id, ids.session_id]));
    expect((await api("GET", "/research?cursor=garbage", { key: keys.aRead })).status).toBe(400);
    expect((await api("GET", "/research?limit=500", { key: keys.aRead })).status).toBe(400);

    for (const sessionId of [extSession[0].id, ids.session_id]) {
      const deleted = await api("DELETE", `/research/${sessionId}`, { key: keys.aWrite });
      expect(deleted.status).toBe(200);
      expect(deleted.body).toEqual({ id: sessionId, deleted: true });
      expect((await api("GET", `/research/${sessionId}`, { key: keys.aRead })).status).toBe(404);
    }
    expect((await api("DELETE", `/research/${ids.session_id}`, { key: keys.aWrite })).status).toBe(404);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * Findings and drafts
 * ---------------------------------------------------------------------------------------------- */

describe("feed and findings", () => {
  it("lists the followed topics' findings page by page and returns one finding", async () => {
    const evidence = main.evidence;
    if (!evidence) throw new Error("the research test did not run");
    for (const [i, title] of [`Show the starting price ${sfx}`, `Name who each plan is for ${sfx}`].entries()) {
      const finding = await upsertFinding(
        {
          kind: "opportunity",
          topicId: topic.id,
          title,
          summary: "Founders respond to pricing pages that show a real starting price.",
          body: {
            kind: "opportunity",
            topic: topic.name,
            hook: "Your pricing page is hiding the one number buyers want",
            format: "Single post",
            audience: "SaaS founders",
            why: "Posts that show a clear starting price did well [P1].",
            original_angle: "Walk through one before-and-after of your own pricing page.",
            evidence: [evidence],
          },
          evidenceLevel: "demonstrated",
          independentCreators: 1,
          score: 50 + i,
          lens: "opportunities",
          sourceRunId: null,
          noveltyKey: themeKey(title),
          postIds: [evidence.post_id],
        },
        new Date(Date.now() - i * 60_000),
      );
      findingIds.push(finding.id);
      findings.push(finding.id);
    }

    const all = documented(FindingListSchema, await api("GET", "/feed", { key: keys.aRead }));
    expect(all.data.map((f) => f.id).sort()).toEqual([...findings].sort());
    const one = all.data[0];
    expectIso(one?.first_seen_at);
    expect(one?.topic).toMatchObject({ id: topic.id, slug: topic.slug });

    const first = documented(FindingListSchema, await api("GET", `/feed?limit=1&topic=${topic.slug}&kind=opportunity`, { key: keys.aRead }));
    expect(first.data).toHaveLength(1);
    expect(first.next_cursor).not.toBeNull();
    const second = documented(FindingListSchema, await api("GET", `/feed?limit=1&topic=${topic.slug}&kind=opportunity&cursor=${encodeURIComponent(first.next_cursor ?? "")}`, { key: keys.aRead }));
    expect(second.data).toHaveLength(1);
    expect(new Set([...first.data, ...second.data].map((f) => f.id))).toEqual(new Set(findings));
    expect(documented(FindingListSchema, await api("GET", "/feed?kind=trend", { key: keys.aRead })).data).toEqual([]);
    for (const query of ["kind=nonsense", "limit=101", "since=never", "cursor=%%%"]) expect((await api("GET", `/feed?${query}`, { key: keys.aRead })).status, query).toBe(400);

    const finding = documented(FindingSchema, await api("GET", `/findings/${findings[0]}`, { key: keys.aRead }));
    expect(finding).toMatchObject({ id: findings[0], kind: "opportunity", evidence_level: "demonstrated" });
    expect(finding.body.evidence[0]?.post_id).toBe(evidence.post_id);

    // An account that does not follow the topic (and the topic has no public page) sees none of it.
    expect(documented(FindingListSchema, await api("GET", "/feed", { key: keys.bFull })).data.filter((f) => findings.includes(f.id))).toEqual([]);
    expect((await api("GET", `/findings/${findings[0]}`, { key: keys.bFull })).status).toBe(404);
    expect((await api("GET", `/feed?topic=${topic.id}`, { key: keys.bFull })).status).toBe(404);
    expect((await api("GET", `/findings/${randomUUID()}`, { key: keys.aRead })).status).toBe(404);
  }, LONG);
});

describe("drafts", () => {
  it(
    "writes drafts from research and from a finding (202), then lists and returns them",
    async () => {
      const wakesBefore = deferred.count;
      const fromResearch = await api("POST", "/drafts", { key: keys.aResearch, body: { session_id: main.sessionId, kind: "hooks", count: 3, instructions: "Short and direct." } });
      expect(fromResearch.status).toBe(202);
      main.draftId = z.object({ draft_id: z.string().uuid() }).strict().parse(fromResearch.body).draft_id;
      expect(deferred.count).toBe(wakesBefore + 1);
      const fromFinding = await api("POST", "/drafts", { key: keys.aFull, body: { finding_id: findings[0], kind: "post", platform: "linkedin" }, headers: { "X-Legiit-Client": "extension/1.2.0" } });
      expect(fromFinding.status).toBe(202);
      main.findingDraftId = z.object({ draft_id: z.string().uuid() }).parse(fromFinding.body).draft_id;
      expect(unwrapOne(await svc().from("content_drafts").select("source").eq("id", main.findingDraftId).single(), "draft").source).toMatchObject({ finding_id: findings[0], origin: "extension" });

      const pending = documented(DraftSchema, await api("GET", `/drafts/${main.draftId}`, { key: keys.aRead }));
      expect(pending).toMatchObject({ id: main.draftId, session_id: main.sessionId, kind: "hooks", status: "pending", content: null });

      const drained = await drainJobs({ userIds: [A.id], kinds: ["content.generate"] });
      expect(drained.errors).toEqual([]);

      const ready = documented(DraftSchema, await api("GET", `/drafts/${main.draftId}`, { key: keys.aRead }));
      expect(ready.status).toBe("ready");
      expect(ready.content?.items.length).toBeGreaterThan(0);
      expectIso(ready.created_at);

      const list = documented(DraftListSchema, await api("GET", "/drafts?limit=1", { key: keys.aRead }));
      expect(list.data).toHaveLength(1);
      expect(list.next_cursor).not.toBeNull();
      const rest = documented(DraftListSchema, await api("GET", `/drafts?limit=1&cursor=${encodeURIComponent(list.next_cursor ?? "")}`, { key: keys.aRead }));
      expect(new Set([...list.data, ...rest.data].map((d) => d.id))).toEqual(new Set([main.draftId, main.findingDraftId]));
      const ofSession = documented(DraftListSchema, await api("GET", `/drafts?session_id=${main.sessionId}`, { key: keys.aRead }));
      expect(ofSession.data.map((d) => d.id)).toEqual([main.draftId]);

      // Another account cannot read them or write from this account's research.
      expect((await api("GET", `/drafts/${main.draftId}`, { key: keys.bFull })).status).toBe(404);
      expect(documented(DraftListSchema, await api("GET", "/drafts", { key: keys.bFull })).data).toEqual([]);
      expect((await api("POST", "/drafts", { key: keys.bFull, body: { session_id: main.sessionId, kind: "hooks" } })).status).toBe(404);
    },
    LONG,
  );

  it("refuses draft requests it cannot accept", async () => {
    for (const body of [
      { kind: "hooks" },
      { session_id: main.sessionId, finding_id: findings[0], kind: "hooks" },
      { session_id: main.sessionId, kind: "novel" },
      { session_id: main.sessionId, kind: "hooks", count: 0 },
      { session_id: main.sessionId, kind: "hooks", count: 2.5 },
      { session_id: main.sessionId, kind: "hooks", platform: "myspace" },
      { session_id: main.sessionId, kind: "hooks", instructions: "x".repeat(1001) },
    ]) {
      const answer = await api("POST", "/drafts", { key: keys.aFull, body });
      expect(answer.status, JSON.stringify(body).slice(0, 80)).toBe(422);
    }
    expect((await api("POST", "/drafts", { key: keys.aFull, body: { session_id: randomUUID(), kind: "hooks" } })).status).toBe(404);
    expect((await api("GET", `/drafts/${randomUUID()}`, { key: keys.aRead })).status).toBe(404);
    expect((await api("GET", "/drafts?limit=abc", { key: keys.aRead })).status).toBe(400);
  });
});

describe("follow-up messages", () => {
  it("accepts a message about finished research (202) and answers 409 while it is being worked on", async () => {
    const wakesBefore = deferred.count;
    const posted = await api("POST", `/research/${main.sessionId}/messages`, { key: keys.aResearch, body: { text: "Which of these would work for an agency?" } });
    expect(posted.status).toBe(202);
    expect(z.object({ message_id: z.string().uuid(), session_id: z.literal(main.sessionId) }).strict().parse(posted.body).message_id).toBeTruthy();
    expect(deferred.count).toBe(wakesBefore + 1);
    const busy = await api("POST", `/research/${main.sessionId}/messages`, { key: keys.aResearch, body: { text: "And for freelancers?" } });
    expect(busy.status).toBe(409);
    expect(errorCode(busy)).toBe("conflict");
    const session = documented(SessionSchema, await api("GET", `/research/${main.sessionId}`, { key: keys.aRead }));
    expect(session.busy).not.toBeNull();
    for (const body of [{}, { text: "" }, { text: "x".repeat(2001) }]) expect((await api("POST", `/research/${main.sessionId}/messages`, { key: keys.aResearch, body })).status).toBe(422);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Saved items
 * ---------------------------------------------------------------------------------------------- */

describe("saved", () => {
  const saved: Record<string, string> = {};

  it(
    "saves posts, findings, research and drafts, and saving again returns the same item",
    async () => {
      const post = documented(SavedItemSchema, await api("POST", "/saved", { key: keys.aWrite, body: { post_id: posts.br1.id, note: "Strong opener", tags: ["Hooks", "#pricing"] } }));
      expect(post).toMatchObject({ kind: "post", note: "Strong opener", tags: ["hooks", "pricing"], source: "api", post: { state: "available", post_id: posts.br1.id, class_label: "Breakout", proven: true } });
      expectIso(post.saved_at);
      saved.post = post.id;

      // A post we have never measured is read at once (the demo reader).
      const unknownId = snowflake(Date.now() - 5 * DAY);
      const wakesBefore = deferred.count;
      const read = documented(SavedItemSchema, await api("POST", "/saved", { key: keys.aFull, body: { post_url: `https://x.com/${PREFIX}new/status/${unknownId}` }, headers: { "X-Legiit-Client": "extension/1.2.0" } }));
      expect(read).toMatchObject({ kind: "post", source: "extension" });
      expect(deferred.count).toBe(wakesBefore + 1);
      if (read.kind === "post" && read.post.state === "available") {
        expect(read.post.evidence.platform_post_id).toBe(unknownId);
        // Labelled by its class, never by a role in some report.
        expect(["Breakout", "High performer", "Emerging", "Discussion", "Low reach"]).toContain(read.post.class_label);
      }
      saved.read = read.id;

      const finding = documented(SavedItemSchema, await api("POST", "/saved", { key: keys.aWrite, body: { finding_id: findings[0] } }));
      expect(finding).toMatchObject({ kind: "finding", finding: { state: "current", finding_id: findings[0] } });
      saved.finding = finding.id;
      const research = documented(SavedItemSchema, await api("POST", "/saved", { key: keys.aWrite, body: { session_id: main.sessionId, tags: ["pricing"] } }));
      expect(research).toMatchObject({ kind: "research", research: { state: "available", session_id: main.sessionId } });
      saved.research = research.id;
      const draft = documented(SavedItemSchema, await api("POST", "/saved", { key: keys.aWrite, body: { draft_id: main.draftId } }));
      expect(draft).toMatchObject({ kind: "draft", draft: { state: "available", draft_id: main.draftId } });
      saved.draft = draft.id;

      const again = documented(SavedItemSchema, await api("POST", "/saved", { key: keys.aWrite, body: { post_id: posts.br1.id } }));
      expect(again).toMatchObject({ id: saved.post, note: "Strong opener" });
      const cleared = documented(SavedItemSchema, await api("POST", "/saved", { key: keys.aWrite, body: { post_id: posts.br1.platformId, note: null } }));
      expect(cleared).toMatchObject({ id: saved.post, note: null });

      // The extension's own "save" reaches the same item.
      const fromExtension = await callApi(extension(keys.aFull).connection, { type: "save", postId: posts.br1.platformId, handle: posts.br1.handle }, extension(keys.aFull).deps);
      expect(fromExtension).toMatchObject({ ok: true, action: "save" });
      expect(unwrapRows(await svc().from("saved_items").select("id").eq("user_id", A.id).eq("post_id", posts.br1.id), "saved rows")).toEqual([{ id: saved.post }]);

      const savedOnly = documented(SessionListSchema, await api("GET", "/research?saved=true", { key: keys.aRead }));
      expect(savedOnly.data.map((s) => s.id)).toEqual([main.sessionId]);
    },
    LONG,
  );

  it("lists saved items page by page and by kind", async () => {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const list: z.output<typeof SavedListSchema> = documented(SavedListSchema, await api("GET", `/saved?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { key: keys.aRead }));
      ids.push(...list.data.map((item) => item.id));
      cursor = list.next_cursor;
      if (!cursor) break;
    }
    expect(ids.sort()).toEqual(Object.values(saved).sort());
    const onlyPosts = documented(SavedListSchema, await api("GET", "/saved?kind=post", { key: keys.aRead }));
    expect(onlyPosts.data.map((item) => item.id).sort()).toEqual([saved.post, saved.read].sort());
    const tagged = documented(SavedListSchema, await api("GET", "/saved?tag=pricing", { key: keys.aRead }));
    expect(tagged.data.map((item) => item.id).sort()).toEqual([saved.post, saved.research].sort());
    for (const query of ["kind=everything", "limit=0", "cursor=not-a-cursor"]) expect((await api("GET", `/saved?${query}`, { key: keys.aRead })).status, query).toBe(400);
  });

  it("refuses saves it cannot accept", async () => {
    for (const body of [
      {},
      { note: "Nothing to save" },
      { post_id: posts.br1.id, finding_id: findings[0] },
      { post_url: "https://example.com/someone/status/1" },
      { post_url: "https://x.com/someone" },
      { post_id: posts.br1.id, note: "x".repeat(501) },
      { post_id: posts.br1.id, tags: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] },
      { post_id: posts.br1.id, tags: "hooks" },
    ]) {
      const answer = await api("POST", "/saved", { key: keys.aWrite, body });
      expect(answer.status, JSON.stringify(body).slice(0, 80)).toBe(422);
      expect(errorCode(answer)).toBe("unprocessable");
    }
    expect((await api("POST", "/saved", { key: keys.aWrite, body: { post_id: randomUUID() } })).status).toBe(404);
    expect((await api("POST", "/saved", { key: keys.aWrite, body: { session_id: randomUUID() } })).status).toBe(404);
  });

  it("keeps every account's saved items to itself, and removes them", async () => {
    expect(documented(SavedListSchema, await api("GET", "/saved", { key: keys.bFull })).data).toEqual([]);
    for (const [method, path, body] of [
      ["DELETE", `/saved/${saved.post}`, undefined],
      ["POST", "/saved", { session_id: main.sessionId }],
      ["POST", "/saved", { draft_id: main.draftId }],
    ] as const) {
      const answer = await api(method, path, { key: keys.bFull, body });
      expect(answer.status, `${method} ${path}`).toBe(404);
    }
    const removed = await api("DELETE", `/saved/${saved.post}`, { key: keys.aWrite });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ id: saved.post, deleted: true });
    expect((await api("DELETE", `/saved/${saved.post}`, { key: keys.aWrite })).status).toBe(404);
    expect((await api("DELETE", "/saved/not-an-id", { key: keys.aWrite })).status).toBe(404);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Creators
 * ---------------------------------------------------------------------------------------------- */

describe("creator reports", () => {
  it(
    "prepares a report (202), returns it when ready, and shows the creator's public summary",
    async () => {
      const handle = `${PREFIX}cr`;
      const wakesBefore = deferred.count;
      const accepted = await api("POST", "/creators/reports", { key: keys.aResearch, body: { handle: `@${handle}` }, headers: { "X-Legiit-Client": "extension/1.2.0" } });
      expect(accepted.status).toBe(202);
      const { report_id: reportId, reused } = z.object({ report_id: z.string().uuid(), reused: z.boolean() }).strict().parse(accepted.body);
      reportIds.add(reportId);
      expect(reused).toBe(false);
      expect(deferred.count).toBe(wakesBefore + 1);
      expect(unwrapOne(await svc().from("creator_reports").select("requested_via, requested_by").eq("id", reportId).single(), "report")).toEqual({ requested_via: "extension", requested_by: A.id });

      const queued = documented(CreatorReportStatusSchema, await api("GET", `/creators/reports/${reportId}`, { key: keys.aRead }));
      expect(queued).toMatchObject({ id: reportId, handle, report: null });
      expect(["queued", "running"]).toContain(queued.status);

      const drained = await drainJobs({ dedupePrefix: `creator-report:${reportId}` });
      expect(drained.errors).toEqual([]);
      const ready = documented(CreatorReportStatusSchema, await api("GET", `/creators/reports/${reportId}`, { key: keys.aRead }));
      expect(ready.status).toBe("complete");
      expect(ready.report).not.toBeNull();
      expectIso(ready.completed_at);

      // Another account cannot read it, exactly as if it did not exist.
      const foreign = await api("GET", `/creators/reports/${reportId}`, { key: keys.bFull });
      expect(foreign.status).toBe(404);
      const missing = await api("GET", `/creators/reports/${randomUUID()}`, { key: keys.bFull });
      expect(errorMessage(missing)).toBe(errorMessage(foreign));

      unwrap(await svc().from("creators").update({ is_public: true }).eq("handle_lower", handle).select("id"), "publish creator");
      const creator = documented(PublicCreatorSchema, await api("GET", `/creators/${handle}`, { key: keys.bFull }));
      expect(creator.handle.toLowerCase()).toBe(handle);
      expect(creator.grade).not.toBeNull();
      expect((await api("GET", `/creators/@${handle.toUpperCase()}`, { key: keys.bFull })).status).toBe(200);
      expect((await api("GET", `/creators/${PREFIX}nobody`, { key: keys.bFull })).status).toBe(404);
      expect((await api("GET", "/creators/not a handle!", { key: keys.bFull })).status).toBe(404);
    },
    LONG,
  );

  it("is asked for by the browser extension, and refuses handles it cannot read", async () => {
    const outcome = await callApi(extension(keys.aFull).connection, { type: "report", handle: `${PREFIX}cx` }, extension(keys.aFull).deps);
    expect(outcome).toMatchObject({ ok: true, action: "report" });
    for (const row of unwrapRows(await svc().from("creator_reports").select("id").eq("requested_by", A.id), "reports")) reportIds.add(row.id);
    expect(unwrapOne(await svc().from("creator_reports").select("requested_via").ilike("handle", `${PREFIX}cx`).single(), "report").requested_via).toBe("extension");

    for (const body of [{}, { handle: "" }, { handle: "not a handle!!" }, { handle: 12 }]) {
      const answer = await api("POST", "/creators/reports", { key: keys.aFull, body });
      expect(answer.status, JSON.stringify(body)).toBe(422);
    }
    expect((await api("GET", "/creators/reports/not-an-id", { key: keys.aRead })).status).toBe(404);
  });
});

describe("allowances", () => {
  it("answers 429 allowance_reached with Retry-After until midnight UTC when today's allowance is used", async () => {
    const policy = await getPolicy({ fresh: true });
    await takeLimit(buckets.usage("drafts", B.id), { limit: 10_000, windowSeconds: 86_400, cost: policy.usage.draftsPerDay + 5 });
    const answer = await api("POST", "/drafts", { key: keys.bFull, body: { finding_id: findings[0], kind: "hooks" } });
    expect(answer.status).toBe(429);
    expect(errorCode(answer)).toBe("allowance_reached");
    const retry = Number(answer.headers.get("retry-after"));
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    expect(retry).toBeGreaterThan(0);
    expect(Math.abs(retry - (midnight - now.getTime()) / 1000)).toBeLessThan(10);
    expect(answer.headers.get("x-ratelimit-limit")).not.toBeNull();
    expect(errorMessage(answer)).not.toMatch(BANNED);
  });
});
