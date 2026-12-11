import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LENS_KEYS } from "@/lib/agents/lens-map";
import { sweepJobKey } from "@/lib/agents/requests";
import { SWEEP_CYCLE_KEY, advanceSweep, countLiveSweeps, planSweeps } from "@/lib/agents/sweep";
import { FindingBodySchema } from "@/lib/feed/types";
import { handle as lensAnalyze } from "@/lib/jobs/handlers/lens-analyze";
import { handle as sweepStart } from "@/lib/jobs/handlers/sweep-start";
import type { JobContext } from "@/lib/jobs/types";
import { enqueueRunJob, runJobKey } from "@/lib/research/dispatch";
import { beginRun, createRun, loadRun, transition } from "@/lib/research/runs";
import { ProviderError } from "@/lib/errors";
import { DEFAULT_POLICY, type Policy } from "@/lib/settings/policy";
import type { Database, Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import { configureFake } from "@/lib/xai/fake";
import { deleteJobs, drainJobs } from "../support/drain";

/**
 * Topic sweeps end to end, after collection: sweep.finish → lens.analyze jobs → findings, with
 * the fake provider. Every row is created here with a unique suffix and removed afterwards.
 */

const sfx = Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BIG_DEMAND = 9_000_000;

const topicIds: string[] = [];
const creatorIds: string[] = [];
const runIds: string[] = [];
const extraTopicIds: string[] = [];
let lowBits = Math.floor(Math.random() * 1_000_000);

let cycleRow: { value: Json; updated_at: string } | null = null;

function snowflake(postedMs: number): string {
  lowBits = (lowBits + 1) % 4_000_000;
  return ((BigInt(postedMs) - BigInt("1288834974657")) * BigInt(4_194_304) + BigInt(lowBits)).toString();
}

async function makeTopic(label: string, over: Record<string, unknown> = {}): Promise<{ id: string; name: string }> {
  const name = `Sweep ${label} ${sfx}`;
  const row = unwrapOne(
    await svc()
      .from("topics")
      .insert({
        slug: `sweep-${label}-${sfx}`,
        name,
        status: "active",
        origin: "admin",
        cohort: null,
        cohort_computed_at: new Date().toISOString(),
        ...over,
      })
      .select("id, name")
      .single(),
    "insert topic",
  );
  topicIds.push(row.id);
  return row;
}

async function makeCreator(tag: string, followers: number | null = null): Promise<{ id: string; handle: string }> {
  const handle = `${tag}_${sfx}`.slice(0, 15);
  const row = unwrapOne(await svc().from("creators").insert({ handle, followers }).select("id, handle").single(), "insert creator");
  creatorIds.push(row.id);
  return row;
}

async function makeBaseline(creatorId: string, median: number, engagementRate: number): Promise<void> {
  const now = Date.now();
  const sample = Array.from({ length: 10 }, (_, i) => {
    const posted = now - (5 + i) * DAY;
    const views = Math.round(median * (0.9 + (i % 3) * 0.1));
    return { id: snowflake(posted), views, likes: Math.round(views * engagementRate), engagement: Math.round(views * engagementRate), posted_at: new Date(posted).toISOString(), post_type: "original" };
  });
  unwrap(
    await svc()
      .from("creator_baselines")
      .insert({
        creator_id: creatorId,
        computed_at: new Date(now - DAY).toISOString(),
        window_days: 60,
        sample_size: sample.length,
        reliability: "reliable",
        median_views: median,
        p25_views: Math.round(median * 0.9),
        p75_views: Math.round(median * 1.1),
        mad_log_views: 0.1,
        median_likes: Math.round(median * engagementRate),
        median_engagement: Math.round(median * engagementRate),
        median_engagement_rate: engagementRate,
        posts_per_week: 3,
        sample: sample as unknown as NonNullable<Json>,
        sample_post_ids: sample.map((s) => s.id),
      }),
    "insert baseline",
  );
}

type PostSpec = {
  creator: { id: string; handle: string };
  topicId: string;
  text: string;
  hoursAgo: number;
  observedHoursAgo?: number;
  views: number;
  likes: number;
  replies?: number;
  quotes?: number;
  followers?: number | null;
  relevance?: number;
};

async function makePost(spec: PostSpec): Promise<string> {
  const posted = Date.now() - spec.hoursAgo * HOUR;
  const pid = snowflake(posted);
  const row = unwrapOne(
    await svc()
      .from("posts")
      .insert({
        platform_post_id: pid,
        creator_id: spec.creator.id,
        url: `https://x.com/${spec.creator.handle}/status/${pid}`,
        text: spec.text,
        posted_at: new Date(posted).toISOString(),
        post_type: "original",
        media_type: "none",
        views: spec.views,
        likes: spec.likes,
        replies: spec.replies ?? 0,
        reposts: 0,
        quotes: spec.quotes ?? 0,
        bookmarks: 0,
        author_followers: spec.followers ?? null,
        metrics_observed_at: new Date(Date.now() - (spec.observedHoursAgo ?? 1) * HOUR).toISOString(),
        observation_count: 1,
      })
      .select("id")
      .single(),
    "insert post",
  );
  unwrap(await svc().from("post_topics").insert({ post_id: row.id, topic_id: spec.topicId, relevance: spec.relevance ?? 0.9 }), "link post");
  return row.id;
}

type SearchRow = Omit<Database["intel"]["Tables"]["run_searches"]["Insert"], "run_id">;

/** A sweep of `topicId` whose collection is over: running, phase "writing", sweep.finish queued. */
async function sweepRun(topicId: string, searches: SearchRow[] = [], lenses: string[] = [...LENS_KEYS]): Promise<string> {
  const runId = await createRun({
    sessionId: null,
    userId: null,
    origin: "agent",
    question: "What is working on this subject?",
    depthName: "background",
    policy: DEFAULT_POLICY,
    mission: { topic_id: topicId, lenses, reason: "manual" },
    topicId,
  });
  runIds.push(runId);
  expect(await beginRun(runId)).toBe(true);
  if (searches.length > 0) unwrap(await svc().from("run_searches").insert(searches.map((s) => ({ ...s, run_id: runId, round: 1 }))), "insert searches");
  expect(await transition(runId, { phases: ["planning"] }, { phase: "writing" })).toBe(true);
  const run = await loadRun(runId);
  await enqueueRunJob(run!, "sweep.finish", { runId }, { dedupeKey: runJobKey.sweepFinish(runId) });
  return runId;
}

type FindingRow = { id: string; kind: string; novelty_key: string; title: string; summary: string; body: Json; source_run_id: string | null; evidence_level: string; independent_creators: number };

async function findingsOf(topicId: string): Promise<FindingRow[]> {
  return unwrapRows(
    await svc().from("findings").select("id, kind, novelty_key, title, summary, body, source_run_id, evidence_level, independent_creators").eq("topic_id", topicId),
    "list findings",
  ) as FindingRow[];
}

async function agentRunsOf(runId: string): Promise<{ agent: string; status: string; summary: Json; started_at: string; finished_at: string | null }[]> {
  return unwrapRows(await svc().from("agent_runs").select("agent, status, summary, started_at, finished_at").eq("run_id", runId), "list agent runs");
}

function summaryNumber(summary: Json, key: string): number {
  if (summary && typeof summary === "object" && !Array.isArray(summary)) {
    const value = (summary as Record<string, Json | undefined>)[key];
    return typeof value === "number" ? value : 0;
  }
  return 0;
}

async function resetCycle(): Promise<void> {
  unwrap(await svc().from("settings").update({ updated_at: "2000-01-01T00:00:00Z" }).eq("key", SWEEP_CYCLE_KEY), "reset sweep cycle");
}

function testPolicy(over: { background?: Partial<Policy["background"]>; pauses?: Partial<Policy["pauses"]> } = {}): Policy {
  return {
    ...DEFAULT_POLICY,
    background: { ...DEFAULT_POLICY.background, minDemand: BIG_DEMAND, maxConcurrentSweeps: 1000, ...over.background },
    pauses: { ...DEFAULT_POLICY.pauses, ...over.pauses },
  };
}

async function queuedSweepTopics(): Promise<string[]> {
  const rows = unwrapRows(
    await svc().from("jobs").select("dedupe_key").eq("kind", "sweep.start").in("status", ["queued", "running"]).in("dedupe_key", topicIds.map(sweepJobKey)),
    "list my sweep jobs",
  );
  return rows.map((r) => (r.dedupe_key ?? "").replace("sweep:", ""));
}

async function clearSweepJobs(): Promise<void> {
  for (const id of topicIds) await deleteJobs({ dedupePrefix: sweepJobKey(id) });
}

/* ------------------------------------------------------------------------------------------------
 * Fixtures
 * ---------------------------------------------------------------------------------------------- */

const main = { topicId: "", name: "", proven: [] as string[], discussion: [] as string[], lowReach: "", emerging: "", offTopic: "", creators: {} as Record<string, { id: string; handle: string }> };
const empty = { topicId: "" };
const rules = { topicId: "", breaker: { id: "", handle: "" }, big: { id: "", handle: "" } };

beforeAll(async () => {
  configureFake({ latency: false });
  const cycle = unwrap(await svc().from("settings").select("value, updated_at").eq("key", SWEEP_CYCLE_KEY).maybeSingle(), "read sweep cycle");
  cycleRow = cycle ?? null;

  // Main topic: every class of post, a marker post below the relevance minimum.
  const t1 = await makeTopic("main");
  main.topicId = t1.id;
  main.name = t1.name;
  const a = await makeCreator("swa");
  const b = await makeCreator("swb");
  const c = await makeCreator("swc");
  const d = await makeCreator("swd");
  const d2 = await makeCreator("swdd");
  const e = await makeCreator("swe");
  const f = await makeCreator("swf");
  const m = await makeCreator("swm");
  main.creators = { a, b, c, d, d2, e, f, m };
  await makeBaseline(a.id, 1000, 0.02);
  const topicId = t1.id;
  main.proven.push(await makePost({ creator: a, topicId, text: "Our citation clean-up for a dental clinic, step by step.", hoursAgo: 48, observedHoursAgo: 24, views: 20000, likes: 400, replies: 10 }));
  main.proven.push(await makePost({ creator: b, topicId, text: "The review reply routine that brought calls back for a bakery.", hoursAgo: 60, observedHoursAgo: 24, views: 15000, likes: 300, replies: 6 }));
  main.proven.push(await makePost({ creator: b, topicId, text: "Photos on the business profile: what changed after a month.", hoursAgo: 96, observedHoursAgo: 24, views: 13000, likes: 260 }));
  main.proven.push(await makePost({ creator: c, topicId, text: "Service area pages that rank: a plain walkthrough for plumbers.", hoursAgo: 48, observedHoursAgo: 24, views: 14000, likes: 280 }));
  main.discussion.push(await makePost({ creator: d, topicId, text: "Hot take: most local listings advice is recycled. Where do you even begin?", hoursAgo: 72, observedHoursAgo: 24, views: 3000, likes: 20, replies: 5 }));
  main.discussion.push(await makePost({ creator: d2, topicId, text: "I disagree with the usual checklist. What should a new shop fix first?", hoursAgo: 70, observedHoursAgo: 24, views: 2000, likes: 10, replies: 3 }));
  main.lowReach = await makePost({ creator: e, topicId, text: "Anyone else working on their maps listing today", hoursAgo: 50, observedHoursAgo: 24, views: 40, likes: 1 });
  main.emerging = await makePost({ creator: f, topicId, text: "Just tried posting weekly updates on the profile, early numbers look good", hoursAgo: 3, observedHoursAgo: 1, views: 2500, likes: 60 });
  main.offTopic = await makePost({ creator: m, topicId, text: `Zebra marker ${sfx}: a cooking video about pasta`, hoursAgo: 40, observedHoursAgo: 20, views: 30000, likes: 600, relevance: 0.3 });

  // A topic with nothing in the library.
  empty.topicId = (await makeTopic("empty")).id;

  // Evidence rules: one breakout creator (posts older than 72 hours), one large account with
  // ordinary results, one creator with fresh early signals.
  const t3 = await makeTopic("rules");
  rules.topicId = t3.id;
  rules.breaker = await makeCreator("swg");
  rules.big = await makeCreator("swl", 500_000);
  const h = await makeCreator("swh");
  await makeBaseline(rules.breaker.id, 1000, 0.02);
  await makeBaseline(rules.big.id, 50_000, 0.01);
  for (const [i, views] of [20000, 15000, 16000, 18000].entries()) {
    await makePost({ creator: rules.breaker, topicId: t3.id, text: `Checklist number ${i + 1} for a cleaner business listing, with the before and after.`, hoursAgo: 96 + i * 12, observedHoursAgo: 48, views, likes: Math.round(views * 0.02) });
  }
  for (const i of [0, 1]) {
    await makePost({ creator: rules.big, topicId: t3.id, text: `Big brand update ${i + 1} about local search for franchise owners.`, hoursAgo: 80 + i * 10, observedHoursAgo: 40, views: 60000, likes: 600, followers: 500_000 });
  }
  for (const i of [0, 1, 2]) {
    await makePost({ creator: h, topicId: t3.id, text: `Testing a new way to ask for reviews, day ${i + 1}.`, hoursAgo: 3 + i, observedHoursAgo: 1, views: 2500, likes: 60 });
  }
});

afterAll(async () => {
  await deleteJobs({ runIds });
  await clearSweepJobs();
  if (runIds.length > 0) {
    unwrap(await svc().from("agent_runs").delete().in("run_id", runIds), "delete agent runs");
    unwrap(await svc().from("provider_calls").delete().in("run_id", runIds), "delete provider calls");
    unwrap(await svc().from("research_runs").delete().in("id", runIds), "delete runs");
  }
  const allTopics = [...topicIds, ...extraTopicIds];
  if (allTopics.length > 0) {
    unwrap(await svc().from("agent_runs").delete().in("topic_id", allTopics), "delete agent runs by topic");
    unwrap(await svc().from("topics").delete().in("id", allTopics), "delete topics");
  }
  if (creatorIds.length > 0) unwrap(await svc().from("creators").delete().in("id", creatorIds), "delete creators");
  if (cycleRow) {
    unwrap(await svc().from("settings").update({ value: cycleRow.value as NonNullable<Json>, updated_at: cycleRow.updated_at }).eq("key", SWEEP_CYCLE_KEY), "restore sweep cycle");
  } else {
    unwrap(await svc().from("settings").delete().eq("key", SWEEP_CYCLE_KEY), "remove sweep cycle");
  }
  configureFake();
});

/* ------------------------------------------------------------------------------------------------
 * 1. Planning
 * ---------------------------------------------------------------------------------------------- */

describe("planSweeps", () => {
  let due = "";

  beforeAll(async () => {
    due = (await makeTopic("plan-a", { demand_score: BIG_DEMAND + 5 })).id;
    // A second due topic with less demand: below the minimum in most cases here.
    await makeTopic("plan-b", { demand_score: BIG_DEMAND + 1 });
  });

  afterAll(async () => {
    await clearSweepJobs();
  });

  it("plans nothing while background work is paused or no topics are allowed per cycle", async () => {
    await resetCycle();
    const now = new Date();
    expect(await planSweeps(now, testPolicy({ pauses: { allBackground: true } }))).toBe(0);
    expect(await planSweeps(now, testPolicy({ pauses: { allPaidBackground: true } }))).toBe(0);
    expect(await planSweeps(now, testPolicy({ background: { topicsPerCycle: 0 } }))).toBe(0);
    expect(await queuedSweepTopics()).toEqual([]);
  });

  it("queues due topics above the demand minimum, with every switched-on lens", async () => {
    await resetCycle();
    const now = new Date();
    expect(await planSweeps(now, testPolicy({ background: { minDemand: BIG_DEMAND + 3 } }))).toBe(1);
    expect(await queuedSweepTopics()).toEqual([due]);
    const job = unwrapOne(await svc().from("jobs").select("payload, background, paid, priority, max_attempts").eq("dedupe_key", sweepJobKey(due)).eq("status", "queued").single(), "read job");
    expect(job).toMatchObject({ background: true, paid: true, priority: 100, max_attempts: 2 });
    expect(job.payload).toMatchObject({ topicId: due, reason: "scheduled", lenses: [...LENS_KEYS] });
    await clearSweepJobs();
  });

  it("plans at most once per cycle, also when two ticks run at the same instant", async () => {
    await resetCycle();
    const now = new Date();
    const policy = testPolicy({ background: { minDemand: BIG_DEMAND + 3 } });
    expect(await planSweeps(now, policy)).toBe(1);
    await clearSweepJobs();
    expect(await planSweeps(new Date(now.getTime() + 60_000), policy)).toBe(0);
    expect(await queuedSweepTopics()).toEqual([]);

    await resetCycle();
    const both = await Promise.all([planSweeps(now, policy), planSweeps(now, policy)]);
    expect(both[0] + both[1]).toBe(1);
    expect(await queuedSweepTopics()).toEqual([due]);
    await clearSweepJobs();
  });

  it("respects the number of sweeps allowed at once", async () => {
    let checked = false;
    for (let attempt = 0; attempt < 4 && !checked; attempt++) {
      await resetCycle();
      const live = await countLiveSweeps();
      const full = await planSweeps(new Date(), testPolicy({ background: { maxConcurrentSweeps: live } }));
      await resetCycle();
      const one = await planSweeps(new Date(), testPolicy({ background: { maxConcurrentSweeps: live + 1, topicsPerCycle: 3 } }));
      const after = await countLiveSweeps();
      await clearSweepJobs();
      // Someone else's sweep started or ended meanwhile: measure again.
      if (after !== live + one) continue;
      expect(full).toBe(0);
      expect(one).toBe(1);
      checked = true;
    }
    expect(checked).toBe(true);
  });

  it("leaves a paused lens out of the sweep", async () => {
    const before = unwrapOne(await svc().from("agents").select("paused").eq("key", "debates").single(), "read agent");
    try {
      unwrap(await svc().from("agents").update({ paused: true }).eq("key", "debates"), "pause agent");
      await resetCycle();
      expect(await planSweeps(new Date(), testPolicy({ background: { minDemand: BIG_DEMAND + 3 } }))).toBe(1);
      const job = unwrapOne(await svc().from("jobs").select("payload").eq("dedupe_key", sweepJobKey(due)).eq("status", "queued").single(), "read job");
      expect(job.payload).toMatchObject({ lenses: LENS_KEYS.filter((l) => l !== "debates") });
    } finally {
      unwrap(await svc().from("agents").update({ paused: before.paused }).eq("key", "debates"), "restore agent");
      await clearSweepJobs();
    }
  });
});

describe("sweep.start", () => {
  const ctx: JobContext = {
    job: { id: "00000000-0000-4000-8000-000000000000", kind: "sweep.start", attempts: 1, maxAttempts: 2, runId: null, userId: null, lens: null, background: true, paid: true },
    policy: DEFAULT_POLICY,
    signal: new AbortController().signal,
    remainingMs: () => 60_000,
    extendLease: async () => {},
    isLastAttempt: false,
  };

  it("skips topics that no longer qualify and starts one sweep per topic", async () => {
    const paused = (await makeTopic("start-paused", { status: "paused" })).id;
    const candidate = (await makeTopic("start-cand", { status: "candidate", follower_count: 0 })).id;
    const active = (await makeTopic("start-active")).id;
    expect(await sweepStart({ topicId: paused, lenses: [...LENS_KEYS], reason: "manual" }, ctx)).toEqual({ skipped: "topic_paused" });
    expect(await sweepStart({ topicId: candidate, lenses: [...LENS_KEYS], reason: "manual" }, ctx)).toEqual({ skipped: "topic_candidate" });
    expect(await sweepStart({ topicId: active, lenses: ["not-a-lens"], reason: "manual" }, ctx)).toEqual({ skipped: "no_lenses" });

    const first = (await sweepStart({ topicId: active, lenses: ["voices", "standouts", "voices"], reason: "manual" }, ctx)) as { runId: string; started: boolean; lenses: string[] };
    runIds.push(first.runId);
    expect(first.started).toBe(true);
    expect(first.lenses).toEqual(["standouts", "voices"]);
    const again = (await sweepStart({ topicId: active, lenses: ["standouts"], reason: "manual" }, ctx)) as { runId: string; started: boolean };
    expect(again).toMatchObject({ runId: first.runId, started: false });
    const run = await loadRun(first.runId);
    expect(run).toMatchObject({ origin: "agent", topicId: active, mission: { topic_id: active, lenses: ["standouts", "voices"], reason: "manual" } });
    await deleteJobs({ runIds: [first.runId] });
    unwrap(await svc().from("research_runs").update({ status: "cancelled", phase: "done" }).eq("id", first.runId), "close test run");
  });
});

/* ------------------------------------------------------------------------------------------------
 * 2, 5, 6, 7. From hand-over to findings
 * ---------------------------------------------------------------------------------------------- */

describe("a sweep of a topic with evidence", () => {
  let first = "";
  let firstFindings: FindingRow[] = [];

  it("turns the hand-over into lens jobs, findings, related subjects and a closed run (4 jobs at once)", async () => {
    const angle = (key: string, queries: string[]) => ({
      key,
      purpose: "Strong posts on the subject",
      intent: "top_content",
      instructions: "Find strong posts.",
      queries,
      from_date: null,
      to_date: null,
      allow_handles: [],
      exclude_handles: [],
      lens: "standouts",
    });
    first = await sweepRun(main.topicId, [
      {
        lens: "standouts",
        angle: angle("top-a", [`review reply templates ${sfx}`]) as NonNullable<Json>,
        status: "done",
        relevant: 4,
        leads: {
          next_queries: [],
          related_topics: [`Review replies ${sfx}`, "@spam_handle", "https://junk.example.com/path", "#junk #soup", "JunkHashtagSoupHere", "this lead has far too many words in it", main.name],
          creators: [],
        },
      },
      { lens: "standouts", angle: angle("top-b", [`ignored query ${sfx}`]) as NonNullable<Json>, status: "done", relevant: 1, leads: null },
    ]);

    const drained = await drainJobs({ runIds: [first], concurrency: 4 });
    expect(drained.failed).toBe(0);
    expect(drained.left).toBe(0);
    expect(drained.byKind["lens.analyze"]).toBe(LENS_KEYS.length);

    const run = await loadRun(first);
    expect(run).toMatchObject({ status: "complete", phase: "done", report: null });

    // Standouts: one finding per proven post, none for discussion, low reach, early signals or off-topic posts.
    firstFindings = await findingsOf(main.topicId);
    const standouts = firstFindings.filter((f) => f.kind === "standout_post");
    expect(standouts.map((f) => f.novelty_key).sort()).toEqual(main.proven.map((id) => `post:${id}`).sort());
    for (const id of [...main.discussion, main.lowReach, main.emerging, main.offTopic]) {
      expect(standouts.some((f) => f.novelty_key === `post:${id}`)).toBe(false);
    }
    expect(firstFindings.filter((f) => f.kind === "opportunity").length).toBeGreaterThan(0);
    expect(firstFindings.filter((f) => f.kind === "creator_to_watch").map((f) => f.novelty_key).sort()).toEqual(
      [main.creators.a.handle, main.creators.b.handle].map((h) => h.toLowerCase()).sort(),
    );
    expect(firstFindings.every((f) => f.source_run_id === first)).toBe(true);

    // Concurrency: one row per idea, and the late lens queued exactly once.
    const identities = firstFindings.map((f) => `${f.kind}|${f.novelty_key}`);
    expect(new Set(identities).size).toBe(identities.length);
    const lateJobs = unwrapRows(await svc().from("jobs").select("id").eq("dedupe_key", runJobKey.lens(first, "opportunities")), "late jobs");
    expect(lateJobs).toHaveLength(1);

    // The late lens started only after every other lens had finished.
    const history = await agentRunsOf(first);
    expect(history.map((h) => h.agent).sort()).toEqual([...LENS_KEYS].sort());
    const late = history.find((h) => h.agent === "opportunities")!;
    const othersDone = Math.max(...history.filter((h) => h.agent !== "opportunities").map((h) => Date.parse(h.finished_at ?? "")));
    expect(Date.parse(late.started_at)).toBeGreaterThanOrEqual(othersDone);
    expect(history.every((h) => h.status === "ok" || h.status === "empty")).toBe(true);

    // Every lens recorded its pass for this run and is due again later.
    const state = unwrapRows(await svc().from("topic_lens_state").select("lens, last_run_id, next_due_at").eq("topic_id", main.topicId), "lens state");
    expect(state.map((s) => s.lens).sort()).toEqual([...LENS_KEYS].sort());
    for (const s of state) {
      expect(s.last_run_id).toBe(first);
      expect(Date.parse(s.next_due_at ?? "")).toBeGreaterThan(Date.now());
    }
  }, 180_000);

  it("records related subjects as candidate topics and ignores identifying or junk leads", async () => {
    const links = unwrapRows(await svc().from("topic_relations").select("related_topic_id, kind").eq("topic_id", main.topicId), "relations");
    const related = links.length > 0 ? unwrapRows(await svc().from("topics").select("id, name, status, origin").in("id", links.map((l) => l.related_topic_id)), "related topics") : [];
    extraTopicIds.push(...related.map((r) => r.id).filter((id) => !topicIds.includes(id)));
    expect(related.map((r) => r.name)).toEqual([`Review replies ${sfx}`]);
    expect(related[0]).toMatchObject({ status: "candidate", origin: "discovered" });
    expect(links[0].kind).toBe("related");

    const topic = unwrapOne(await svc().from("topics").select("guidance").eq("id", main.topicId).single(), "topic guidance");
    const queries = (topic.guidance as { queries?: string[] }).queries ?? [];
    expect(queries).toContain(`review reply templates ${sfx}`);
    expect(queries).not.toContain(`ignored query ${sfx}`);
  });

  it("findings carry only on-topic public posts, frozen as evidence", async () => {
    const links = unwrapRows(await svc().from("post_topics").select("post_id, relevance").eq("topic_id", main.topicId), "post topics");
    const relevance = new Map(links.map((l) => [l.post_id, l.relevance]));
    for (const finding of firstFindings) {
      const body = FindingBodySchema.parse(finding.body);
      expect(body.evidence.length).toBeGreaterThan(0);
      for (const item of body.evidence) {
        expect(relevance.get(item.post_id) ?? 0).toBeGreaterThanOrEqual(DEFAULT_POLICY.sources.minRelevance);
        expect(item.post_id).not.toBe(main.offTopic);
      }
      const text = JSON.stringify(finding);
      expect(text).not.toContain("Zebra marker");
      expect(finding.title.length).toBeLessThanOrEqual(110);
      expect(finding.summary.length).toBeLessThanOrEqual(280);
      expect(finding.independent_creators).toBe(new Set(body.evidence.map((e) => e.handle.toLowerCase())).size);
      const posts = unwrapRows(await svc().from("finding_posts").select("post_id").eq("finding_id", finding.id), "finding posts");
      expect(posts.map((p) => p.post_id).sort()).toEqual([...new Set(body.evidence.map((e) => e.post_id))].sort());
    }
  });

  it("a second identical pass confirms the same findings instead of adding new ones", async () => {
    const second = await sweepRun(main.topicId);
    const drained = await drainJobs({ runIds: [second] });
    expect(drained.failed).toBe(0);
    expect((await loadRun(second))?.status).toBe("complete");

    const after = await findingsOf(main.topicId);
    expect(after.map((f) => f.id).sort()).toEqual(firstFindings.map((f) => f.id).sort());
    const history = await agentRunsOf(second);
    expect(history.reduce((n, h) => n + summaryNumber(h.summary, "findings_new"), 0)).toBe(0);
    expect(history.reduce((n, h) => n + summaryNumber(h.summary, "findings_updated"), 0)).toBe(firstFindings.length);
    // Standouts already worded are confirmed without asking the model again.
    const calls = unwrapRows(await svc().from("provider_calls").select("lens").eq("run_id", second).eq("lens", "standouts"), "standout calls");
    expect(calls).toHaveLength(0);
    // Advancing a closed sweep again changes nothing.
    expect(await advanceSweep(second, new Date())).toEqual({ state: "done" });
  }, 180_000);

  it("leaves a standout the operator hid alone: no paid call to word it again, and it stays hidden", async () => {
    const hiddenKey = `post:${main.proven[0]}`;
    const before = unwrapOne(
      await svc().from("findings").update({ status: "hidden" }).eq("topic_id", main.topicId).eq("kind", "standout_post").eq("novelty_key", hiddenKey).select("id, last_confirmed_at").single(),
      "hide a standout",
    );
    const third = await sweepRun(main.topicId, [], ["standouts"]);
    const drained = await drainJobs({ runIds: [third] });
    expect(drained.failed).toBe(0);
    expect((await loadRun(third))?.status).toBe("complete");

    const calls = unwrapRows(await svc().from("provider_calls").select("id").eq("run_id", third).eq("lens", "standouts"), "standout calls");
    expect(calls).toHaveLength(0);
    const after = unwrapOne(await svc().from("findings").select("status, last_confirmed_at").eq("id", before.id).single(), "hidden standout");
    expect(after).toEqual({ status: "hidden", last_confirmed_at: before.last_confirmed_at });
    const history = await agentRunsOf(third);
    expect(history.map((h) => [h.agent, summaryNumber(h.summary, "findings_new"), summaryNumber(h.summary, "findings_updated"), summaryNumber(h.summary, "suppressed")])).toEqual([
      ["standouts", 0, main.proven.length - 1, 0],
    ]);
  }, 120_000);
});

describe("a lens that fails", () => {
  it("retries before recording anything, and on its last attempt records an empty pass and lets the sweep close", async () => {
    const runId = await sweepRun(main.topicId, [], ["creators"]);
    const finishJob = unwrapOne(await svc().from("jobs").select("id").eq("run_id", runId).eq("kind", "sweep.finish").single(), "sweep.finish job");
    const cancelled = new AbortController();
    cancelled.abort();
    const ctx = (isLastAttempt: boolean): JobContext => ({
      job: { id: finishJob.id, kind: "lens.analyze", attempts: isLastAttempt ? 3 : 1, maxAttempts: 3, runId, userId: null, lens: "creators", background: true, paid: true },
      policy: DEFAULT_POLICY,
      signal: cancelled.signal,
      remainingMs: () => 60_000,
      extendLease: async () => {},
      isLastAttempt,
    });
    const payload = { runId, topicId: main.topicId, lens: "creators" };

    await expect(lensAnalyze(payload, ctx(false))).rejects.toBeInstanceOf(ProviderError);
    const pending = unwrapRows(await svc().from("topic_lens_state").select("lens").eq("last_run_id", runId), "lens state");
    expect(pending).toHaveLength(0);
    expect((await loadRun(runId))?.status).toBe("running");

    expect(await lensAnalyze(payload, ctx(true))).toEqual({ lens: "creators", failed: true });
    const state = unwrapOne(await svc().from("topic_lens_state").select("last_run_id, last_yield").eq("topic_id", main.topicId).eq("lens", "creators").single(), "lens state");
    expect(state).toEqual({ last_run_id: runId, last_yield: 0 });
    const history = await agentRunsOf(runId);
    expect(history.map((h) => [h.status, summaryNumber(h.summary, "findings_new")])).toEqual([
      ["error", 0],
      ["error", 0],
    ]);
    expect(history.filter((h) => JSON.stringify(h.summary).includes('"final":true'))).toHaveLength(1);
    expect((await loadRun(runId))?.status).toBe("complete");
    // A repeated job after the pass was recorded does nothing.
    expect(await lensAnalyze(payload, ctx(false))).toEqual({ skipped: "run_not_open" });
  }, 60_000);
});

/* ------------------------------------------------------------------------------------------------
 * 3. Nothing to work with
 * ---------------------------------------------------------------------------------------------- */

describe("a sweep of a topic with no evidence", () => {
  it("records empty passes with backoff, makes no provider call and still closes the run", async () => {
    const runId = await sweepRun(empty.topicId);
    const started = Date.now();
    const drained = await drainJobs({ runIds: [runId] });
    expect(drained.failed).toBe(0);
    expect((await loadRun(runId))?.status).toBe("complete");

    const calls = unwrapRows(await svc().from("provider_calls").select("id").eq("run_id", runId), "provider calls");
    expect(calls).toHaveLength(0);
    expect(await findingsOf(empty.topicId)).toHaveLength(0);

    const intervals = new Map(unwrapRows(await svc().from("agents").select("key, interval_minutes").eq("category", "lens"), "agents").map((a) => [a.key, a.interval_minutes]));
    const state = unwrapRows(await svc().from("topic_lens_state").select("lens, last_run_id, last_yield, consecutive_empty, next_due_at").eq("topic_id", empty.topicId), "lens state");
    expect(state).toHaveLength(LENS_KEYS.length);
    for (const s of state) {
      expect(s).toMatchObject({ last_run_id: runId, last_yield: 0, consecutive_empty: 1 });
      // An empty pass waits twice the usual interval before the next one.
      const interval = (intervals.get(s.lens) ?? 0) * 60_000;
      expect(Date.parse(s.next_due_at ?? "")).toBeGreaterThan(started + 1.5 * interval);
    }
    const history = await agentRunsOf(runId);
    expect(history.every((h) => h.status === "empty")).toBe(true);
  }, 120_000);
});

/* ------------------------------------------------------------------------------------------------
 * 4. Evidence rules
 * ---------------------------------------------------------------------------------------------- */

describe("evidence rules", () => {
  it("never writes a creator for a large account with ordinary results, a one-creator pattern or a one-creator theme", async () => {
    const runId = await sweepRun(rules.topicId);
    const drained = await drainJobs({ runIds: [runId], concurrency: 2 });
    expect(drained.failed).toBe(0);

    const found = await findingsOf(rules.topicId);
    const creators = found.filter((f) => f.kind === "creator_to_watch");
    expect(creators.map((f) => f.novelty_key)).toEqual([rules.breaker.handle.toLowerCase()]);
    expect(creators[0].evidence_level).toBe("demonstrated");
    expect(found.some((f) => JSON.stringify(f.body).includes(rules.big.handle) && f.kind !== "audience_voice")).toBe(false);
    expect(found.filter((f) => f.kind === "pattern")).toHaveLength(0);
    expect(found.filter((f) => f.kind === "emerging_topic" || f.kind === "trend")).toHaveLength(0);
    // The standout cap: at most two posts from one creator.
    expect(found.filter((f) => f.kind === "standout_post")).toHaveLength(2);

    // Gates stop the spending too: no paid call for the pattern or momentum lens.
    const calls = unwrapRows(await svc().from("provider_calls").select("lens").eq("run_id", runId).in("lens", ["patterns", "momentum"]), "gated calls");
    expect(calls).toHaveLength(0);
  }, 120_000);
});
