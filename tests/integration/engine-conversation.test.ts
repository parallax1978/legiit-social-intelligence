import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { researchEmailKey } from "@/lib/agents/notify";
import type { Actor } from "@/lib/auth/actor";
import { resolveTopic } from "@/lib/corpus/topics";
import { ProviderError, RetryableError } from "@/lib/errors";
import { themeKey, upsertFinding } from "@/lib/feed/store";
import type { Assessment, Classification } from "@/lib/intel/types";
import type { JobContext, JobKind } from "@/lib/jobs/types";
import { buckets, peekLimit, takeLimit, type AllowanceKind } from "@/lib/limits";
import { createDraft, deleteDraft, getDraft, listDrafts, runContent } from "@/lib/research/content";
import type { Strategy } from "@/lib/research/context";
import * as dispatch from "@/lib/research/dispatch";
import type * as DispatchModule from "@/lib/research/dispatch";
import { NO_EVIDENCE_HEADLINE, WRITING_INCOMPLETE } from "@/lib/research/engine/fallback";
import { synthesizeRun } from "@/lib/research/engine/synthesize";
import { ResearchError } from "@/lib/research/errors";
import { runFollowUp } from "@/lib/research/followup";
import { attachPosts, beginRun, createRun, loadRun, saveRunPosts, transition, type Run, type RunPost } from "@/lib/research/runs";
import {
  archiveSession,
  cancelRun,
  deleteSession,
  getAllowances,
  getRunView,
  getSessionView,
  listSessions,
  markRunViewed,
  postMessage,
  renameSession,
  startResearch,
} from "@/lib/research/sessions";
import { ReportSchema, type Brief, type Report } from "@/lib/research/types";
import type { MessageView } from "@/lib/research/views";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import * as xai from "@/lib/xai";
import type * as XaiModule from "@/lib/xai";
import { configureFake } from "@/lib/xai/fake";
import { deleteJobs, drainJobs } from "../support/drain";

/**
 * Writing reports, conversations and drafts end to end with the demo provider.
 *
 * Fixtures (accounts, creators, posts, a topic, a finding) are created directly with unique names
 * and removed afterwards. Investigations are brought to the writing step by hand: planning and
 * searching belong to other modules and are not run here. Only this file's own jobs are run.
 */

vi.mock("@/lib/xai", async (importOriginal) => {
  const actual = await importOriginal<typeof XaiModule>();
  return {
    ...actual,
    writeReport: vi.fn(actual.writeReport),
    analysePosts: vi.fn(actual.analysePosts),
    routeMessage: vi.fn(actual.routeMessage),
    answerFollowUp: vi.fn(actual.answerFollowUp),
    writeContent: vi.fn(actual.writeContent),
  };
});

// A test may make queueing fail once, to reach the clean-up of a start that failed half-way.
vi.mock("@/lib/research/dispatch", async (importOriginal) => {
  const actual = await importOriginal<typeof DispatchModule>();
  return { ...actual, enqueueRunJob: vi.fn(actual.enqueueRunJob) };
});

const HOUR = 3_600_000;
const DAY_SECONDS = 86_400;
const LONG = 120_000;
const MINE: JobKind[] = ["research.synthesize", "research.followup", "content.generate"];
/** Words a customer must never read (the demo provider's own "Demo mode" sentence is checked separately). */
const BANNED = /\b(grok|xai|x\.ai|prompts?|tokens?|jobs?|queues?|workers?|pipelines?|schemas?|provider|ingest|corpus|outliers?|baselines?|qualified|unqualified|real-time|guaranteed|verified)\b/i;

function randomWord(length: number): string {
  return Array.from({ length }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

const sfx = randomWord(6);
/** Private words of the customer: must never reach a shared table or a job payload. */
const MARKER = `zqx${sfx}pmk`;
const MAIN_QUESTION = `What pricing page posts are working for SaaS founders right now? Internal note ${MARKER}`;

const userIds: string[] = [];
const creatorIds: string[] = [];
const topicIds: string[] = [];
const findingIds: string[] = [];
const startedAt = new Date();
let real: typeof XaiModule;
let realDispatch: typeof DispatchModule;
let livePolicy: Policy;
let lowBits = Math.floor(Math.random() * 1_000_000);

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

function install(): void {
  vi.mocked(xai.writeReport).mockImplementation(real.writeReport);
  vi.mocked(xai.analysePosts).mockImplementation(real.analysePosts);
  vi.mocked(xai.routeMessage).mockImplementation(real.routeMessage);
  vi.mocked(xai.answerFollowUp).mockImplementation(real.answerFollowUp);
  vi.mocked(xai.writeContent).mockImplementation(real.writeContent);
  vi.mocked(dispatch.enqueueRunJob).mockImplementation(realDispatch.enqueueRunJob);
}

function asJson(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

async function makeActor(label: string): Promise<Actor> {
  const email = `it-${sfx}-${label}@example.test`;
  const { data, error } = await svc().auth.admin.createUser({ email, password: `Pw-${randomUUID()}`, email_confirm: true });
  if (error || !data.user) throw new Error(`could not create test user ${label}: ${error?.message ?? "no user"}`);
  userIds.push(data.user.id);
  return { userId: data.user.id, email, emailVerified: true, isAdmin: false, via: "api_key", scopes: ["*"], db: svc() };
}

async function used(kind: AllowanceKind, userId: string): Promise<number> {
  return (await peekLimit(buckets.usage(kind, userId), { limit: 10_000, windowSeconds: DAY_SECONDS })).used;
}

/** Use up the rest of today's allowance of one kind. */
async function exhaust(kind: AllowanceKind, userId: string, limit: number): Promise<void> {
  const left = limit - (await used(kind, userId));
  if (left > 0) await takeLimit(buckets.usage(kind, userId), { limit: 10_000, windowSeconds: DAY_SECONDS, cost: left });
}

async function resetAllowance(kind: AllowanceKind, userId: string): Promise<void> {
  unwrap(await svc().from("rate_limits").delete().eq("bucket", buckets.usage(kind, userId)).select("bucket"), "reset allowance");
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<ResearchError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ResearchError)) throw new Error(`expected a ResearchError "${code}", got ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  expect(err.code).toBe(code);
  return err;
}

function jobCtx(kind: JobKind, over: Partial<JobContext["job"]> = {}, isLastAttempt = false): JobContext {
  return {
    job: { id: randomUUID(), kind, attempts: isLastAttempt ? 3 : 1, maxAttempts: 3, runId: null, userId: null, lens: null, background: false, paid: true, ...over },
    policy: livePolicy,
    signal: new AbortController().signal,
    remainingMs: () => 240_000,
    extendLease: async () => {},
    isLastAttempt,
  };
}

async function mustLoad(runId: string): Promise<Run> {
  const run = await loadRun(runId);
  if (!run) throw new Error(`run ${runId} is missing`);
  return run;
}

function snowflake(postedMs: number): string {
  lowBits = (lowBits + 1) % 4_000_000;
  return ((BigInt(postedMs) - BigInt("1288834974657")) * BigInt(4_194_304) + BigInt(lowBits)).toString();
}

type Fixture = { key: string; creatorId: string; handle: string; postId: string; text: string; classification: Classification; followers: number };

const SCORE: Record<Classification, number> = { verified_outlier: 90, high_performer: 75, emerging: 60, discussion: 30, unqualified: 5 };

function assessment(classification: Classification, views: number, followers: number, ageHours: number, summary: string): Assessment {
  const compared = classification === "verified_outlier";
  return {
    version: 1,
    classification,
    score: SCORE[classification],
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
    summary,
  };
}

async function makePost(key: string, classification: Classification, o: { followers: number; views: number; ageHours: number; text: string; summary: string }): Promise<Fixture> {
  const handle = `e${sfx}_${key}`;
  const creator = unwrapOne(await svc().from("creators").insert({ handle, followers: o.followers }).select("id").single(), "insert creator");
  creatorIds.push(creator.id);
  const posted = Date.now() - o.ageHours * HOUR;
  const pid = snowflake(posted);
  const a = assessment(classification, o.views, o.followers, o.ageHours, o.summary);
  const row = unwrapOne(
    await svc()
      .from("posts")
      .insert({
        platform_post_id: pid,
        creator_id: creator.id,
        url: `https://x.com/${handle}/status/${pid}`,
        text: o.text,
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
        performance_score: a.score,
      })
      .select("id")
      .single(),
    "insert post",
  );
  return { key, creatorId: creator.id, handle, postId: row.id, text: o.text, classification, followers: o.followers };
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

function strategy(sufficient: boolean): Strategy {
  return {
    diagnoses: [],
    provenByRound: [3],
    relevantByRound: [6],
    baselinesUsed: 0,
    measured: [],
    stopReason: sufficient ? null : "round_limit",
    investigation: null,
    lastDecision: {
      action: "synthesize",
      sufficient,
      reasons: sufficient ? ["targets_met"] : ["round_limit"],
      gaps: sufficient ? [] : ["We found fewer proven examples than we aimed for."],
    },
  };
}

type Judged = { post: Fixture; relevance: number; role: RunPost["role"]; rejectReason?: string | null };

/** Start an investigation the normal way, then bring it to the writing step with the given evidence. */
async function writingRun(actor: Actor, question: string, judged: Judged[], opts: { sessionId?: string; topicId?: string | null; sufficient?: boolean } = {}) {
  const started = await startResearch(actor, { question, origin: "app", sessionId: opts.sessionId });
  // Planning and searching are other modules' work: their first step is removed, not run.
  unwrap(await svc().from("jobs").delete().eq("run_id", started.runId).eq("kind", "research.plan").select("id"), "remove planning step");
  expect(await beginRun(started.runId)).toBe(true);
  const moved = await transition(
    started.runId,
    { phases: ["planning"] },
    { phase: "writing", patch: { brief: BRIEF, strategy: strategy(opts.sufficient ?? true), topicId: opts.topicId ?? null } },
  );
  expect(moved).toBe(true);
  if (judged.length > 0) {
    await attachPosts(
      started.runId,
      judged.map((j) => ({ postId: j.post.postId, source: "live" as const, round: 1 })),
    );
    await saveRunPosts(
      judged.map((j, i) => ({
        runId: started.runId,
        postId: j.post.postId,
        source: "live",
        round: 1,
        searchId: null,
        relevance: j.relevance,
        relevanceReason: "On topic",
        classification: j.post.classification,
        role: j.role,
        rejectReason: j.rejectReason ?? null,
        rank: i + 1,
        alias: null,
      })),
    );
  }
  return started;
}

async function enqueueSynthesis(runId: string): Promise<void> {
  const run = await mustLoad(runId);
  await realDispatch.enqueueRunJob(run, "research.synthesize", { runId }, { dedupeKey: realDispatch.runJobKey.write(runId) });
}

/** Every customer-facing sentence of a report (the posts themselves are other people's words). */
function reportTexts(report: Report): string[] {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  const skip = new Set(["evidence", "window", "generated_at"]);
  for (const [key, value] of Object.entries(report)) if (!skip.has(key)) walk(value);
  return out;
}

function expectCustomerWording(texts: readonly string[]): void {
  for (const text of texts) {
    // The built-in demo provider labels its own output; a real report never has this sentence.
    if (/^Demo mode:/.test(text)) continue;
    expect(text, `customer-facing text: ${text}`).not.toMatch(BANNED);
  }
}

/** Proven examples first, then early signals, then discussion; never a Low reach post. */
function expectLeadsWithProof(report: Report): void {
  const roles = report.evidence.map((e) => e.role);
  const rank = { example: 0, emerging: 1, discussion: 2 } as const;
  for (let i = 1; i < roles.length; i++) expect(rank[roles[i]]).toBeGreaterThanOrEqual(rank[roles[i - 1]]);
  expect(roles[0]).toBe("example");
  for (const e of report.evidence) {
    expect(e.classification).not.toBe("unqualified");
    if (e.role === "example") expect(["verified_outlier", "high_performer"]).toContain(e.classification);
    if (e.classification === "emerging") expect(e.role).toBe("emerging");
    if (e.classification === "discussion") expect(e.role).toBe("discussion");
  }
}

async function messages(sessionId: string) {
  return unwrapRows(
    await svc().from("research_messages").select("id, role, kind, content, status, run_id, data, created_at").eq("session_id", sessionId).order("created_at", { ascending: true }),
    "load messages",
  );
}

async function sessionRuns(sessionId: string): Promise<string[]> {
  return unwrapRows(await svc().from("research_runs").select("id").eq("session_id", sessionId), "load runs").map((r) => r.id);
}

function onlyMessage(view: { messages: MessageView[] } | null, predicate: (m: MessageView) => boolean): MessageView {
  const found = (view?.messages ?? []).filter(predicate);
  expect(found).toHaveLength(1);
  return found[0];
}

async function drainMine(userId: string) {
  const result = await drainJobs({ userIds: [userId], kinds: MINE, maxJobs: 40 });
  expect(result.errors).toEqual([]);
  return result;
}

/* ------------------------------------------------------------------------------------------------
 * Fixtures and clean-up
 * ---------------------------------------------------------------------------------------------- */

let alice: Actor;
let bob: Actor;
let carol: Actor;
let dave: Actor;
let topicId: string;
const posts: Record<string, Fixture> = {};
const main = { sessionId: "", runId: "", messageId: "", report: null as Report | null, draftId: "" };

beforeAll(async () => {
  configureFake({ latency: false });
  real = await vi.importActual<typeof XaiModule>("@/lib/xai");
  realDispatch = await vi.importActual<typeof DispatchModule>("@/lib/research/dispatch");
  livePolicy = await getPolicy({ fresh: true });
  install();

  [alice, bob, carol, dave] = await Promise.all([makeActor("alice"), makeActor("bob"), makeActor("carol"), makeActor("dave")]);
  const topic = await resolveTopic({ name: `${sfx} SaaS pricing pages`, origin: "admin" });
  topicIds.push(topic.id);
  topicId = topic.id;

  const specs: [string, Classification, { followers: number; views: number; ageHours: number; text: string; summary: string }][] = [
    [
      "br1",
      "verified_outlier",
      {
        followers: 6_000,
        views: 24_000,
        ageHours: 72,
        text: "Pricing page teardown: we put the plan most customers choose in the middle column, named who each plan is for, and moved the annual discount toggle above the fold. Paid signups rose the following week.",
        summary: "24,000 views, about 8 times this creator's usual results.",
      },
    ],
    [
      "br2",
      "verified_outlier",
      {
        followers: 40_000,
        views: 180_000,
        ageHours: 80,
        text: "Stop hiding your prices behind a demo request. Founders who show a clear starting price and one sentence about who should pick each tier get fewer tire kickers and much better sales calls.",
        summary: "180,000 views, about 60 times this creator's usual results.",
      },
    ],
    [
      "hp1",
      "high_performer",
      {
        followers: 9_000,
        views: 15_000,
        ageHours: 70,
        text: "My rules for every SaaS pricing page: lead with the outcome instead of the feature list, keep the comparison table short, and answer the refund question right under the buttons where people hesitate.",
        summary: "15,000 views, well above what posts on this subject usually reach.",
      },
    ],
    [
      "em1",
      "emerging",
      {
        followers: 3_000,
        views: 4_000,
        ageHours: 20,
        text: "Testing usage based pricing on our landing page this week. The calculator lets visitors type their team size and see the monthly cost before they ever talk to us. Early replies are positive so far.",
        summary: "4,000 views in its first 20 hours.",
      },
    ],
    [
      "em2",
      "emerging",
      {
        followers: 2_500,
        views: 3_200,
        ageHours: 18,
        text: "Small change on our pricing page: replaced the vague contact us tier with a real number and a short note on what is included. Curious how this changes demo bookings over the next month.",
        summary: "3,200 views in its first 18 hours.",
      },
    ],
    [
      "di1",
      "discussion",
      {
        followers: 2_000,
        views: 600,
        ageHours: 60,
        text: "Honest question for SaaS founders: do you show annual prices by default on your pricing page, or monthly? I keep going back and forth and every guide I read says something different.",
        summary: "600 views.",
      },
    ],
    [
      "low1",
      "unqualified",
      {
        followers: 1_500,
        views: 40,
        ageHours: 50,
        text: "pricing page finally done, shipping tomorrow, wish me luck with the launch and with the new plan names that nobody on the team agrees on",
        summary: "40 views.",
      },
    ],
  ];
  for (const [key, cls, o] of specs) posts[key] = await makePost(key, cls, o);
}, LONG);

afterEach(() => {
  install();
});

afterAll(async () => {
  const db = svc();
  const runIds = userIds.length > 0 ? unwrapRows(await db.from("research_runs").select("id").in("user_id", userIds), "list test runs").map((r) => r.id) : [];
  await deleteJobs({ userIds, runIds });
  if (userIds.length > 0) {
    unwrap(await db.from("provider_calls").delete().in("user_id", userIds), "delete provider calls");
    unwrap(await db.from("shares").delete().in("user_id", userIds), "delete shares");
    unwrap(await db.from("content_drafts").delete().in("user_id", userIds), "delete drafts");
    unwrap(await db.from("research_sessions").delete().in("user_id", userIds), "delete conversations");
    unwrap(await db.from("research_runs").delete().in("user_id", userIds), "delete runs");
    unwrap(await db.from("user_topics").delete().in("user_id", userIds), "delete followed topics");
  }
  if (runIds.length > 0) {
    unwrap(await db.from("provider_calls").delete().in("run_id", runIds), "delete run provider calls");
    unwrap(await db.from("system_events").delete().in("detail->>runId", runIds), "delete run events");
  }
  if (findingIds.length > 0) unwrap(await db.from("findings").delete().in("id", findingIds), "delete findings");
  if (topicIds.length > 0) unwrap(await db.from("topics").delete().in("id", topicIds), "delete topics");
  if (creatorIds.length > 0) unwrap(await db.from("creators").delete().in("id", creatorIds), "delete creators");
  const kinds: AllowanceKind[] = ["research", "deepResearch", "followUps", "grades", "drafts", "apiResearch"];
  for (const id of userIds) {
    unwrap(
      await db
        .from("rate_limits")
        .delete()
        .in(
          "bucket",
          kinds.map((k) => buckets.usage(k, id)),
        ),
      "delete allowance counters",
    );
    await db.auth.admin.deleteUser(id);
  }
  configureFake();
}, LONG);

/* ------------------------------------------------------------------------------------------------
 * 1–2. Starting research
 * ---------------------------------------------------------------------------------------------- */

describe("starting research", () => {
  it("creates the conversation, the question, a queued investigation with its settings, and exactly one planning step", async () => {
    const before = await used("research", alice.userId);
    const question = "Which onboarding emails get replies from new SaaS users?";
    const started = await startResearch(alice, { question, origin: "app" });

    const session = unwrapOne(await svc().from("research_sessions").select("*").eq("id", started.sessionId).single(), "load conversation");
    expect(session).toMatchObject({ user_id: alice.userId, origin: "app", status: "active", title: question });
    const message = unwrapOne(await svc().from("research_messages").select("*").eq("id", started.messageId).single(), "load question");
    expect(message).toMatchObject({ role: "user", kind: "question", status: "pending", run_id: started.runId, content: question });

    const run = await mustLoad(started.runId);
    expect(run).toMatchObject({ status: "queued", phase: "planning", userId: alice.userId, sessionId: started.sessionId, origin: "user", notifyOnComplete: true });
    expect(run.depthName).toBe(livePolicy.research.defaultDepth);
    expect(run.policy?.depthName).toBe(livePolicy.research.defaultDepth);
    expect(run.policy?.models).toEqual(livePolicy.models);

    const jobs = unwrapRows(await svc().from("jobs").select("kind, status, payload, dedupe_key, user_id").eq("run_id", started.runId), "list jobs");
    expect(jobs).toEqual([{ kind: "research.plan", status: "queued", payload: { runId: started.runId }, dedupe_key: realDispatch.runJobKey.plan(started.runId), user_id: alice.userId }]);
    expect(await used("research", alice.userId)).toBe(before + 1);
    expect((await getAllowances(alice)).research.used).toBe(before + 1);

    const view = await getSessionView(alice, started.sessionId);
    expect(view?.messages.map((m) => [m.kind, m.status])).toEqual([["question", "pending"]]);
    expect(view?.busy).toEqual({ runId: started.runId, messageId: started.messageId });
    const listed = await listSessions(alice);
    expect(listed.items.find((s) => s.id === started.sessionId)).toMatchObject({ preview: question, lastRun: { id: started.runId, status: "queued", phase: "planning" } });

    // Stopping it before it searched gives the allowance back and closes the question.
    expect(await cancelRun(alice, started.runId)).toBe(true);
    expect((await mustLoad(started.runId)).status).toBe("cancelled");
    expect(unwrapRows(await svc().from("jobs").select("status").eq("run_id", started.runId), "list jobs")).toEqual([{ status: "cancelled" }]);
    expect(await used("research", alice.userId)).toBe(before);
    expect(unwrapOne(await svc().from("research_messages").select("status").eq("id", started.messageId).single(), "load question").status).toBe("complete");
    expect(await cancelRun(alice, started.runId)).toBe(false);
  });

  it("refuses in order — unconfirmed email, pause, too many in progress, allowance — and a refusal uses nothing", async () => {
    const limit = livePolicy.usage.researchPerDay;
    const paused: Policy = { ...livePolicy, pauses: { ...livePolicy.pauses, userResearch: true } };
    const question = "What makes a strong cold email subject line?";
    const fillers: string[] = [];
    for (let i = 0; i < livePolicy.usage.maxConcurrentRunsPerUser; i++) {
      fillers.push(await createRun({ sessionId: null, userId: carol.userId, origin: "user", question: "Earlier question", depthName: "standard", policy: livePolicy }));
    }
    await exhaust("research", carol.userId, limit);
    const state = async () => ({
      used: await used("research", carol.userId),
      sessions: unwrapRows(await svc().from("research_sessions").select("id").eq("user_id", carol.userId), "count conversations").length,
      runs: unwrapRows(await svc().from("research_runs").select("id").eq("user_id", carol.userId), "count runs").length,
    });
    const before = await state();

    await expectCode(startResearch(carol, { question: "hi", origin: "app" }), "invalid_input");
    await expectCode(startResearch({ ...carol, emailVerified: false }, { question, origin: "app" }, { policy: paused }), "not_verified");
    await expectCode(startResearch(carol, { question, origin: "app" }, { policy: paused }), "paused");
    const busy = await expectCode(startResearch(carol, { question, origin: "app" }), "too_many_running");
    expect(busy.message).not.toMatch(BANNED);
    expect(await state()).toEqual(before);

    unwrap(await svc().from("research_runs").delete().in("id", fillers).select("id"), "remove filler runs");
    const refused = await expectCode(startResearch(carol, { question, origin: "app" }), "allowance_reached");
    expect(refused.message).toMatch(/research runs?/);
    expect(refused.message).not.toMatch(BANNED);
    expect(await state()).toEqual({ ...before, runs: 0 });
  });

  it("a deep investigation uses both allowances; a start that fails after taking them gives them back", async () => {
    const r0 = await used("research", dave.userId);
    const d0 = await used("deepResearch", dave.userId);
    const deep = await startResearch(dave, { question: "Which LinkedIn carousel formats get saved most?", depth: "deep", origin: "app" });
    expect(await used("research", dave.userId)).toBe(r0 + 1);
    expect(await used("deepResearch", dave.userId)).toBe(d0 + 1);
    expect((await mustLoad(deep.runId)).policy?.depthName).toBe("deep");
    expect(await cancelRun(dave, deep.runId)).toBe(true);
    expect(await used("research", dave.userId)).toBe(r0);
    expect(await used("deepResearch", dave.userId)).toBe(d0);

    // Through the API it also uses an API research unit.
    const a0 = await used("apiResearch", dave.userId);
    const viaApi = await startResearch(dave, { question: "Which webinar titles fill seats?", origin: "api" });
    expect(await used("apiResearch", dave.userId)).toBe(a0 + 1);
    expect(await cancelRun(dave, viaApi.runId)).toBe(true);
    expect(await used("apiResearch", dave.userId)).toBe(a0);

    const sessionsBefore = unwrapRows(await svc().from("research_sessions").select("id").eq("user_id", dave.userId), "count conversations").length;
    const runsBefore = unwrapRows(await svc().from("research_runs").select("id").eq("user_id", dave.userId), "count runs").length;
    vi.mocked(dispatch.enqueueRunJob).mockRejectedValueOnce(new Error("The step could not be queued"));
    await expect(startResearch(dave, { question: "Which newsletter intros keep readers?", depth: "deep", origin: "app" })).rejects.toThrow("The step could not be queued");
    expect(await used("research", dave.userId)).toBe(r0);
    expect(await used("deepResearch", dave.userId)).toBe(d0);
    expect(unwrapRows(await svc().from("research_sessions").select("id").eq("user_id", dave.userId), "count conversations")).toHaveLength(sessionsBefore);
    expect(unwrapRows(await svc().from("research_runs").select("id").eq("user_id", dave.userId), "count runs")).toHaveLength(runsBefore);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 3–5. Writing the report
 * ---------------------------------------------------------------------------------------------- */

describe("writing the report", () => {
  it(
    "writes a complete report that leads with proven examples, posts it, remembers it and schedules one email",
    async () => {
      const judged: Judged[] = [
        { post: posts.br1, relevance: 0.95, role: "example" },
        { post: posts.br2, relevance: 0.9, role: "example" },
        { post: posts.hp1, relevance: 0.9, role: "example" },
        { post: posts.em1, relevance: 0.85, role: "discussion" },
        { post: posts.em2, relevance: 0.8, role: "discussion" },
        { post: posts.di1, relevance: 0.8, role: "discussion" },
        // Judged on-topic, but Low reach: never evidence.
        { post: posts.low1, relevance: 0.9, role: "discussion" },
      ];
      const started = await writingRun(alice, MAIN_QUESTION, judged, { topicId });
      Object.assign(main, { sessionId: started.sessionId, runId: started.runId, messageId: started.messageId });
      await enqueueSynthesis(started.runId);
      const drained = await drainJobs({ runIds: [started.runId], kinds: ["research.synthesize"] });
      expect(drained).toMatchObject({ done: 1, failed: 0, errors: [] });

      const run = await mustLoad(started.runId);
      expect(run.status).toBe("complete");
      expect(run.phase).toBe("done");
      const parsed = ReportSchema.safeParse(run.report);
      expect(parsed.success).toBe(true);
      const report = parsed.success ? parsed.data : null;
      if (!report) throw new Error("no report");
      main.report = report;

      expect(report.evidence.length).toBeGreaterThanOrEqual(6);
      expectLeadsWithProof(report);
      expect(report.evidence.map((e) => e.post_id)).not.toContain(posts.low1.postId);
      expect(report.key_findings.length).toBeGreaterThan(0);
      expect(report.limitations.some((l) => /samples of posts/.test(l))).toBe(true);
      expectCustomerWording(reportTexts(report));

      const view = await getRunView(alice, started.runId);
      expect(view?.report?.headline).toBe(report.headline);
      expect(view?.status).toBe("complete");

      // Posted as the assistant's turn; the question is answered; the conversation remembers it.
      const msgs = await messages(started.sessionId);
      const reports = msgs.filter((m) => m.role === "assistant" && m.kind === "report");
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ run_id: started.runId, content: report.headline, status: "complete" });
      expect(msgs.find((m) => m.id === started.messageId)?.status).toBe("complete");
      const session = unwrapOne(await svc().from("research_sessions").select("title, context").eq("id", started.sessionId).single(), "load conversation");
      expect(session.title).toBe(BRIEF.objective);
      const context = session.context as { last_run_id?: string; evidence_index?: { alias: string }[]; brief?: Brief };
      expect(context.last_run_id).toBe(started.runId);
      expect(context.evidence_index?.map((e) => e.alias)).toEqual(report.evidence.map((e) => e.alias));
      expect(context.brief?.objective).toBe(BRIEF.objective);

      // The customer now follows the topic they researched.
      expect(unwrapRows(await svc().from("user_topics").select("topic_id").eq("user_id", alice.userId), "followed topics").map((t) => t.topic_id)).toContain(topicId);

      // One email, a little later, carrying ids only.
      const emails = unwrapRows(await svc().from("jobs").select("kind, status, payload, run_at, user_id").eq("dedupe_key", researchEmailKey(started.runId)), "email jobs");
      expect(emails).toHaveLength(1);
      expect(emails[0]).toMatchObject({ kind: "email.send", status: "queued", user_id: alice.userId, payload: { template: "researchComplete", userId: alice.userId, to: null, data: { runId: started.runId } } });
      expect(new Date(emails[0].run_at).getTime()).toBeGreaterThan(Date.now() + 60_000);
    },
    LONG,
  );

  it(
    "running the writing step again changes nothing; a step that stopped before posting finishes the job once",
    async () => {
      await enqueueSynthesis(main.runId);
      const again = await drainJobs({ runIds: [main.runId], kinds: ["research.synthesize"] });
      expect(again).toMatchObject({ done: 1, failed: 0 });
      const results = unwrapRows(await svc().from("jobs").select("result").eq("run_id", main.runId).eq("kind", "research.synthesize").order("created_at", { ascending: true }), "job results");
      expect(results.map((r) => r.result)).toEqual([expect.objectContaining({ status: "complete", writer: "model" }), { skipped: "finished" }]);

      // A crash between closing the run and posting it: the next attempt posts it, once.
      unwrap(await svc().from("research_messages").delete().eq("session_id", main.sessionId).eq("kind", "report").select("id"), "remove report message");
      expect(await synthesizeRun(main.runId, jobCtx("research.synthesize", { runId: main.runId, userId: alice.userId }), new Date())).toEqual({ repaired: true });
      expect(await synthesizeRun(main.runId, jobCtx("research.synthesize", { runId: main.runId, userId: alice.userId }), new Date())).toEqual({ skipped: "finished" });

      const msgs = await messages(main.sessionId);
      expect(msgs.filter((m) => m.kind === "report")).toHaveLength(1);
      expect(unwrapRows(await svc().from("jobs").select("id").eq("dedupe_key", researchEmailKey(main.runId)), "email jobs")).toHaveLength(1);
      expect((await mustLoad(main.runId)).report?.headline).toBe(main.report?.headline);
    },
    LONG,
  );

  it(
    "with nothing usable it writes an honest partial report in code, without asking the writer",
    async () => {
      const started = await writingRun(alice, "What do people post about invoice templates?", [
        { post: posts.low1, relevance: 0.9, role: "rejected", rejectReason: "low_reach" },
        { post: posts.em1, relevance: 0.3, role: "discussion" },
      ]);
      const summary = await synthesizeRun(started.runId, jobCtx("research.synthesize", { runId: started.runId, userId: alice.userId }), new Date());
      expect(summary).toMatchObject({ status: "partial", evidence: 0, writer: "no_evidence", closed: true });

      const run = await mustLoad(started.runId);
      expect(run.status).toBe("partial");
      const report = ReportSchema.parse(run.report);
      expect(report.headline).toBe(NO_EVIDENCE_HEADLINE);
      expect(report.evidence).toEqual([]);
      expect(report.confidence).toBe("limited");
      expect(report.limitations.length).toBeGreaterThan(0);
      expectCustomerWording(reportTexts(report));
      expect(vi.mocked(xai.writeReport).mock.calls.some(([ctx]) => ctx.runId === started.runId)).toBe(false);
      const calls = await svc().from("provider_calls").select("id", { count: "exact", head: true }).eq("run_id", started.runId);
      expect(calls.count).toBe(0);
      expect((await messages(started.sessionId)).filter((m) => m.kind === "report")).toHaveLength(1);
    },
    LONG,
  );

  it(
    "when the writer cannot be reached it retries, and on the last attempt reports from the evidence as partial — never failed",
    async () => {
      const started = await writingRun(
        alice,
        "Which pricing page layouts convert best?",
        [
          { post: posts.br1, relevance: 0.9, role: "example" },
          { post: posts.hp1, relevance: 0.9, role: "example" },
          { post: posts.em1, relevance: 0.9, role: "discussion" },
          { post: posts.di1, relevance: 0.9, role: "discussion" },
        ],
        { sufficient: false },
      );
      vi.mocked(xai.writeReport).mockImplementation(async (ctx, input) => {
        if (ctx.runId === started.runId) throw new ProviderError("server", "The service is busy");
        return real.writeReport(ctx, input);
      });
      const ctx = { runId: started.runId, userId: alice.userId };
      await expect(synthesizeRun(started.runId, jobCtx("research.synthesize", ctx), new Date())).rejects.toBeInstanceOf(ProviderError);
      const waiting = await mustLoad(started.runId);
      expect([waiting.status, waiting.phase]).toEqual(["running", "writing"]);
      expect((await messages(started.sessionId)).filter((m) => m.kind === "report")).toHaveLength(0);

      const summary = await synthesizeRun(started.runId, jobCtx("research.synthesize", ctx, true), new Date());
      expect(summary).toMatchObject({ status: "partial", writer: "writing_failed", closed: true });
      const run = await mustLoad(started.runId);
      expect(run.status).toBe("partial");
      const report = ReportSchema.parse(run.report);
      expect(report.limitations).toContain(WRITING_INCOMPLETE);
      expectLeadsWithProof(report);
      expect(report.answer).toMatch(/Breakout|High performer/);
      expectCustomerWording(reportTexts(report));
      expect((await messages(started.sessionId)).filter((m) => m.kind === "report")).toHaveLength(1);
    },
    LONG,
  );
});

/* ------------------------------------------------------------------------------------------------
 * 6. Follow-ups
 * ---------------------------------------------------------------------------------------------- */

describe("follow-up messages", () => {
  it(
    "answers from the evidence in hand without starting new research",
    async () => {
      const runsBefore = await sessionRuns(main.sessionId);
      const f0 = await used("followUps", alice.userId);
      const { messageId } = await postMessage(alice, main.sessionId, `Which of these posts should I learn from first? ${MARKER}`);
      expect(await used("followUps", alice.userId)).toBe(f0 + 1);
      await expectCode(postMessage(alice, main.sessionId, "And then?"), "not_ready");
      await drainMine(alice.userId);

      const view = await getSessionView(alice, main.sessionId);
      const answer = onlyMessage(view, (m) => m.kind === "answer");
      expect(answer.status).toBe("complete");
      expect(answer.answer?.from_existing_evidence).toBe(true);
      expect(answer.answer?.evidence.length).toBeGreaterThan(0);
      const known = new Set((main.report?.evidence ?? []).map((e) => e.alias));
      for (const ref of answer.text.match(/\bP\d+\b/g) ?? []) expect(known.has(ref)).toBe(true);
      expectCustomerWording([answer.text, ...(answer.answer?.followups ?? [])]);
      expect(view?.messages.find((m) => m.id === messageId)?.status).toBe("complete");
      expect(view?.busy).toBeNull();
      expect(await sessionRuns(main.sessionId)).toEqual(runsBefore);
      expect(await used("followUps", alice.userId)).toBe(f0 + 1);
    },
    LONG,
  );

  it(
    "turns a request for more into a new investigation in the same conversation and returns the follow-up unit",
    async () => {
      const f0 = await used("followUps", alice.userId);
      const r0 = await used("research", alice.userId);
      const { messageId } = await postMessage(alice, main.sessionId, `Can you find more examples from smaller accounts? ${MARKER}`);
      await drainMine(alice.userId);

      const message = unwrapOne(await svc().from("research_messages").select("run_id, status").eq("id", messageId).single(), "load follow-up");
      expect(message.run_id).not.toBeNull();
      const newRun = await mustLoad(message.run_id as string);
      expect(newRun).toMatchObject({ sessionId: main.sessionId, userId: alice.userId, status: "queued" });
      expect(newRun.question).toContain("smaller accounts");
      expect(await used("followUps", alice.userId)).toBe(f0);
      expect(await used("research", alice.userId)).toBe(r0 + 1);
      expect(unwrapRows(await svc().from("jobs").select("kind").eq("run_id", newRun.id), "new run jobs").map((j) => j.kind)).toEqual(["research.plan"]);
      const view = await getSessionView(alice, main.sessionId);
      expect(view?.busy?.runId).toBe(newRun.id);

      // Not needed for the rest of this file: stop it (the allowance comes back before searching).
      expect(await cancelRun(alice, newRun.id)).toBe(true);
      expect(await used("research", alice.userId)).toBe(r0);
      expect((await getSessionView(alice, main.sessionId))?.busy).toBeNull();
    },
    LONG,
  );

  it(
    "turns a request to write into drafts built on the report",
    async () => {
      const d0 = await used("drafts", alice.userId);
      const { messageId } = await postMessage(alice, main.sessionId, `Write 3 posts based on this research ${MARKER}`);
      await drainMine(alice.userId);

      const view = await getSessionView(alice, main.sessionId);
      const reply = onlyMessage(view, (m) => m.kind === "content");
      expect(reply.status).toBe("complete");
      expect(reply.draft?.status).toBe("ready");
      expect(reply.draft?.sessionId).toBe(main.sessionId);
      expect(reply.draft?.content?.items).toHaveLength(3);
      expect(reply.text).toBe(reply.draft?.title);
      expect(view?.messages.find((m) => m.id === messageId)?.status).toBe("complete");
      expect(await used("drafts", alice.userId)).toBe(d0 + 1);
      main.draftId = reply.draft?.id ?? "";

      const known = new Set((main.report?.evidence ?? []).map((e) => e.alias));
      for (const item of reply.draft?.content?.items ?? []) for (const ref of item.evidence) expect(known.has(ref)).toBe(true);
    },
    LONG,
  );

  it(
    "when today's research allowance is used up, says so in the conversation and keeps the follow-up unit",
    async () => {
      await exhaust("research", alice.userId, livePolicy.usage.researchPerDay);
      const f0 = await used("followUps", alice.userId);
      const runsBefore = await sessionRuns(main.sessionId);
      const { messageId } = await postMessage(alice, main.sessionId, "Can you research the latest pricing page tests?");
      await drainMine(alice.userId);

      const msgs = await messages(main.sessionId);
      const notice = msgs.filter((m) => m.kind === "notice" && (m.data as { reply_to?: string } | null)?.reply_to === messageId);
      expect(notice).toHaveLength(1);
      expect(notice[0].content).toMatch(/research runs?/);
      expect(notice[0].content).not.toMatch(BANNED);
      expect(msgs.find((m) => m.id === messageId)?.status).toBe("complete");
      expect(await sessionRuns(main.sessionId)).toEqual(runsBefore);
      expect(await used("followUps", alice.userId)).toBe(f0);
      await resetAllowance("research", alice.userId);
    },
    LONG,
  );
});

/* ------------------------------------------------------------------------------------------------
 * 7. Drafts
 * ---------------------------------------------------------------------------------------------- */

describe("drafts", () => {
  function copiedBody(): string {
    const first = main.report?.evidence[0];
    if (!first) throw new Error("no evidence");
    return first.text;
  }

  it(
    "asks for exactly one replacement of a draft that copies a post",
    async () => {
      const copied = copiedBody();
      const original = "Put the plan most people pick in the middle and say in one plain sentence who it is for [P1].";
      vi.mocked(xai.writeContent).mockClear();
      vi.mocked(xai.writeContent).mockImplementationOnce(async (ctx, input) => {
        const res = await real.writeContent(ctx, input);
        return {
          ...res,
          data: {
            title: "Pricing page posts",
            rationale: "Built on the strongest posts [P1].",
            items: [
              { label: "Option 1", body: copied, notes: null, evidence: ["P1"] },
              { label: "Option 2", body: original, notes: null, evidence: ["P1"] },
            ],
          },
        };
      });
      const { draftId } = await createDraft(alice, { kind: "post", request: "Two posts about pricing pages", count: 2, sessionId: main.sessionId });
      await drainMine(alice.userId);

      const calls = vi.mocked(xai.writeContent).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1][1].avoid).toEqual([copied]);
      expect(calls[1][1].count).toBe(1);
      const draft = await getDraft(alice, draftId);
      expect(draft?.status).toBe("ready");
      const items = draft?.content?.items ?? [];
      expect(items.map((i) => i.label)).toEqual(["Option 1", "Option 2"]);
      expect(items.map((i) => i.body)).not.toContain(copied);
      expect(items[1].body).toBe(original);
      const job = unwrapOne(await svc().from("jobs").select("result").eq("dedupe_key", `draft:${draftId}`).single(), "draft job");
      expect(job.result).toMatchObject({ status: "ready", regenerated: true, items: 2 });
    },
    LONG,
  );

  it(
    "drops what is still too close after the one replacement, and gives the draft back when nothing is left",
    async () => {
      const copied = copiedBody();
      const d0 = await used("drafts", alice.userId);
      vi.mocked(xai.writeContent).mockClear();
      vi.mocked(xai.writeContent).mockImplementation(async (ctx, input) => {
        const res = await real.writeContent(ctx, input);
        return { ...res, data: { title: "Pricing page posts", rationale: "Built on [P1].", items: [{ label: "Option 1", body: copied, notes: null, evidence: ["P1"] }] } };
      });
      const { draftId } = await createDraft(alice, { kind: "post", request: "One post", count: 1, sessionId: main.sessionId });
      expect(await used("drafts", alice.userId)).toBe(d0 + 1);
      await drainMine(alice.userId);
      expect(vi.mocked(xai.writeContent).mock.calls).toHaveLength(2);
      const draft = await getDraft(alice, draftId);
      expect(draft?.status).toBe("failed");
      expect(await used("drafts", alice.userId)).toBe(d0);
    },
    LONG,
  );

  it(
    "flags numbers the research does not support instead of presenting them as fact",
    async () => {
      vi.mocked(xai.writeContent).mockImplementationOnce(async (ctx, input) => {
        const res = await real.writeContent(ctx, input);
        return {
          ...res,
          data: {
            title: "How we got 9,999 signups",
            rationale: "This approach lifts conversions by 37% [P1].",
            items: [{ label: "Option 1", body: "We tripled trial signups to 4,700 in a month by moving the annual toggle above the plans [P1].", notes: null, evidence: ["P1"] }],
          },
        };
      });
      const { draftId } = await createDraft(alice, { kind: "post", request: "A post about our pricing page", count: 1, sessionId: main.sessionId });
      await drainMine(alice.userId);
      const draft = await getDraft(alice, draftId);
      expect(draft?.status).toBe("ready");
      const item = draft?.content?.items[0];
      expect(item?.notes).toMatch(/^Check before posting: .*4,700/);
      expect(draft?.title).not.toContain("9,999");
      expect(draft?.content?.rationale).not.toContain("37%");
    },
    LONG,
  );

  it(
    "builds a draft from an idea in the feed, and refuses one without anything to stand on",
    async () => {
      const evidence = main.report?.evidence[0];
      if (!evidence) throw new Error("no evidence");
      const title = `Show the starting price ${sfx}`;
      const finding = await upsertFinding(
        {
          kind: "opportunity",
          topicId,
          title,
          summary: "Founders respond to pricing pages that show a real starting price.",
          body: {
            kind: "opportunity",
            topic: "SaaS pricing pages",
            hook: "Your pricing page is hiding the one number buyers want",
            format: "Single post",
            audience: "SaaS founders",
            why: "Posts that show a clear starting price did well [P1].",
            original_angle: "Walk through one before-and-after of your own pricing page.",
            evidence: [evidence],
          },
          evidenceLevel: "demonstrated",
          independentCreators: 1,
          score: 50,
          lens: "opportunities",
          sourceRunId: null,
          noveltyKey: themeKey(title),
          postIds: [evidence.post_id],
        },
        new Date(),
      );
      findingIds.push(finding.id);

      const { draftId } = await createDraft(alice, { kind: "hooks", request: "", findingId: finding.id });
      await drainMine(alice.userId);
      const draft = await getDraft(alice, draftId);
      expect(draft).toMatchObject({ status: "ready", kind: "hooks", sessionId: null });
      expect(draft?.content?.items.length).toBeGreaterThan(0);
      const row = unwrapOne(await svc().from("content_drafts").select("source").eq("id", draftId).single(), "load draft");
      expect(row.source).toMatchObject({ finding_id: finding.id, session_id: null, run_id: null });

      await expectCode(createDraft(alice, { kind: "post", request: "Posts" }), "invalid_input");
      await expectCode(createDraft(alice, { kind: "post", request: "Posts", findingId: randomUUID() }), "invalid_input");
      await expectCode(createDraft(alice, { kind: "post", request: "Posts", sessionId: main.sessionId, count: 40 }), "invalid_input");
    },
    LONG,
  );
});

/* ------------------------------------------------------------------------------------------------
 * Review regressions: retries, deleted drafts, cancelling, paging
 * ---------------------------------------------------------------------------------------------- */

describe("retries and loose ends", () => {
  function contentReplyTo(msgs: Awaited<ReturnType<typeof messages>>, messageId: string) {
    const found = msgs.filter((m) => m.kind === "content" && (m.data as { reply_to?: string } | null)?.reply_to === messageId);
    expect(found).toHaveLength(1);
    return found[0];
  }

  it(
    "deleting a draft that is still being written lets the conversation move on",
    async () => {
      const { messageId } = await postMessage(alice, main.sessionId, "Write 2 posts based on this research");
      const routed = await drainJobs({ userIds: [alice.userId], kinds: ["research.followup"], maxJobs: 5 });
      expect(routed.errors).toEqual([]);
      const reply = contentReplyTo(await messages(main.sessionId), messageId);
      expect(reply.status).toBe("pending");
      const draftId = (reply.data as { draft_id?: string } | null)?.draft_id ?? "";
      expect((await getDraft(alice, draftId))?.status).toBe("pending");
      expect((await getSessionView(alice, main.sessionId))?.busy?.messageId).toBe(messageId);

      expect(await deleteDraft(alice, draftId)).toBe(true);
      const view = await getSessionView(alice, main.sessionId);
      expect(view?.busy).toBeNull();
      const closed = view?.messages.find((m) => m.id === reply.id);
      expect(closed).toMatchObject({ status: "failed", draft: null });
      expectCustomerWording([closed?.text ?? ""]);
      expect(view?.messages.find((m) => m.id === messageId)?.status).toBe("complete");

      // The queued writing step finds nothing left to write and pays for nothing.
      const calls = vi.mocked(xai.writeContent).mock.calls.length;
      await drainMine(alice.userId);
      expect(vi.mocked(xai.writeContent).mock.calls.length).toBe(calls);
    },
    LONG,
  );

  it(
    "a follow-up retried after its draft was already finished closes the turn instead of waiting for ever",
    async () => {
      const { messageId } = await postMessage(alice, main.sessionId, "Write 2 posts based on this research");
      await drainMine(alice.userId);
      const reply = contentReplyTo(await messages(main.sessionId), messageId);
      expect(reply.status).toBe("complete");

      // An attempt that stopped after posting the reply, before it saw the draft was done.
      unwrap(await svc().from("research_messages").update({ status: "pending" }).in("id", [messageId, reply.id]).select("id"), "reopen turn");
      expect((await getSessionView(alice, main.sessionId))?.busy?.messageId).toBe(messageId);
      expect(await runFollowUp(messageId, jobCtx("research.followup", { userId: alice.userId }), new Date())).toEqual({ skipped: "answered" });

      const msgs = await messages(main.sessionId);
      expect(msgs.find((m) => m.id === reply.id)?.status).toBe("complete");
      expect(msgs.find((m) => m.id === messageId)?.status).toBe("complete");
      expect((await getSessionView(alice, main.sessionId))?.busy).toBeNull();
    },
    LONG,
  );

  it(
    "when the posts in hand cannot answer, a retried follow-up does not pay to ask again",
    async () => {
      const r0 = await used("research", alice.userId);
      vi.mocked(xai.routeMessage).mockImplementationOnce(async (ctx, input) => {
        const res = await real.routeMessage(ctx, input);
        return { ...res, data: { ...res.data, route: "answer", research_question: "Which smaller accounts post pricing page teardowns?", content: null } };
      });
      vi.mocked(xai.answerFollowUp).mockClear();
      vi.mocked(xai.answerFollowUp).mockImplementation(async (ctx, input) => {
        const res = await real.answerFollowUp(ctx, input);
        return { ...res, data: { ...res.data, needs_research: true } };
      });
      vi.mocked(dispatch.enqueueRunJob).mockRejectedValueOnce(new RetryableError("The step could not be queued", { code: "test_queue" }));
      const { messageId } = await postMessage(alice, main.sessionId, "Which smaller accounts did this well?");

      const ctx = { userId: alice.userId };
      await expect(runFollowUp(messageId, jobCtx("research.followup", ctx), new Date())).rejects.toBeInstanceOf(RetryableError);
      expect(await used("research", alice.userId)).toBe(r0);
      expect(await runFollowUp(messageId, jobCtx("research.followup", ctx), new Date())).toEqual({ route: "research" });
      expect(vi.mocked(xai.answerFollowUp)).toHaveBeenCalledTimes(1);

      const message = unwrapOne(await svc().from("research_messages").select("run_id").eq("id", messageId).single(), "load follow-up");
      expect(message.run_id).not.toBeNull();
      expect(await cancelRun(alice, message.run_id as string)).toBe(true);
      expect(await used("research", alice.userId)).toBe(r0);
      await drainMine(alice.userId);
      expect((await getSessionView(alice, main.sessionId))?.busy).toBeNull();
    },
    LONG,
  );

  it(
    "a draft that cannot be finished on its last attempt is closed as failed and given back",
    async () => {
      const d0 = await used("drafts", alice.userId);
      vi.mocked(xai.writeContent).mockImplementationOnce(async (ctx, input) => {
        const res = await real.writeContent(ctx, input);
        // Malformed writer output that only fails once the items are read.
        return { ...res, data: { ...res.data, items: undefined as unknown as typeof res.data.items } };
      });
      const { draftId } = await createDraft(alice, { kind: "post", request: "One post", count: 1, sessionId: main.sessionId });
      expect(await used("drafts", alice.userId)).toBe(d0 + 1);
      // Before the last attempt it is retried; on the last one the draft is closed.
      await expect(runContent(draftId, jobCtx("content.generate", { userId: alice.userId }), new Date())).rejects.toBeInstanceOf(TypeError);
      expect((await getDraft(alice, draftId))?.status).toBe("pending");
      vi.mocked(xai.writeContent).mockImplementationOnce(async (ctx, input) => {
        const res = await real.writeContent(ctx, input);
        return { ...res, data: { ...res.data, items: undefined as unknown as typeof res.data.items } };
      });
      expect(await runContent(draftId, jobCtx("content.generate", { userId: alice.userId }, true), new Date())).toMatchObject({ status: "failed", items: 0 });
      expect((await getDraft(alice, draftId))?.status).toBe("failed");
      expect(await used("drafts", alice.userId)).toBe(d0);
      await drainMine(alice.userId);
      expect((await getDraft(alice, draftId))?.status).toBe("failed");
    },
    LONG,
  );

  it(
    "cancelling after a search has started keeps the research allowance used",
    async () => {
      const erin = await makeActor("erin");
      const started = await startResearch(erin, { question: "Which onboarding emails get replies?", origin: "app" });
      expect(await used("research", erin.userId)).toBe(1);
      // Read as "planning", but a search ran before the cancel landed.
      unwrap(await svc().from("run_searches").insert({ run_id: started.runId, round: 1, angle: {}, status: "done" }).select("id"), "record a search");
      expect(await cancelRun(erin, started.runId)).toBe(true);
      expect((await mustLoad(started.runId)).status).toBe("cancelled");
      expect(await used("research", erin.userId)).toBe(1);
    },
    LONG,
  );

  it("pages through conversations newest first, without repeats, and refuses a broken page marker", async () => {
    const fay = await makeActor("fay");
    const base = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const row = unwrapOne(
        await svc()
          .from("research_sessions")
          .insert({ user_id: fay.userId, origin: "app", title: `Paging ${i}`, last_message_at: new Date(base - i * 61_234).toISOString() })
          .select("id")
          .single(),
        "insert conversation",
      );
      ids.push(row.id);
    }
    const first = await listSessions(fay, { limit: 2 });
    expect(first.items.map((s) => s.id)).toEqual(ids.slice(0, 2));
    expect(first.nextCursor).not.toBeNull();
    const second = await listSessions(fay, { limit: 2, cursor: first.nextCursor });
    expect(second.items.map((s) => s.id)).toEqual(ids.slice(2));
    expect(second.nextCursor).toBeNull();
    await expectCode(listSessions(fay, { cursor: "not-a-page" }), "invalid_input");
  });
});

/* ------------------------------------------------------------------------------------------------
 * 8. Isolation
 * ---------------------------------------------------------------------------------------------- */

describe("isolation between customers", () => {
  it("another customer sees nothing of this conversation and can change nothing in it", async () => {
    const snapshot = async () => ({
      session: unwrapOne(await svc().from("research_sessions").select("title, status, context, last_message_at, is_saved").eq("id", main.sessionId).single(), "load conversation"),
      run: unwrapOne(await svc().from("research_runs").select("status, viewed_at, report").eq("id", main.runId).single(), "load run"),
      messages: (await messages(main.sessionId)).length,
      draft: unwrapOne(await svc().from("content_drafts").select("id, status, session_id").eq("id", main.draftId).single(), "load draft"),
    });
    const before = await snapshot();

    expect(await getSessionView(bob, main.sessionId)).toBeNull();
    expect(await getRunView(bob, main.runId)).toBeNull();
    expect(await getDraft(bob, main.draftId)).toBeNull();
    expect((await listSessions(bob)).items).toEqual([]);
    expect((await listSessions(bob, { status: "archived" })).items).toEqual([]);
    expect((await listDrafts(bob)).items).toEqual([]);
    expect((await listDrafts(bob, { sessionId: main.sessionId })).items).toEqual([]);
    await expectCode(postMessage(bob, main.sessionId, "Hello there"), "not_found");
    await expectCode(startResearch(bob, { question: "What works here?", sessionId: main.sessionId, origin: "app" }), "not_found");
    await expectCode(startResearch(bob, { question: "What works here?", sessionId: main.sessionId, origin: "app", replyTo: main.messageId }), "not_found");
    await expectCode(cancelRun(bob, main.runId), "not_found");
    await expectCode(renameSession(bob, main.sessionId, "Mine now"), "not_found");
    await expectCode(archiveSession(bob, main.sessionId, true), "not_found");
    await expectCode(deleteSession(bob, main.sessionId), "not_found");
    await expectCode(markRunViewed(bob, main.runId), "not_found");
    expect(await deleteDraft(bob, main.draftId)).toBe(false);
    await expectCode(createDraft(bob, { kind: "post", request: "Posts", sessionId: main.sessionId }), "not_found");

    expect(await snapshot()).toEqual(before);
    const allowances = await getAllowances(bob);
    expect([allowances.research.used, allowances.followUps.used, allowances.drafts.used]).toEqual([0, 0, 0]);
    expect(unwrapRows(await svc().from("research_sessions").select("id").eq("user_id", bob.userId), "bob's conversations")).toEqual([]);
    expect(unwrapRows(await svc().from("jobs").select("id").eq("user_id", bob.userId), "bob's jobs")).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 10. Privacy
 * ---------------------------------------------------------------------------------------------- */

describe("privacy", () => {
  it(
    "the customer's words stay in their own conversation: never in shared tables or job payloads",
    async () => {
      // Sanity: the marker is where it belongs.
      const own = (await messages(main.sessionId)).filter((m) => m.content.includes(MARKER));
      expect(own.length).toBeGreaterThanOrEqual(3);

      const db = svc();
      const runIds = unwrapRows(await db.from("research_runs").select("id").in("user_id", userIds), "my runs").map((r) => r.id);
      const jobs = [
        ...unwrapRows(await db.from("jobs").select("kind, payload, dedupe_key, error, result").in("user_id", userIds), "my jobs"),
        ...unwrapRows(await db.from("jobs").select("kind, payload, dedupe_key, error, result").in("run_id", runIds), "run jobs"),
      ];
      expect(jobs.length).toBeGreaterThan(5);
      for (const job of jobs) expect(JSON.stringify(job)).not.toContain(MARKER);
      for (const job of jobs.filter((j) => j.kind === "research.followup")) expect(Object.keys(job.payload as Record<string, unknown>)).toEqual(["messageId"]);
      for (const job of jobs.filter((j) => j.kind === "content.generate")) expect(Object.keys(job.payload as Record<string, unknown>)).toEqual(["draftId"]);

      const like = `%${MARKER}%`;
      const star = `*${MARKER}*`;
      const head = { count: "exact", head: true } as const;
      const textHits = await Promise.all([
        db.from("jobs").select("id", head).or(`dedupe_key.ilike.${star},error.ilike.${star}`),
        db.from("topics").select("id", head).or(`name.ilike.${star},description.ilike.${star},slug.ilike.${star}`),
        db.from("post_topics").select("post_id", head).ilike("reason", like),
        db.from("findings").select("id", head).or(`title.ilike.${star},summary.ilike.${star},novelty_key.ilike.${star}`),
        db.from("system_events").select("id", head).or(`message.ilike.${star},code.ilike.${star}`),
        db.from("provider_calls").select("id", head).or(`error_message.ilike.${star},fingerprint.ilike.${star}`),
        db.from("search_ledger").select("fingerprint", head).ilike("fingerprint", like),
      ]);
      for (const hit of textHits) {
        expect(hit.error).toBeNull();
        expect(hit.count).toBe(0);
      }

      const since = startedAt.toISOString();
      const documents = [
        ...unwrapRows(await db.from("provider_calls").select("tool_calls, error_message, fingerprint").in("user_id", userIds), "my provider calls"),
        ...unwrapRows(await db.from("provider_calls").select("tool_calls, error_message, fingerprint").in("run_id", runIds), "run provider calls"),
        ...unwrapRows(await db.from("system_events").select("message, detail").gte("created_at", since).limit(5000), "recent events"),
        ...unwrapRows(await db.from("findings").select("title, summary, body").gte("updated_at", since).limit(2000), "recent findings"),
        ...unwrapRows(await db.from("topics").select("name, description, aliases, guidance").gte("updated_at", since).limit(2000), "recent topics"),
        ...unwrapRows(await db.from("search_ledger").select("params").gte("last_run_at", since).limit(2000), "recent searches"),
        ...unwrapRows(await db.from("post_analysis").select("*").in("post_id", Object.values(posts).map((p) => p.postId)), "post analyses"),
      ];
      for (const doc of documents) expect(JSON.stringify(doc)).not.toContain(MARKER);
    },
    LONG,
  );
});

/* ------------------------------------------------------------------------------------------------
 * 9. Deleting a conversation
 * ---------------------------------------------------------------------------------------------- */

describe("deleting a conversation", () => {
  it(
    "removes the conversation, its investigations and messages, stops live work, and leaves shared rows alone",
    async () => {
      // Live work: a follow-up waiting for its reply and an investigation waiting to plan.
      const { messageId: waiting } = await postMessage(alice, main.sessionId, "Which post had the clearest headline?");
      const live = await startResearch(alice, { question: "Which pricing page FAQs reduce refund requests?", sessionId: main.sessionId, origin: "app" });
      const token = `it-${sfx}-share`;
      unwrap(
        await svc().from("shares").insert({ token, user_id: alice.userId, kind: "research", session_id: main.sessionId, run_id: main.runId, title: "Shared research", snapshot: {} }).select("token"),
        "create share",
      );
      const runIds = await sessionRuns(main.sessionId);
      expect(runIds).toContain(live.runId);
      const draftsBefore = unwrapRows(await svc().from("content_drafts").select("id").eq("session_id", main.sessionId), "drafts of conversation").map((d) => d.id);
      expect(draftsBefore.length).toBeGreaterThan(0);

      await deleteSession(alice, main.sessionId);

      expect(unwrapRows(await svc().from("research_sessions").select("id").eq("id", main.sessionId), "conversation")).toEqual([]);
      expect(unwrapRows(await svc().from("research_runs").select("id").in("id", runIds), "runs")).toEqual([]);
      expect(unwrapRows(await svc().from("research_messages").select("id").eq("session_id", main.sessionId), "messages")).toEqual([]);
      expect(unwrapRows(await svc().from("shares").select("token").eq("token", token), "share")).toEqual([]);
      const stopped = unwrapRows(
        await svc().from("jobs").select("kind, status, dedupe_key").or(`run_id.eq.${live.runId},dedupe_key.eq.followup:${waiting},dedupe_key.eq.${researchEmailKey(main.runId)}`),
        "stopped jobs",
      );
      expect(stopped.map((j) => [j.kind, j.status]).sort()).toEqual([
        ["email.send", "cancelled"],
        ["research.followup", "cancelled"],
        ["research.plan", "cancelled"],
      ]);

      // Drafts stand on their own; the shared library is untouched.
      const drafts = unwrapRows(await svc().from("content_drafts").select("id, session_id").in("id", draftsBefore), "drafts");
      expect(drafts.map((d) => d.session_id)).toEqual(draftsBefore.map(() => null));
      expect(unwrapRows(await svc().from("posts").select("id").in("id", Object.values(posts).map((p) => p.postId)), "posts")).toHaveLength(Object.keys(posts).length);
      expect(unwrapRows(await svc().from("creators").select("id").in("id", creatorIds), "creators")).toHaveLength(creatorIds.length);
      expect(unwrapRows(await svc().from("topics").select("id").eq("id", topicId), "topic")).toHaveLength(1);
      expect(unwrapRows(await svc().from("findings").select("id").in("id", findingIds), "findings")).toHaveLength(findingIds.length);

      expect(await getSessionView(alice, main.sessionId)).toBeNull();
      await expectCode(deleteSession(alice, main.sessionId), "not_found");
    },
    LONG,
  );
});
