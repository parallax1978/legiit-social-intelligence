import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveTopic } from "@/lib/corpus/topics";
import { ProviderError } from "@/lib/errors";
import { handle as baselineHandle } from "@/lib/jobs/handlers/research-baseline";
import { handle as evaluateHandle } from "@/lib/jobs/handlers/research-evaluate";
import { handle as planHandle } from "@/lib/jobs/handlers/research-plan";
import type { JobContext, JobKind } from "@/lib/jobs/types";
import { enqueueRunJob, runJobKey } from "@/lib/research/dispatch";
import { recoverRuns } from "@/lib/research/engine/recover";
import { startMissionRun } from "@/lib/research/mission";
import {
  addRunCreators,
  beginRun,
  createRun,
  loadRun,
  loadRunCreators,
  loadRunPosts,
  loadSearches,
  patchRun,
  saveRunPosts,
  settleRunCreator,
  transition,
  type CreateRunInput,
  type Run,
} from "@/lib/research/runs";
import * as sufficiency from "@/lib/research/sufficiency";
import type * as SufficiencyModule from "@/lib/research/sufficiency";
import { DEFAULT_POLICY, type Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import * as xai from "@/lib/xai";
import type * as XaiModule from "@/lib/xai";
import { configureFake } from "@/lib/xai/fake";
import { deleteJobs, drainJobs, type DrainOptions, type DrainResult } from "../support/drain";

/**
 * Collection end to end with the demo provider: planning, searching, judging, measuring,
 * comparing creators with their usual results, refining and the hand-over to writing.
 *
 * The provider functions are wrapped so a test can script failures or odd answers for ITS OWN run
 * (matched by the run id of the request); every other request goes to the demo provider as usual.
 * Every row is created with a unique suffix and removed afterwards. Only this file's jobs are run.
 */

vi.mock("@/lib/xai", async (importOriginal) => {
  const actual = await importOriginal<typeof XaiModule>();
  return {
    ...actual,
    planResearch: vi.fn(actual.planResearch),
    planRefinement: vi.fn(actual.planRefinement),
    searchPosts: vi.fn(actual.searchPosts),
    fetchTimeline: vi.fn(actual.fetchTimeline),
    fetchPosts: vi.fn(actual.fetchPosts),
    fetchProfile: vi.fn(actual.fetchProfile),
    judgeRelevance: vi.fn(actual.judgeRelevance),
  };
});

// The decision itself is pure and unit-tested elsewhere; a test may force one to reach a path.
vi.mock("@/lib/research/sufficiency", async (importOriginal) => {
  const actual = await importOriginal<typeof SufficiencyModule>();
  return { ...actual, evaluateSufficiency: vi.fn(actual.evaluateSufficiency) };
});

const ENGINE: JobKind[] = ["research.plan", "research.search", "research.evaluate", "research.baseline"];
const BANNED = /\b(grok|xai|x\.ai|model|job|queue|baseline|outlier|qualified|provider)\b/i;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LONG = 180_000;
/** Prefix of the accounts this file creates itself. */
const sfx = Array.from({ length: 5 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");

const runIds: string[] = [];
const extraTopicIds: string[] = [];
const startedAt = new Date();
let real: typeof XaiModule;
let realSufficiency: typeof SufficiencyModule;
let livePolicy: Policy;
const tags: string[] = [];
let lowBits = Math.floor(Math.random() * 1_000_000);

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

function randomWord(length: number): string {
  return Array.from({ length }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

/**
 * A subject word of six letters, unique to this test: the demo accounts are named after it.
 * Each one is drawn afresh — subjects that differ in one letter would count as one topic.
 */
function newTag(): string {
  for (;;) {
    const tag = randomWord(6);
    if (!tags.some((t) => t[0] === tag[0] || t.slice(0, 3) === tag.slice(0, 3))) {
      tags.push(tag);
      return tag;
    }
  }
}

/** Topics this file created (named after its subject words). */
async function ownTopicIds(): Promise<string[]> {
  const ids: string[] = [];
  for (const tag of tags) {
    ids.push(...unwrapRows(await svc().from("topics").select("id").like("slug", `${tag}-%`), "find test topics").map((t) => t.id));
  }
  return ids;
}

function topicName(tag: string): string {
  return `${tag.charAt(0).toUpperCase()}${tag.slice(1)} Gardens`;
}

type Recorded = { op: "relevance" | "refresh"; runId: string | null; posts: number; ids: string[]; withHandle: boolean };
const recorded: Recorded[] = [];

/** Default behaviour: the demo provider, with relevance and re-read requests recorded. */
function install(): void {
  vi.mocked(sufficiency.evaluateSufficiency).mockImplementation(realSufficiency.evaluateSufficiency);
  vi.mocked(xai.planResearch).mockImplementation(real.planResearch);
  vi.mocked(xai.planRefinement).mockImplementation(real.planRefinement);
  vi.mocked(xai.searchPosts).mockImplementation(real.searchPosts);
  vi.mocked(xai.fetchTimeline).mockImplementation(real.fetchTimeline);
  vi.mocked(xai.fetchProfile).mockImplementation(real.fetchProfile);
  vi.mocked(xai.judgeRelevance).mockImplementation(async (ctx, input) => {
    const res = await real.judgeRelevance(ctx, input);
    recorded.push({ op: "relevance", runId: ctx.runId ?? null, posts: input.posts.length, ids: [], withHandle: false });
    return res;
  });
  vi.mocked(xai.fetchPosts).mockImplementation(async (ctx, input) => {
    const res = await real.fetchPosts(ctx, input);
    recorded.push({ op: "refresh", runId: ctx.runId ?? null, posts: input.posts.length, ids: input.posts.map((p) => p.id), withHandle: input.posts.some((p) => p.handle !== null) });
    return res;
  });
}

function recordedFor(runId: string, op: Recorded["op"]): Recorded[] {
  return recorded.filter((r) => r.runId === runId && r.op === op);
}

async function customerRun(question: string, depthName: CreateRunInput["depthName"] = "standard", opts: { enqueue?: boolean } = {}): Promise<string> {
  const id = await createRun({ sessionId: null, userId: null, origin: "user", question, depthName, policy: DEFAULT_POLICY });
  runIds.push(id);
  if (opts.enqueue !== false) {
    const run = await loadRun(id);
    await enqueueRunJob(run!, "research.plan", { runId: id }, { dedupeKey: runJobKey.plan(id) });
  }
  return id;
}

function drain(ids: string[], over: Partial<DrainOptions> = {}): Promise<DrainResult> {
  return drainJobs({ runIds: ids, kinds: ENGINE, maxJobs: 400, ...over });
}

function jobCtx(kind: JobKind, over: Partial<JobContext> = {}): JobContext {
  return {
    job: { id: randomUUID(), kind, attempts: 1, maxAttempts: 3, runId: null, userId: null, lens: null, background: false, paid: true },
    policy: livePolicy,
    signal: new AbortController().signal,
    remainingMs: () => 240_000,
    extendLease: async () => {},
    isLastAttempt: false,
    ...over,
  };
}

async function mustLoad(runId: string): Promise<Run> {
  const run = await loadRun(runId);
  if (!run) throw new Error(`run ${runId} is missing`);
  return run;
}

async function countCalls(runId: string, operation?: string): Promise<number> {
  let query = svc().from("provider_calls").select("id", { count: "exact", head: true }).eq("run_id", runId);
  if (operation) query = query.eq("operation", operation);
  const res = await query;
  if (res.error) throw new Error(res.error.message);
  return res.count ?? 0;
}

type JobRow = { id: string; kind: string; status: string; payload: Json; dedupe_key: string | null; error: string | null };

async function jobsOf(runId: string): Promise<JobRow[]> {
  return unwrapRows(await svc().from("jobs").select("id, kind, status, payload, dedupe_key, error").eq("run_id", runId), "list jobs of run");
}

function progressKeys(run: Run): string[] {
  return run.progress.map((step) => step.key);
}

function snowflake(postedMs: number): string {
  lowBits = (lowBits + 1) % 4_000_000;
  return ((BigInt(postedMs) - BigInt("1288834974657")) * BigInt(4_194_304) + BigInt(lowBits)).toString();
}

async function makeCreator(name: string, followers: number | null = 5000): Promise<{ id: string; handle: string }> {
  const handle = `demo_${sfx}_${name}`.slice(0, 15);
  return unwrapOne(await svc().from("creators").insert({ handle, followers }).select("id, handle").single(), "insert creator");
}

async function makePost(creator: { id: string; handle: string }, text: string): Promise<string> {
  const posted = Date.now() - 3 * DAY;
  const pid = snowflake(posted);
  const row = unwrapOne(
    await svc()
      .from("posts")
      .insert({
        platform_post_id: pid,
        creator_id: creator.id,
        url: `https://x.com/${creator.handle}/status/${pid}`,
        text,
        posted_at: new Date(posted).toISOString(),
        post_type: "original",
        media_type: "none",
        views: 12000,
        likes: 300,
        replies: 10,
        reposts: 5,
        quotes: 1,
        bookmarks: 2,
        metrics_observed_at: new Date(Date.now() - HOUR).toISOString(),
        observation_count: 1,
      })
      .select("id")
      .single(),
    "insert post",
  );
  return row.id;
}

async function makeReliableBaseline(creatorId: string): Promise<string> {
  const now = Date.now();
  const sample = Array.from({ length: 15 }, (_, i) => {
    const posted = now - (5 + i) * DAY;
    const views = 1000 + (i % 3) * 100;
    return { id: snowflake(posted), views, likes: Math.round(views * 0.02), engagement: Math.round(views * 0.02), posted_at: new Date(posted).toISOString(), post_type: "original" };
  });
  const row = unwrapOne(
    await svc()
      .from("creator_baselines")
      .insert({
        creator_id: creatorId,
        computed_at: new Date(now - HOUR).toISOString(),
        window_days: 60,
        sample_size: sample.length,
        reliability: "reliable",
        median_views: 1100,
        p25_views: 1000,
        p75_views: 1200,
        mad_log_views: 0.1,
        median_likes: 22,
        median_engagement: 22,
        median_engagement_rate: 0.02,
        posts_per_week: 3,
        sample: sample as unknown as NonNullable<Json>,
        sample_post_ids: sample.map((s) => s.id),
      })
      .select("id")
      .single(),
    "insert baseline",
  );
  return row.id;
}

/** Turn every post of a search answer into an obvious promotion: the judge sets them all aside. */
function offTopicAnswer(res: Awaited<ReturnType<typeof real.searchPosts>>, name: string): Awaited<ReturnType<typeof real.searchPosts>> {
  return {
    ...res,
    data: {
      ...res.data,
      candidates: res.data.candidates.map((candidate, i) => ({ ...candidate, text: `GIVEAWAY number ${i}: follow and repost to win. This has nothing to do with ${name}.` })),
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Setup
 * ---------------------------------------------------------------------------------------------- */

beforeAll(async () => {
  configureFake({ latency: false });
  real = await vi.importActual<typeof XaiModule>("@/lib/xai");
  realSufficiency = await vi.importActual<typeof SufficiencyModule>("@/lib/research/sufficiency");
  livePolicy = await getPolicy({ fresh: true });
  install();
});

afterEach(() => {
  install();
});

afterAll(async () => {
  const db = svc();
  await deleteJobs({ runIds });
  const allTopics = [...new Set([...(await ownTopicIds()), ...extraTopicIds])];
  if (runIds.length > 0) {
    unwrap(await db.from("provider_calls").delete().in("run_id", runIds), "delete provider calls");
    unwrap(await db.from("research_runs").delete().in("id", runIds), "delete runs");
  }
  if (allTopics.length > 0) {
    unwrap(await db.from("search_ledger").delete().in("topic_id", allTopics), "delete search ledger rows");
    unwrap(await db.from("topics").delete().in("id", allTopics), "delete topics");
  }
  unwrap(await db.from("creators").delete().ilike("handle", `demo_${sfx}%`), "delete creators");
  for (const tag of tags) unwrap(await db.from("creators").delete().ilike("handle", `demo_${tag}%`), "delete demo creators");
  configureFake();
}, LONG);

/* ------------------------------------------------------------------------------------------------
 * 1, 5. A customer run from start to the hand-over
 * ---------------------------------------------------------------------------------------------- */

const first = { tag: "", runId: "", topicId: "" };

describe("a customer run", () => {
  it("goes from queued to writing with judged, measured evidence, its cost and one writing step queued", async () => {
    first.tag = newTag();
    const question = `What is working for ${first.tag} gardens?`;
    let searched = 0;
    vi.mocked(xai.searchPosts).mockImplementation(async (ctx, input) => {
      const res = await real.searchPosts(ctx, input);
      if (ctx.runId !== first.runId) return res;
      searched += 1;
      return { ...res, costUsd: 0.0125 };
    });
    first.runId = await customerRun(question);
    const result = await drain([first.runId]);
    expect(result.failed).toBe(0);

    const run = await mustLoad(first.runId);
    expect(run.status).toBe("running");
    expect(run.phase).toBe("writing");
    expect(run.topicId).not.toBeNull();
    first.topicId = run.topicId ?? "";
    expect(run.brief?.topic.name).toBe(topicName(first.tag));

    // Evidence: attached, every post judged or set aside with a reason, classes snapshotted.
    const rows = await loadRunPosts(first.runId);
    expect(rows.length).toBeGreaterThan(10);
    for (const row of rows) {
      if (row.relevance === null) expect(["no_text", "not_judged", "unavailable"]).toContain(row.rejectReason);
    }
    const setAside = new Set(["no_text", "not_judged", "unavailable", "confirm_mismatch"]);
    const onTopic = rows.filter((r) => r.relevance !== null && r.relevance >= DEFAULT_POLICY.sources.minRelevance && !setAside.has(r.rejectReason ?? ""));
    expect(onTopic.length).toBeGreaterThan(0);
    for (const row of onTopic) {
      expect(row.classification).not.toBeNull();
      if (row.role === "rejected") expect(row.rejectReason).toBe("low_reach");
      else expect(["example", "discussion"]).toContain(row.role);
    }
    expect(onTopic.some((r) => r.role === "example")).toBe(true);
    expect(rows.some((r) => r.rejectReason?.startsWith("off_topic"))).toBe(true);

    // Stats and the customer's progress lines.
    expect(run.stats.searches).toBe(searched);
    expect(run.stats.searches).toBe(await countCalls(first.runId, "search"));
    expect(run.stats.posts_seen).toBeGreaterThan(0);
    expect(run.stats.relevant).toBe(onTopic.length);
    expect(run.stats.rounds).toBe(run.round);
    const keys = progressKeys(run);
    for (const key of ["library", "understand", "search:1", "read:1", "measure:1", "write"]) expect(keys).toContain(key);
    expect(keys.some((k) => k.startsWith("angle:1:"))).toBe(true);
    for (const step of run.progress) expect(`${step.label} ${step.detail ?? ""}`).not.toMatch(BANNED);

    // Cost of every paid request is on the run.
    expect(run.costUsd).toBeCloseTo(searched * 0.0125, 6);

    // Exactly one writing step, queued and not run.
    const jobs = await jobsOf(first.runId);
    const writing = jobs.filter((j) => j.kind === "research.synthesize");
    expect(writing).toHaveLength(1);
    expect(writing[0].status).toBe("queued");
    expect(jobs.filter((j) => j.kind === "sweep.finish")).toHaveLength(0);
    expect(run.strategy.lastDecision?.action).toBe("synthesize");

    // Topic links of a customer run carry no judge wording.
    const links = unwrapRows(await svc().from("post_topics").select("post_id, relevance, reason").eq("topic_id", first.topicId), "topic links");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.reason).toBeNull();
      expect(Number(link.relevance)).toBeGreaterThanOrEqual(DEFAULT_POLICY.sources.minRelevance);
    }
  }, LONG);

  it("compared promising creators with their usual results and re-assessed", async () => {
    const run = await mustLoad(first.runId);
    const creators = await loadRunCreators(first.runId);
    expect(creators.length).toBeGreaterThan(0);
    expect(creators.length).toBeLessThanOrEqual(DEFAULT_POLICY.research.standard.baselineChecks);
    for (const c of creators) expect(["done", "reused", "failed", "skipped"]).toContain(c.baselineStatus);
    const done = creators.filter((c) => c.baselineStatus === "done");
    expect(done.length).toBeGreaterThan(0);
    const stored = unwrapRows(await svc().from("creator_baselines").select("id, creator_id").in("creator_id", done.map((c) => c.creatorId)), "stored baselines");
    expect(new Set(stored.map((b) => b.creator_id)).size).toBe(done.length);
    expect(await countCalls(first.runId, "baseline")).toBeGreaterThanOrEqual(done.length);
    expect(run.stats.baselines).toBe(creators.filter((c) => c.baselineStatus === "done" || c.baselineStatus === "reused").length);
    const verify = run.progress.find((s) => s.key === "verify:1");
    expect(verify?.status).toBe("done");
    expect(run.stats.proven).toBeGreaterThan(0);
    expect(run.strategy.baselinesUsed).toBe(creators.length);
  });

  it("confirmed the featured examples on a second read", async () => {
    const rows = await loadRunPosts(first.runId);
    const confirmed = rows.filter((r) => r.rejectReason === "confirmed");
    expect(confirmed.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.rejectReason === "confirm_mismatch")).toHaveLength(0);
    for (const row of confirmed) expect(row.role).not.toBe("rejected");
    // Second reads are by id alone.
    expect(recordedFor(first.runId, "refresh").some((r) => !r.withHandle)).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 2. Many workers at once
 * ---------------------------------------------------------------------------------------------- */

describe("a customer run with four workers at once", () => {
  it("never searches or judges twice and keeps its totals right", async () => {
    const tag = newTag();
    const runId = await customerRun(`What is working for ${tag} gardens?`);
    const result = await drain([runId], { concurrency: 4 });
    expect(result.failed).toBe(0);

    const run = await mustLoad(runId);
    expect(run.phase).toBe("writing");
    const searches = await loadSearches(runId);
    for (const round of new Set(searches.map((s) => s.round))) {
      const prints = searches.filter((s) => s.round === round).map((s) => s.fingerprint);
      expect(new Set(prints).size).toBe(prints.length);
    }
    const paid = searches.filter((s) => s.providerCallId !== null && s.status !== "reused");
    expect(await countCalls(runId, "search")).toBe(paid.length);
    expect(run.stats.searches).toBe(paid.length);
    expect(run.stats.posts_seen).toBe(paid.reduce((sum, s) => sum + (s.candidates ?? 0), 0));

    // Every post was sent to the relevance judge exactly once.
    const rows = await loadRunPosts(runId);
    const judged = rows.filter((r) => r.relevance !== null).length;
    const sent = recordedFor(runId, "relevance").reduce((sum, r) => sum + r.posts, 0);
    expect(sent).toBe(judged);

    const jobs = await jobsOf(runId);
    expect(jobs.filter((j) => j.kind === "research.synthesize")).toHaveLength(1);
    const searchKeys = jobs.filter((j) => j.kind === "research.search").map((j) => j.dedupe_key);
    expect(new Set(searchKeys).size).toBe(searchKeys.length);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 3. Idempotency
 * ---------------------------------------------------------------------------------------------- */

describe("steps that run twice", () => {
  it("plans once when research.plan runs twice, and evaluates once when research.evaluate runs twice", async () => {
    const tag = newTag();
    const runId = await customerRun(`What is working for ${tag} gardens?`, "standard", { enqueue: false });
    const payload = { runId };
    const firstPlan = await planHandle(payload, jobCtx("research.plan"));
    expect(firstPlan).toMatchObject({ planned: true });
    const searchesAfterFirst = await loadSearches(runId);
    const secondPlan = await planHandle(payload, jobCtx("research.plan"));
    expect(secondPlan).toMatchObject({ resumed: true });
    expect(await loadSearches(runId)).toHaveLength(searchesAfterFirst.length);
    expect(await countCalls(runId, "plan")).toBe(1);
    const queued = (await jobsOf(runId)).filter((j) => j.kind === "research.search" && j.status === "queued");
    expect(queued).toHaveLength(searchesAfterFirst.filter((s) => s.status === "queued").length);
    const libraryRows = (await loadRunPosts(runId)).filter((r) => r.source === "library").length;

    // Searches only; the evaluation then runs twice by hand.
    await drain([runId], { kinds: ["research.search"] });
    let run = await mustLoad(runId);
    expect(run.phase).toBe("searching");
    const evaluation = { runId, round: 1 };
    const firstEval = await evaluateHandle(evaluation, jobCtx("research.evaluate"));
    expect(firstEval).toHaveProperty("action");
    const callsAfterFirst = await countCalls(runId);
    const rowsAfterFirst = await loadRunPosts(runId);
    const secondEval = await evaluateHandle(evaluation, jobCtx("research.evaluate"));
    expect(secondEval).toHaveProperty("skipped");
    expect(await countCalls(runId)).toBe(callsAfterFirst);
    expect(await loadRunPosts(runId)).toHaveLength(rowsAfterFirst.length);

    // The queued evaluation and everything after it: no duplicate rows, the run reaches writing.
    await drain([runId]);
    run = await mustLoad(runId);
    expect(run.phase).toBe("writing");
    expect(await countCalls(runId, "plan")).toBe(1);
    const rows = await loadRunPosts(runId);
    expect(new Set(rows.map((r) => r.postId)).size).toBe(rows.length);
    expect(rows.filter((r) => r.source === "library").length).toBe(libraryRows);
    const sent = recordedFor(runId, "relevance").reduce((sum, r) => sum + r.posts, 0);
    expect(sent).toBe(rows.filter((r) => r.relevance !== null).length);
  }, LONG);

  it("continues an interrupted evaluation without judging any post twice", async () => {
    const tag = newTag();
    const runId = await customerRun(`What is working for ${tag} gardens?`);
    let calls = 0;
    vi.mocked(xai.judgeRelevance).mockImplementation(async (ctx, input) => {
      if (ctx.runId === runId) {
        calls += 1;
        if (calls === 2) throw new ProviderError("server", "The service is busy");
      }
      const res = await real.judgeRelevance(ctx, input);
      recorded.push({ op: "relevance", runId: ctx.runId ?? null, posts: input.posts.length, ids: [], withHandle: false });
      return res;
    });
    await drain([runId], { kinds: ["research.plan", "research.search"] });
    const interrupted = await drainJobs({ runIds: [runId], kinds: ["research.evaluate"], maxJobs: 1 });
    expect(interrupted.retried).toBe(1);
    const partly = (await loadRunPosts(runId)).filter((r) => r.relevance !== null).length;
    expect(partly).toBe(20);

    const rest = await drain([runId]);
    expect(rest.failed).toBe(0);
    const run = await mustLoad(runId);
    expect(run.phase).toBe("writing");
    const rows = await loadRunPosts(runId);
    const sent = recordedFor(runId, "relevance").reduce((sum, r) => sum + r.posts, 0);
    expect(sent).toBe(rows.filter((r) => r.relevance !== null).length);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 4. Refinement
 * ---------------------------------------------------------------------------------------------- */

describe("a run whose searches find nothing on topic", () => {
  it("searches again from new angles with a diagnosis, then stops with a reason", async () => {
    const tag = newTag();
    const name = topicName(tag);
    let runId = "";
    vi.mocked(xai.searchPosts).mockImplementation(async (ctx, input) => {
      const res = await real.searchPosts(ctx, input);
      return ctx.runId === runId ? offTopicAnswer(res, name) : res;
    });
    runId = await customerRun(`What is working for ${tag} gardens?`);
    const result = await drain([runId]);
    expect(result.failed).toBe(0);

    const run = await mustLoad(runId);
    expect(run.phase).toBe("writing");
    expect(run.round).toBe(2);
    expect(run.stats.relevant).toBe(0);
    expect(run.strategy.stopReason).toBeTruthy();
    expect(run.strategy.diagnoses.some((d) => d.round === 2 && d.text.length > 0)).toBe(true);
    expect(progressKeys(run)).toContain("refine:2");
    expect(await countCalls(runId, "refine")).toBeGreaterThanOrEqual(1);

    const searches = await loadSearches(runId);
    const one = searches.filter((s) => s.round === 1);
    const two = searches.filter((s) => s.round === 2);
    expect(one.length).toBeGreaterThan(0);
    expect(two.length).toBeGreaterThan(0);
    const keysOne = new Set(one.map((s) => s.angle.key));
    const printsOne = new Set(one.map((s) => s.fingerprint));
    for (const s of two) {
      expect(keysOne.has(s.angle.key)).toBe(false);
      expect(printsOne.has(s.fingerprint)).toBe(false);
    }
    const rows = await loadRunPosts(runId);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.role).toBe("rejected");
    expect((await jobsOf(runId)).filter((j) => j.kind === "research.synthesize")).toHaveLength(1);
  }, LONG);

  it("asks the strategist once when the hand-over after its stop is interrupted and resumed", async () => {
    const tag = newTag();
    let runId = "";
    let strategist = 0;
    let confirmCalls = 0;
    // After the creators were compared, the evidence counts as short of its targets: look again.
    vi.mocked(sufficiency.evaluateSufficiency).mockImplementation((input) => {
      const decision = realSufficiency.evaluateSufficiency(input);
      if (input.round !== 1 || input.baselinesUsed === 0) return decision;
      return { ...decision, action: "refine", sufficient: false, verifyCount: 0, reasons: ["targets_not_met"] };
    });
    vi.mocked(xai.planRefinement).mockImplementation(async (ctx, input) => {
      const res = await real.planRefinement(ctx, input);
      if (ctx.runId !== runId) return res;
      strategist += 1;
      return { ...res, data: { ...res.data, angles: [], stop: true, stop_reason: "The subject is quiet at the moment." } };
    });
    vi.mocked(xai.fetchPosts).mockImplementation(async (ctx, input) => {
      if (ctx.runId === runId && input.posts.every((p) => p.handle === null)) {
        confirmCalls += 1;
        // The first confirming read is cut off: the evaluation is retried.
        if (confirmCalls === 1) throw new ProviderError("server", "The service is busy");
      }
      return real.fetchPosts(ctx, input);
    });
    runId = await customerRun(`What is working for ${tag} gardens?`);
    const result = await drain([runId]);
    expect(result.failed).toBe(0);
    expect(result.retried).toBeGreaterThanOrEqual(1);
    expect(confirmCalls).toBeGreaterThanOrEqual(2);

    const run = await mustLoad(runId);
    expect(run.phase).toBe("writing");
    expect(strategist).toBe(1);
    expect(await countCalls(runId, "refine")).toBe(1);
    expect(run.strategy.stopReason).toBe("The subject is quiet at the moment.");
    expect(run.strategy.lastDecision?.action).toBe("synthesize");
    expect((await jobsOf(runId)).filter((j) => j.kind === "research.synthesize")).toHaveLength(1);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 5. Reusing a fresh comparison
 * ---------------------------------------------------------------------------------------------- */

describe("comparing a creator who was checked recently", () => {
  it("reuses a fresh, reliable history without asking X again", async () => {
    const creator = await makeCreator("bas");
    const baselineId = await makeReliableBaseline(creator.id);
    const runId = await customerRun(`What is working for ${newTag()} gardens?`, "quick", { enqueue: false });
    expect(await beginRun(runId)).toBe(true);
    expect(await transition(runId, { phases: ["planning"] }, { phase: "verifying", round: 1 })).toBe(true);
    expect(await addRunCreators(runId, [creator.id])).toEqual([creator.id]);

    const out = await baselineHandle({ runId, creatorId: creator.id }, jobCtx("research.baseline"));
    expect(out).toEqual({ reused: true, baselineId });
    expect(await countCalls(runId)).toBe(0);
    const row = (await loadRunCreators(runId))[0];
    expect(row.baselineStatus).toBe("reused");
    // Every creator is checked: the re-assessment is queued.
    const evaluations = (await jobsOf(runId)).filter((j) => j.kind === "research.evaluate");
    expect(evaluations).toHaveLength(1);
    expect(evaluations[0].payload).toMatchObject({ runId, round: 1, reassess: true });

    // Running it again changes nothing.
    expect(await baselineHandle({ runId, creatorId: creator.id }, jobCtx("research.baseline"))).toEqual({ skipped: "settled" });
    expect(await countCalls(runId)).toBe(0);
  });
});

describe("a featured post whose creator's stored history was reused", () => {
  it("gets its creator's follower count looked up", async () => {
    const creator = await makeCreator("fol", null);
    await makeReliableBaseline(creator.id);
    const postId = await makePost(creator, `Our ${sfx} raised beds: what changed after a month of mulching.`);
    const runId = await customerRun(`What is working for ${newTag()} gardens?`, "quick", { enqueue: false });
    expect(await beginRun(runId)).toBe(true);
    await patchRun(runId, {
      brief: {
        objective: "Find what is working for raised bed gardening.",
        mode: "discover_content",
        topic: { name: "Raised beds", description: "Posts about raised bed gardening." },
        relevance: { scope: "Raised bed gardening itself.", include: [], exclude: [] },
        audience: null,
        window_days: 30,
        language: "en",
        wants: ["examples"],
        handles: [],
        post_urls: [],
        assumptions: [],
      },
    });
    expect(await transition(runId, { phases: ["planning"], round: 0 }, { phase: "verifying", round: 1 })).toBe(true);
    unwrap(await svc().from("run_posts").insert({ run_id: runId, post_id: postId, source: "live", round: 1 }), "attach post");
    const [row] = await loadRunPosts(runId);
    await saveRunPosts([{ ...row, relevance: 0.9 }]);
    expect(await addRunCreators(runId, [creator.id])).toEqual([creator.id]);
    await settleRunCreator(runId, creator.id, { status: "reused" });

    await evaluateHandle({ runId, round: 1, reassess: true }, jobCtx("research.evaluate"));
    const [after] = await loadRunPosts(runId);
    expect(after.classification).not.toBeNull();
    expect(["verified_outlier", "high_performer", "emerging"]).toContain(after.classification);
    expect(await countCalls(runId, "profile")).toBe(1);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 6. Missing numbers, and a featured post that disagrees on a second read
 * ---------------------------------------------------------------------------------------------- */

describe("posts without a view count", () => {
  it("are read again once, never twice across a retry, within the budget; a disagreeing featured post is set aside", async () => {
    const tag = newTag();
    let runId = "";
    let measureCalls = 0;
    let confirmCalls = 0;
    const measuredIds: string[][] = [];
    const cutOff: string[] = [];
    vi.mocked(xai.searchPosts).mockImplementation(async (ctx, input) => {
      const res = await real.searchPosts(ctx, input);
      if (ctx.runId !== runId) return res;
      return { ...res, data: { ...res.data, candidates: res.data.candidates.map((c, i) => (i % 2 === 0 ? { ...c, views: null } : c)) } };
    });
    vi.mocked(xai.fetchPosts).mockImplementation(async (ctx, input) => {
      if (ctx.runId !== runId) return real.fetchPosts(ctx, input);
      const forNumbers = input.posts.some((p) => p.handle !== null);
      if (forNumbers) {
        measureCalls += 1;
        // The second read is cut off: the evaluation stops and is retried.
        if (measureCalls === 2) {
          cutOff.push(...input.posts.map((p) => p.id));
          throw new ProviderError("aborted", "The request was cut off");
        }
        const res = await real.fetchPosts(ctx, input);
        measuredIds.push(input.posts.map((p) => p.id));
        // X still shows no view count for these posts.
        return { ...res, data: { ...res.data, candidates: res.data.candidates.map((c) => ({ ...c, views: null })) } };
      }
      confirmCalls += 1;
      const res = await real.fetchPosts(ctx, input);
      if (confirmCalls !== 1 || res.data.candidates.length === 0) return res;
      // The first featured post comes back as something else entirely.
      const [odd, ...others] = res.data.candidates;
      const likes = typeof odd.likes === "number" ? odd.likes : 0;
      const views = typeof odd.views === "number" ? odd.views : 0;
      return { ...res, data: { ...res.data, candidates: [{ ...odd, text: "A recipe for lemon cake with a long list of ingredients.", likes: likes * 6 + 500, views: views * 6 + 50_000 }, ...others] } };
    });
    runId = await customerRun(`What is working for ${tag} gardens?`);
    const result = await drain([runId]);
    expect(result.failed).toBe(0);
    expect(result.retried).toBeGreaterThanOrEqual(1);

    const run = await mustLoad(runId);
    expect(run.phase).toBe("writing");
    expect(measureCalls).toBeGreaterThanOrEqual(3);
    const all = measuredIds.flat();
    expect(new Set(all).size).toBe(all.length);
    // The batch that was cut off may have been paid for: it counts as attempted and is not sent again.
    expect(cutOff.length).toBeGreaterThan(0);
    for (const id of cutOff) expect(all).not.toContain(id);
    expect(run.strategy.measured.length).toBe(all.length + cutOff.length);
    expect(all.length + cutOff.length).toBeLessThanOrEqual(DEFAULT_POLICY.research.standard.metricChecks);
    for (const batch of measuredIds) expect(batch.length).toBeLessThanOrEqual(4);
    expect(run.progress.find((s) => s.key === "measure:1")?.detail ?? "").toMatch(/read \d+ posts? again for their numbers/);

    const rows = await loadRunPosts(runId);
    const mismatched = rows.filter((r) => r.rejectReason === "confirm_mismatch");
    expect(mismatched).toHaveLength(1);
    expect(mismatched[0].role).toBe("rejected");
    expect(run.stats.rejected_integrity).toBeGreaterThanOrEqual(1);
    const events = unwrapRows(
      await svc().from("system_events").select("code, detail").eq("code", "confirm_mismatch").gte("created_at", startedAt.toISOString()).limit(200),
      "mismatch events",
    );
    expect(events.some((e) => JSON.stringify(e.detail).includes(runId))).toBe(true);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 7. Failures
 * ---------------------------------------------------------------------------------------------- */

describe("failures", () => {
  it("a search angle that keeps failing does not fail the run", async () => {
    let runId = "";
    let failures = 0;
    vi.mocked(xai.searchPosts).mockImplementation(async (ctx, input) => {
      if (ctx.runId === runId && input.angle.intent === "top_content") {
        failures += 1;
        throw new ProviderError("server", "The service is busy");
      }
      return real.searchPosts(ctx, input);
    });
    runId = await customerRun(`What is working for ${newTag()} gardens?`, "quick");
    const result = await drain([runId]);
    expect(result.failed).toBe(0);
    expect(failures).toBe(3);

    const run = await mustLoad(runId);
    expect(run.status).toBe("running");
    expect(run.phase).toBe("writing");
    const searches = await loadSearches(runId, 1);
    const broken = searches.find((s) => s.angle.intent === "top_content");
    expect(broken?.status).toBe("failed");
    expect(broken?.error).toBe("provider_server");
    expect(searches.some((s) => s.status === "done")).toBe(true);
    const line = run.progress.find((s) => s.key === `angle:1:${broken?.angle.key}`);
    expect(line?.status).toBe("failed");
  }, LONG);

  it("a re-read for missing numbers that the service refuses does not stall the run", async () => {
    let runId = "";
    const refused: string[][] = [];
    vi.mocked(xai.searchPosts).mockImplementation(async (ctx, input) => {
      const res = await real.searchPosts(ctx, input);
      if (ctx.runId !== runId) return res;
      return { ...res, data: { ...res.data, candidates: res.data.candidates.map((c) => ({ ...c, views: null })) } };
    });
    vi.mocked(xai.fetchPosts).mockImplementation(async (ctx, input) => {
      if (ctx.runId === runId && input.posts.some((p) => p.handle !== null)) {
        refused.push(input.posts.map((p) => p.id));
        throw new ProviderError("invalid_request", "The request was rejected");
      }
      return real.fetchPosts(ctx, input);
    });
    runId = await customerRun(`What is working for ${newTag()} gardens?`, "quick");
    const result = await drain([runId]);

    // The refusal is recorded for the operator (the job fails) once the run has moved on.
    expect(refused.length).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBe(refused.length);
    for (const e of result.errors) expect(e.kind).toBe("research.evaluate");
    const run = await mustLoad(runId);
    expect(run.status).toBe("running");
    expect(run.phase).toBe("writing");
    // A refused batch counts as attempted: it is never sent again, and no further batch follows it.
    const all = refused.flat();
    expect(new Set(all).size).toBe(all.length);
    expect(refused.every((batch) => batch.length <= 4)).toBe(true);
    expect(run.strategy.measured.length).toBe(all.length);
  }, LONG);

  it("a planning request the service refuses fails the run with a plain message", async () => {
    let runId = "";
    vi.mocked(xai.planResearch).mockImplementation(async (ctx, input) => {
      if (ctx.runId === runId) throw new ProviderError("invalid_request", "The request was rejected");
      return real.planResearch(ctx, input);
    });
    runId = await customerRun(`What is working for ${newTag()} gardens?`, "quick");
    const result = await drain([runId]);
    expect(result.failed).toBe(1);
    expect(result.retried).toBe(0);

    const run = await mustLoad(runId);
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("plan_failed");
    expect(run.error?.message).toBe("We couldn't work out how to research this question. Please try again in a few minutes.");
    expect(run.error?.message ?? "").not.toMatch(BANNED);
    expect(await loadSearches(runId)).toHaveLength(0);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 8. Background research of a topic
 * ---------------------------------------------------------------------------------------------- */

describe("a sweep of a topic", () => {
  it("hands over to sweep.finish and remembers every judgement with its reason; customer research on the topic shares none", async () => {
    const tag = newTag();
    const name = topicName(tag);
    const topic = await resolveTopic(
      {
        name,
        description: `Posts about ${name}: advice, examples and results.`,
        scope: `The post is about ${name} itself.`,
        include: [`${name} tips`],
        exclude: [`giveaways that only mention ${name}`],
        origin: "admin",
      },
      { activate: true },
    );
    extraTopicIds.push(topic.id);
    const started = await startMissionRun({ topicId: topic.id, lenses: ["standouts", "creators"], reason: "manual" });
    expect(started.started).toBe(true);
    runIds.push(started.runId);
    const result = await drain([started.runId]);
    expect(result.failed).toBe(0);

    const sweep = await mustLoad(started.runId);
    expect(sweep.phase).toBe("writing");
    const jobs = await jobsOf(started.runId);
    expect(jobs.filter((j) => j.kind === "sweep.finish")).toHaveLength(1);
    expect(jobs.filter((j) => j.kind === "research.synthesize")).toHaveLength(0);
    const lensed = (await loadSearches(started.runId, 1)).map((s) => s.angle.lens);
    expect(lensed.length).toBeGreaterThan(0);
    expect(lensed.every((lens) => lens === "standouts" || lens === "creators")).toBe(true);

    const sweepRows = (await loadRunPosts(started.runId)).filter((r) => r.relevance !== null);
    expect(sweepRows.length).toBeGreaterThan(0);
    const links = unwrapRows(await svc().from("post_topics").select("post_id, relevance, reason").eq("topic_id", topic.id), "topic links");
    const linkOf = new Map(links.map((l) => [l.post_id, l]));
    for (const row of sweepRows) {
      const link = linkOf.get(row.postId);
      expect(link).toBeDefined();
      expect(link?.reason).toBeTruthy();
    }
    expect(links.some((l) => Number(l.relevance) < DEFAULT_POLICY.sources.minRelevance && l.reason)).toBe(true);

    // A customer asks about the same subject.
    const customer = await customerRun(`What is working for ${tag} gardens?`);
    expect((await drain([customer])).failed).toBe(0);
    const asked = await mustLoad(customer);
    expect(asked.topicId).toBe(topic.id);
    const swept = new Set(sweepRows.map((r) => r.postId));
    const own = (await loadRunPosts(customer)).filter((r) => r.relevance !== null && !swept.has(r.postId));
    expect(own.length).toBeGreaterThan(0);
    const after = new Map(unwrapRows(await svc().from("post_topics").select("post_id, relevance, reason").eq("topic_id", topic.id), "topic links").map((l) => [l.post_id, l]));
    for (const row of own) {
      const link = after.get(row.postId);
      if ((row.relevance ?? 0) >= DEFAULT_POLICY.sources.minRelevance) {
        expect(link).toBeDefined();
        expect(link?.reason).toBeNull();
      } else {
        expect(link).toBeUndefined();
      }
    }
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 9. The library
 * ---------------------------------------------------------------------------------------------- */

describe("a second run on the same subject", () => {
  it("starts from the library and reuses an identical recent search", async () => {
    expect(first.topicId).not.toBe("");
    const runId = await customerRun(`Who should I follow for ${first.tag} gardens?`);
    const result = await drain([runId]);
    expect(result.failed).toBe(0);

    const run = await mustLoad(runId);
    expect(run.topicId).toBe(first.topicId);
    expect(run.phase).toBe("writing");
    const rows = await loadRunPosts(runId);
    const library = rows.filter((r) => r.source === "library");
    expect(library.length).toBeGreaterThan(0);
    for (const row of library) expect(row.round).toBe(0);
    const firstPosts = new Set((await loadRunPosts(first.runId)).map((r) => r.postId));
    for (const row of library) expect(firstPosts.has(row.postId)).toBe(true);
    expect(run.progress.find((s) => s.key === "library")?.detail ?? "").toMatch(/from earlier research/);

    const searches = await loadSearches(runId, 1);
    const reused = searches.filter((s) => s.status === "reused");
    expect(reused.length).toBeGreaterThan(0);
    const earlier = new Set((await loadSearches(first.runId, 1)).map((s) => s.fingerprint));
    for (const s of reused) {
      expect(earlier.has(s.fingerprint)).toBe(true);
      expect(s.providerCallId).toBeNull();
      expect(rows.some((r) => r.searchId === s.id)).toBe(true);
    }
    const paid = (await loadSearches(runId)).filter((s) => s.status !== "reused" && s.providerCallId !== null).length;
    expect(await countCalls(runId, "search")).toBe(paid);
    expect(run.stats.searches_reused).toBe((await loadSearches(runId)).filter((s) => s.status === "reused").length);
    expect(run.stats.from_library).toBe(library.length);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 10. Recovery
 * ---------------------------------------------------------------------------------------------- */

describe("recoverRuns", () => {
  async function age(runId: string, fields: { started?: number; heartbeat?: number; created?: number }): Promise<void> {
    const now = Date.now();
    const update: { started_at?: string; heartbeat_at?: string; created_at?: string } = {};
    if (fields.started !== undefined) update.started_at = new Date(now - fields.started).toISOString();
    if (fields.heartbeat !== undefined) update.heartbeat_at = new Date(now - fields.heartbeat).toISOString();
    if (fields.created !== undefined) update.created_at = new Date(now - fields.created).toISOString();
    unwrap(await svc().from("research_runs").update(update).eq("id", runId).select("id"), "age run");
  }

  it("queues the step of a stalled run that has no job", async () => {
    const searching = await customerRun(`What is working for ${newTag()} gardens?`, "quick", { enqueue: false });
    expect(await planHandle({ runId: searching }, jobCtx("research.plan"))).toMatchObject({ planned: true });
    const open = (await loadSearches(searching, 1)).filter((s) => s.status === "queued").length;
    expect(open).toBeGreaterThan(0);
    await deleteJobs({ runIds: [searching] });
    await age(searching, { heartbeat: 10 * 60_000 });

    const waiting = await customerRun(`What is working for ${newTag()} gardens?`, "quick", { enqueue: false });
    await age(waiting, { created: 10 * 60_000 });

    const fresh = await customerRun(`What is working for ${newTag()} gardens?`, "quick", { enqueue: false });

    const out = await recoverRuns(new Date(), { runIds: [searching, waiting, fresh] });
    expect(out).toEqual({ requeued: 2, closed: 0 });
    const searchJobs = (await jobsOf(searching)).filter((j) => j.kind === "research.search" && j.status === "queued");
    expect(searchJobs).toHaveLength(open);
    expect((await jobsOf(waiting)).filter((j) => j.kind === "research.plan" && j.status === "queued")).toHaveLength(1);
    expect(await jobsOf(fresh)).toHaveLength(0);

    // A run with a live job is left alone.
    expect(await recoverRuns(new Date(), { runIds: [searching, waiting] })).toEqual({ requeued: 0, closed: 0 });

    // The recovered run finishes normally.
    expect((await drain([searching])).failed).toBe(0);
    expect((await mustLoad(searching)).phase).toBe("writing");
  }, LONG);

  it("hands an over-age run with evidence to writing and fails one without", async () => {
    const creator = await makeCreator("rec");
    const postId = await makePost(creator, `Our ${sfx} raised beds: what changed after a month.`);

    const withEvidence = await customerRun(`What is working for ${newTag()} gardens?`, "quick", { enqueue: false });
    expect(await beginRun(withEvidence)).toBe(true);
    expect(await transition(withEvidence, { phases: ["planning"], round: 0 }, { phase: "searching", round: 1 })).toBe(true);
    unwrap(await svc().from("run_posts").insert({ run_id: withEvidence, post_id: postId, source: "live", round: 1 }), "attach post");
    const [row] = await loadRunPosts(withEvidence);
    await saveRunPosts([{ ...row, relevance: 0.9, role: "example", classification: "high_performer" }]);
    await age(withEvidence, { started: 50 * 60_000, heartbeat: 10 * 60_000 });

    const empty = await customerRun(`What is working for ${newTag()} gardens?`, "quick", { enqueue: false });
    expect(await beginRun(empty)).toBe(true);
    await age(empty, { started: 50 * 60_000, heartbeat: 10 * 60_000 });

    const out = await recoverRuns(new Date(), { runIds: [withEvidence, empty] });
    expect(out).toEqual({ requeued: 0, closed: 2 });

    const handed = await mustLoad(withEvidence);
    expect(handed.status).toBe("running");
    expect(handed.phase).toBe("writing");
    expect(handed.strategy.stopReason).toBe("time_limit");
    expect((await jobsOf(withEvidence)).filter((j) => j.kind === "research.synthesize" && j.status === "queued")).toHaveLength(1);

    const failed = await mustLoad(empty);
    expect(failed.status).toBe("failed");
    expect(failed.error).toEqual({ code: "time_limit", message: "This research took too long and was stopped. Please try again." });
    expect(failed.error?.message ?? "").not.toMatch(BANNED);
  }, LONG);
});

/* ------------------------------------------------------------------------------------------------
 * 11. Privacy
 * ---------------------------------------------------------------------------------------------- */

describe("privacy", () => {
  it("keeps the customer's own words out of every shared table", async () => {
    const marker = `qz${sfx}secretword`;
    const tag = newTag();
    const runId = await customerRun(`What is working for ${tag} gardens composting? Our company ${marker} sells compost bins.`, "quick");
    expect((await drain([runId])).failed).toBe(0);
    const run = await mustLoad(runId);
    expect(run.phase).toBe("writing");
    // The private run keeps the question.
    expect(run.question).toContain(marker);
    expect(run.topicId).not.toBeNull();

    const since = startedAt.toISOString();
    const db = svc();
    const shared: Record<string, unknown> = {
      topics: unwrapRows(await db.from("topics").select("*").in("id", await ownTopicIds()), "topics"),
      topicByName: unwrapRows(await db.from("topics").select("id").ilike("name", `%${marker}%`), "topics by name"),
      topicByDescription: unwrapRows(await db.from("topics").select("id").ilike("description", `%${marker}%`), "topics by description"),
      postTopics: unwrapRows(await db.from("post_topics").select("*").eq("topic_id", run.topicId ?? ""), "post topics"),
      ledger: unwrapRows(await db.from("search_ledger").select("*").gte("last_run_at", since).limit(2000), "search ledger"),
      findings: unwrapRows(await db.from("findings").select("*").gte("created_at", since).limit(2000), "findings"),
      events: unwrapRows(await db.from("system_events").select("*").gte("created_at", since).limit(5000), "system events"),
      calls: unwrapRows(await db.from("provider_calls").select("*").eq("run_id", runId), "provider calls"),
      jobs: unwrapRows(await db.from("jobs").select("payload, error, result").eq("run_id", runId), "jobs"),
      posts: unwrapRows(await db.from("posts").select("text").ilike("text", `%${marker}%`), "posts"),
    };
    expect((shared.calls as unknown[]).length).toBeGreaterThan(0);
    expect((shared.topicByName as unknown[]).length).toBe(0);
    expect((shared.topicByDescription as unknown[]).length).toBe(0);
    for (const [table, rows] of Object.entries(shared)) {
      expect({ table, leaked: JSON.stringify(rows).toLowerCase().includes(marker) }).toEqual({ table, leaked: false });
    }
  }, LONG);
});
