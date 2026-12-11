/**
 * The system agents against the local stack, with the fake research provider and the local Mailpit.
 *
 * The database is shared with other suites running at the same time, so:
 *   - every row here carries this run's random tag and is removed in afterAll;
 *   - agents whose tick works across the whole library are exercised through their scoped entry
 *     points (refresher, explorer, briefings, digests take a `scope`); housekeeping's tick runs
 *     for real, with its once-a-day pass (demand decay, recounts) held for today so it never
 *     touches other suites' topics;
 *   - jobs are run with drainJobs, restricted to this file's users, posts and dedupe keys;
 *   - the stored policy is never changed: getPolicy is wrapped to apply per-test overrides;
 *   - every agents / settings row touched is restored.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Policy } from "@/lib/settings/policy";

const policyState = vi.hoisted(() => ({ patch: null as null | ((policy: Policy) => Policy) }));
/** While set, the auth server "cannot be read" for these customers (an outage, as lookupAccount reports it). */
const authState = vi.hoisted(() => ({ unreadable: new Set<string>() }));

vi.mock("@/lib/auth/admin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/admin")>();
  return {
    ...actual,
    lookupAccount: async (userId: string) => (authState.unreadable.has(userId) ? { status: "error" as const } : actual.lookupAccount(userId)),
  };
});

vi.mock("@/lib/settings/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/store")>();
  return {
    ...actual,
    getPolicy: async (opts: { fresh?: boolean } = {}) => {
      const policy = await actual.getPolicy(opts);
      return policyState.patch ? policyState.patch(policy) : policy;
    },
  };
});

import { requestBrief, writeBriefFor } from "@/lib/agents/briefing";
import { sendNotification } from "@/lib/agents/notify";
import { resolveOnboarding } from "@/lib/agents/onboarding";
import { refreshPosts } from "@/lib/agents/refresh";
import { runAgentTick, type AgentTickContext } from "@/lib/agents/system";
import { tick as briefingsTick } from "@/lib/agents/system/briefings";
import { queueAlerts, queueDigests, tick as digestsTick } from "@/lib/agents/system/digests";
import { tick as explorerTick } from "@/lib/agents/system/explorer";
import { HOUSEKEEPING_DAY_KEY, maintainPublicPages, refreshTouchedTopics, scrubFinishedOnboardingJobs } from "@/lib/agents/system/housekeeping";
import { enqueueRefreshJobs, selectRefreshPosts } from "@/lib/agents/system/refresher";
import { ensureProfileForAccount } from "@/lib/auth/profile";
import { followTopic, ingestOutcome } from "@/lib/corpus";
import { env } from "@/lib/env";
import { upsertFinding, type FindingDraft } from "@/lib/feed/store";
import { DailyBriefContentSchema, type FindingBody, type FindingKind } from "@/lib/feed/types";
import { enqueue } from "@/lib/jobs/queue";
import { PRIORITY } from "@/lib/jobs/types";
import type { EvidenceItem } from "@/lib/research/types";
import { getPolicy } from "@/lib/settings/store";
import type { Json } from "@/lib/supabase/database.types";
import { svc } from "@/lib/supabase/service";
import { fetchPosts } from "@/lib/xai";
import { configureFake } from "@/lib/xai/fake";
import { deleteJobs, drainJobs } from "../support/drain";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
const tag = `s${suffix.slice(0, 7)}`;
/** The run's tag in letters only: titles and topic names must not carry stray figures ("4259", "5b"). */
const word = suffix.replace(/[0-9]/g, (digit) => "ghijklmnop"[Number(digit)]);
const PREFIX = `it-sys-${suffix}:`;
const MARKER = `qz${suffix}private`;
const MAILPIT = env.mailpitUrl();
const startedAt = new Date();

type TestUser = { id: string; email: string };
const users: Record<string, TestUser> = {};
const topicIds: string[] = [];
const creatorIds: string[] = [];
const postIds: string[] = [];
const agentRunIds: string[] = [];
const settingsToDelete: string[] = [];
let housekeepingDayBefore: { value: Json; updated_at: string } | null = null;
let agentsBefore: { key: string; last_run_at: string | null; last_status: string | null; last_error: string | null }[] = [];

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

function snowflake(at: Date, low: number): string {
  const ms = BigInt(at.getTime()) - BigInt("1288834974657");
  return ((ms << BigInt(22)) + BigInt(low)).toString();
}

function ctxFor(policy: Policy, now: Date = new Date()): AgentTickContext {
  return { policy, now, job: null, signal: new AbortController().signal };
}

async function createUser(label: string): Promise<TestUser> {
  const email = `it-${suffix}-${label}@example.test`;
  const { data, error } = await svc().auth.admin.createUser({ email, password: `Pw!${suffix}-${label}-9x`, email_confirm: true });
  if (error || !data.user) throw new Error(`could not create a test user: ${error?.message ?? "no user"}`);
  await ensureProfileForAccount(data.user.id);
  const user = { id: data.user.id, email };
  users[label] = user;
  return user;
}

async function createTopic(label: string, over: { status?: string; origin?: string; demand_score?: number; research_count?: number; last_demand_at?: string | null; is_public?: boolean; name?: string } = {}): Promise<string> {
  const name = over.name ?? `IT system ${label} ${word}`;
  const { data, error } = await svc()
    .from("topics")
    .insert({
      slug: `it-sys-${label}-${suffix}`.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
      name,
      status: over.status ?? "active",
      origin: over.origin ?? "admin",
      demand_score: over.demand_score ?? 0,
      research_count: over.research_count ?? 0,
      last_demand_at: over.last_demand_at ?? null,
      is_public: over.is_public ?? false,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`could not create a test topic: ${error?.message}`);
  topicIds.push(data.id);
  return data.id;
}

function evidenceItem(text: string): EvidenceItem {
  return {
    alias: "P1",
    post_id: randomUUID(),
    platform: "x",
    platform_post_id: "1900000000000000000",
    url: "https://x.com/demo/status/1900000000000000000",
    handle: "demo",
    display_name: null,
    followers: 5000,
    text,
    post_type: "original",
    media_type: "none",
    posted_at: new Date(Date.now() - DAY).toISOString(),
    observed_at: new Date().toISOString(),
    metrics: { views: 48_000, likes: 900, replies: 40, reposts: 70, quotes: 5, bookmarks: 300 },
    classification: "high_performer",
    score: 70,
    performance: "Well above most posts on this subject.",
    facts: {
      age_hours: 24,
      engagement_rate: 0.026,
      follower_reach: 9.6,
      baseline_median_views: null,
      baseline_sample: null,
      baseline_reliability: null,
      outlier_ratio: null,
      niche_percentile: 0.95,
      observed_velocity: null,
      observation_count: 1,
    },
    flags: { typical_for_account: false, large_account_unverified: false, still_growing: false, exceptional: false, small_account: false, views_unavailable: false, weak_engagement: false },
    relevance: 0.9,
    role: "example",
    analysis: null,
    evidence_kind: "provider_reported",
  };
}

function findingDraft(topicId: string, kind: FindingKind, title: string, over: Partial<FindingDraft> = {}): FindingDraft {
  const evidence = [evidenceItem(`An example post about ${title.toLowerCase()} with a practical lesson for readers.`)];
  const bodies: Record<FindingKind, FindingBody> = {
    standout_post: { kind: "standout_post", takeaway: "Lead with the result.", evidence },
    emerging_topic: { kind: "emerging_topic", description: "A new angle.", basis: "Several creators this week.", evidence },
    trend: { kind: "trend", description: "Rising.", basis: "Seen across creators.", evidence },
    pattern: { kind: "pattern", pattern_kind: "hook", observed: "Fix-first openings.", interpretation: "Readers want the answer first.", evidence },
    audience_voice: { kind: "audience_voice", voice_kind: "question", insight: "People ask how to start.", evidence },
    debate: { kind: "debate", positions: ["Short is better", "Depth wins"], evidence },
    opportunity: { kind: "opportunity", topic: "t", hook: "h", format: "f", audience: "a", why: "w", original_angle: "o", evidence },
    creator_to_watch: { kind: "creator_to_watch", handle: "demo", display_name: null, followers: 5000, why: "w", stats: { breakouts: 1, posts_measured: 9, median_views: 1000, best_views: 48000 }, evidence },
  };
  return {
    kind,
    topicId,
    title: `${title} ${word}`,
    summary: `${title}. What this means for people creating on this subject.`,
    body: bodies[kind],
    evidenceLevel: "signal",
    independentCreators: 3,
    score: 60,
    lens: "patterns",
    sourceRunId: null,
    noveltyKey: `it-${suffix}-${title}`,
    postIds: [],
    ...over,
  };
}

type MailSummary = { ID: string; Subject: string; To: { Address: string }[] };

async function mailsTo(address: string): Promise<MailSummary[]> {
  const response = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}&limit=50`);
  const body = (await response.json()) as { messages?: MailSummary[] };
  return (body.messages ?? []).filter((mail) => mail.To.some((to) => to.Address.toLowerCase() === address.toLowerCase()));
}

async function mailText(id: string): Promise<string> {
  const response = await fetch(`${MAILPIT}/api/v1/message/${id}`);
  const body = (await response.json()) as { Text?: string };
  return body.Text ?? "";
}

async function sentEmails(userId: string, kind: string, dedupeKey?: string): Promise<number> {
  let query = svc().from("email_log").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("kind", kind).eq("status", "sent");
  if (dedupeKey) query = query.eq("meta->>dedupe_key", dedupeKey);
  const result = await query;
  expect(result.error).toBeNull();
  return result.count ?? 0;
}

function payloadIds(payload: Json): string[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const ids = payload["postIds"];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** The skipped-run rows this process wrote for an agent between two moments; remembered for clean-up. */
async function skippedRuns(agent: string, note: string, from: Date, to: Date): Promise<string[]> {
  const { data, error } = await svc()
    .from("agent_runs")
    .select("id")
    .eq("agent", agent)
    .eq("status", "skipped")
    .eq("summary->>note", note)
    .gte("started_at", from.toISOString())
    .lte("started_at", to.toISOString());
  expect(error).toBeNull();
  const ids = (data ?? []).map((row) => row.id);
  agentRunIds.push(...ids);
  return ids;
}

/** Keep housekeeping's once-a-day pass (global demand decay and recounts) from running in the shared database. */
async function holdDailyHousekeeping(): Promise<void> {
  const now = new Date();
  const value = { date: now.toISOString().slice(0, 10), status: "done", at: now.toISOString() };
  const { error } = await svc().from("settings").upsert({ key: HOUSEKEEPING_DAY_KEY, value, updated_at: now.toISOString() }, { onConflict: "key" });
  expect(error).toBeNull();
}

/* ------------------------------------------------------------------------------------------------
 * Set-up and clean-up
 * ---------------------------------------------------------------------------------------------- */

beforeAll(async () => {
  configureFake({ latency: false });
  const db = svc();
  const before = await db.from("settings").select("value, updated_at").eq("key", HOUSEKEEPING_DAY_KEY).maybeSingle();
  housekeepingDayBefore = before.data ?? null;
  const agents = await db.from("agents").select("key, last_run_at, last_status, last_error").in("key", ["refresher", "explorer", "briefings", "digests", "housekeeping"]);
  agentsBefore = agents.data ?? [];
  await holdDailyHousekeeping();
  for (const label of ["a", "b", "c", "d", "e", "f"]) await createUser(label);
});

afterAll(async () => {
  configureFake();
  policyState.patch = null;
  authState.unreadable.clear();
  const db = svc();
  const ids = Object.values(users).map((u) => u.id);
  // Onboarding creates topics with this run's tag in their names.
  const onboarded = await db.from("topics").select("id").ilike("name", `%${word}%`);
  for (const row of onboarded.data ?? []) if (!topicIds.includes(row.id)) topicIds.push(row.id);

  await deleteJobs({ userIds: ids, dedupePrefix: PREFIX });
  for (const id of postIds) await db.from("jobs").delete().like("dedupe_key", `refresh:${id}:%`);
  for (const id of topicIds) await db.from("jobs").delete().eq("dedupe_key", `sweep:${id}`);
  for (const id of ids) await db.from("jobs").delete().like("dedupe_key", `email:%:${id}:%`);
  if (agentRunIds.length > 0) await db.from("agent_runs").delete().in("id", agentRunIds);
  for (const agent of agentsBefore) {
    await db.from("agents").update({ last_run_at: agent.last_run_at, last_status: agent.last_status, last_error: agent.last_error }).eq("key", agent.key);
  }
  if (housekeepingDayBefore) {
    await db.from("settings").update({ value: housekeepingDayBefore.value ?? {}, updated_at: housekeepingDayBefore.updated_at }).eq("key", HOUSEKEEPING_DAY_KEY);
  } else {
    await db.from("settings").delete().eq("key", HOUSEKEEPING_DAY_KEY);
  }
  if (settingsToDelete.length > 0) await db.from("settings").delete().in("key", settingsToDelete);
  await db.from("rate_limits").delete().eq("bucket", `it-sys-${suffix}`);
  if (ids.length > 0) await db.from("provider_calls").delete().in("user_id", ids);

  if (creatorIds.length > 0) await db.from("creators").delete().in("id", creatorIds);
  if (topicIds.length > 0) await db.from("topics").delete().in("id", topicIds);

  const addresses = Object.values(users).map((u) => u.email);
  const messageIds: string[] = [];
  for (const address of addresses) messageIds.push(...(await mailsTo(address)).map((m) => m.ID));
  if (messageIds.length > 0) {
    await fetch(`${MAILPIT}/api/v1/messages`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ IDs: messageIds }) });
  }
  if (addresses.length > 0) await db.from("email_log").delete().in("to_email", addresses);
  for (const id of ids) await db.auth.admin.deleteUser(id);
});

/* ------------------------------------------------------------------------------------------------
 * 1. agent.tick
 * ---------------------------------------------------------------------------------------------- */

describe("agent.tick", () => {
  it("records each run in agent_runs", async () => {
    await holdDailyHousekeeping();
    const policy = await getPolicy({ fresh: true });
    const outcome = await runAgentTick("housekeeping", ctxFor(policy));
    expect(outcome.agentRunId).toBeTruthy();
    agentRunIds.push(outcome.agentRunId as string);
    expect(["ok", "empty"]).toContain(outcome.status);
    expect(outcome.summary.daily).toBe("already done today");

    const row = await svc().from("agent_runs").select("agent, status, summary, finished_at, error").eq("id", outcome.agentRunId as string).single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({ agent: "housekeeping", status: outcome.status, error: null });
    expect(row.data?.finished_at).not.toBeNull();
    expect(row.data?.summary).toMatchObject({ daily: "already done today" });
  });

  it("does nothing for a paid agent while paid background work is paused; unpaid agents still run", async () => {
    await holdDailyHousekeeping();
    const base = await getPolicy({ fresh: true });
    const paused: Policy = { ...base, pauses: { ...base.pauses, allPaidBackground: true } };
    const jobsBefore = await svc().from("jobs").select("id", { count: "exact", head: true }).eq("kind", "post.refresh").gte("created_at", startedAt.toISOString());

    const from = new Date();
    const refresher = await runAgentTick("refresher", ctxFor(paused));
    expect(refresher).toMatchObject({ status: "skipped", agentRunId: null, summary: { note: "paid background work is paused" } });
    const skipped = await skippedRuns("refresher", "paid background work is paused", from, new Date());
    expect(skipped.length).toBe(1);
    const jobsAfter = await svc().from("jobs").select("id", { count: "exact", head: true }).eq("kind", "post.refresh").gte("created_at", startedAt.toISOString());
    expect(jobsAfter.count).toBe(jobsBefore.count);

    const housekeeping = await runAgentTick("housekeeping", ctxFor(paused));
    expect(housekeeping.status).not.toBe("skipped");
    agentRunIds.push(housekeeping.agentRunId as string);

    const allPaused: Policy = { ...base, pauses: { ...base.pauses, allBackground: true } };
    const from2 = new Date();
    expect((await runAgentTick("housekeeping", ctxFor(allPaused))).status).toBe("skipped");
    expect(await skippedRuns("housekeeping", "all background work is paused", from2, new Date())).toHaveLength(1);
  });

  it("fails an unknown agent at once, without retrying", async () => {
    const jobId = await enqueue("agent.tick", { agent: `nope_${suffix}` }, { dedupeKey: `${PREFIX}unknown`, background: true, paid: false, maxAttempts: 3 });
    const result = await drainJobs({ dedupePrefix: `${PREFIX}unknown` });
    expect(result).toMatchObject({ ran: 1, failed: 1, retried: 0 });
    const job = await svc().from("jobs").select("status, attempts, error").eq("id", jobId).single();
    expect(job.data).toMatchObject({ status: "failed", attempts: 1 });
    expect(job.data?.error).toContain("Unknown system agent");
  });
});

/* ------------------------------------------------------------------------------------------------
 * 2. Metrics Refresher
 * ---------------------------------------------------------------------------------------------- */

describe("metrics refresher", () => {
  const now = new Date();
  const firstLook = new Date(now.getTime() - 4 * HOUR);
  const ids: Record<string, string> = {};
  const platformIds: Record<string, string> = {};

  beforeAll(async () => {
    const policy = await getPolicy({ fresh: true });
    const watchedHandle = `${tag}rw`;
    const otherHandle = `${tag}ro`;
    const plan: Record<string, { hoursAgo: number; handle: string; classification: string; score: number }> = {
      saved: { hoursAgo: 70, handle: otherHandle, classification: "high_performer", score: 10 },
      emerging: { hoursAgo: 20, handle: otherHandle, classification: "emerging", score: 20 },
      proven: { hoursAgo: 50, handle: otherHandle, classification: "verified_outlier", score: 30 },
      watched: { hoursAgo: 80, handle: watchedHandle, classification: "high_performer", score: 40 },
      rest: { hoursAgo: 85, handle: otherHandle, classification: "high_performer", score: 90 },
      low: { hoursAgo: 30, handle: otherHandle, classification: "unqualified", score: 95 },
      missing: { hoursAgo: 22, handle: otherHandle, classification: "emerging", score: 15 },
    };
    let low = 11;
    for (const [key, p] of Object.entries(plan)) platformIds[key] = snowflake(new Date(now.getTime() - p.hoursAgo * HOUR), low++);

    // First look, four hours ago: the library stores the posts through its own ingestion gate.
    configureFake({ latency: false, now: () => firstLook });
    try {
      const response = await fetchPosts(
        { origin: "system" },
        {
          model: policy.models.search,
          today: firstLook.toISOString().slice(0, 10),
          posts: Object.entries(plan).map(([key, p]) => ({ id: platformIds[key], url: `https://x.com/${p.handle}/status/${platformIds[key]}`, handle: p.handle })),
          maxTurns: 3,
        },
      );
      const ingested = await ingestOutcome({ outcome: response.data, callId: response.callId, source: "thread", discoveredVia: "test", policy, now: firstLook });
      expect(ingested.posts.length).toBe(Object.keys(plan).length);
      for (const post of ingested.posts) {
        const key = Object.keys(platformIds).find((k) => platformIds[k] === post.platformPostId) as string;
        ids[key] = post.id;
        postIds.push(post.id);
        if (!creatorIds.includes(post.creatorId)) creatorIds.push(post.creatorId);
      }
    } finally {
      configureFake({ latency: false });
    }

    // Classes as the qualification engine would have left them (fixture).
    for (const [key, p] of Object.entries(plan)) {
      const { error } = await svc()
        .from("posts")
        .update({ classification: p.classification, performance_score: p.score, assessment: { flags: { typicalForAccount: false, belowAccountUsual: false } } })
        .eq("id", ids[key]);
      expect(error).toBeNull();
    }
    const topicId = await createTopic("refresh-main");
    const otherTopic = await createTopic("refresh-other");
    await svc().from("post_topics").insert([
      { post_id: ids.emerging, topic_id: topicId, relevance: 0.9 },
      { post_id: ids.emerging, topic_id: otherTopic, relevance: 0.7 },
    ]);
    await svc().from("saved_items").insert({ user_id: users.a.id, kind: "post", post_id: ids.saved });
    const watchlist = await svc().from("watchlists").insert({ user_id: users.a.id, name: `Watch ${suffix}` }).select("id").single();
    const watchedCreator = await svc().from("creators").select("id").eq("handle_lower", watchedHandle.toLowerCase()).single();
    await svc().from("watchlist_items").insert({ watchlist_id: watchlist.data?.id as string, user_id: users.a.id, kind: "creator", creator_id: watchedCreator.data?.id as string });
  });

  it("chooses saved, young Emerging, young proven, watched, then the rest — never Low reach", async () => {
    const policy = await getPolicy({ fresh: true });
    const chosen = await selectRefreshPosts({ policy, now }, { postIds: Object.values(ids) });
    expect(chosen.map((p) => p.id)).toEqual([ids.saved, ids.emerging, ids.missing, ids.proven, ids.watched, ids.rest]);
  });

  it("records a second observation and classifies the post again", async () => {
    const before = await svc().from("posts").select("id, observation_count, evidence, metrics_observed_at, assessed_at").in("id", [ids.emerging, ids.proven]);
    expect(before.data?.every((p) => p.observation_count === 1 && p.evidence === "provider_reported" && p.assessed_at === null)).toBe(true);

    const jobs = await enqueueRefreshJobs([ids.emerging, ids.proven], now);
    expect(jobs).toBe(1);
    const mine = new Set(postIds);
    const drained = await drainJobs({ match: (job) => job.kind === "post.refresh" && payloadIds(job.payload).length > 0 && payloadIds(job.payload).every((id) => mine.has(id)) });
    expect(drained).toMatchObject({ done: 1, failed: 0 });

    const job = await svc().from("jobs").select("result").like("dedupe_key", `refresh:${ids.emerging}:2:%`).order("created_at", { ascending: false }).limit(1).single();
    expect(job.data?.result).toMatchObject({ requested: 2, observed: 2, upgraded: 2, notReturned: 0, reassessed: 2 });

    const after = await svc().from("posts").select("id, observation_count, evidence, metrics_observed_at, assessed_at, classification").in("id", [ids.emerging, ids.proven]);
    for (const post of after.data ?? []) {
      expect(post.observation_count).toBe(2);
      expect(post.evidence).toBe("corroborated");
      expect(new Date(post.metrics_observed_at as string).getTime()).toBeGreaterThan(firstLook.getTime());
      expect(post.assessed_at).not.toBeNull();
      expect(post.classification).not.toBeNull();
    }
  });

  it("leaves a post the provider did not return exactly as it was", async () => {
    const policy = await getPolicy({ fresh: true });
    const columns = "views, likes, observation_count, metrics_observed_at, evidence, classification, status, assessed_at, performance_score";
    const before = await svc().from("posts").select(columns).eq("id", ids.missing).single();
    // The provider's clock is set to just after the post appeared: it cannot return it yet.
    const published = new Date(now.getTime() - 22 * HOUR);
    configureFake({ latency: false, now: () => new Date(published.getTime() + 5 * 60_000) });
    try {
      const result = await refreshPosts([ids.missing], { policy, now });
      expect(result).toMatchObject({ requested: 1, observed: 0, notReturned: 1, upgraded: 0, reassessed: 0 });
    } finally {
      configureFake({ latency: false });
    }
    const after = await svc().from("posts").select(columns).eq("id", ids.missing).single();
    expect(after.data).toEqual(before.data);
  });

  it("skips posts another refresh read minutes ago, without asking the provider", async () => {
    const policy = await getPolicy({ fresh: true });
    const jobId = randomUUID();
    const result = await refreshPosts([ids.emerging, ids.proven], { policy, now: new Date(), jobId });
    expect(result).toMatchObject({ requested: 2, skippedRecent: 2, observed: 0, costUsd: 0 });
    const calls = await svc().from("provider_calls").select("id").eq("job_id", jobId);
    expect(calls.data).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 3. Topic Explorer
 * ---------------------------------------------------------------------------------------------- */

describe("topic explorer", () => {
  it("activates followed candidates regardless of budget, the rest within the daily budget, never identifying names", async () => {
    const budgetKey = `it_explorer_${suffix}`;
    settingsToDelete.push(budgetKey);
    const recent = new Date().toISOString();
    const parent = await createTopic("ex-parent", { demand_score: 10 });
    const parent2 = await createTopic("ex-parent2", { demand_score: 2 });
    const followed = await createTopic("ex-followed", { status: "candidate", origin: "user_demand" });
    const followedRefused = await createTopic("ex-followed-handle", { status: "candidate", origin: "user_demand", name: `Growth with @h${suffix}` });
    const researched = await createTopic("ex-researched", { status: "candidate", origin: "user_demand", research_count: 1, last_demand_at: recent, demand_score: 1 });
    const d1 = await createTopic("ex-d1", { status: "candidate", origin: "discovered" });
    const d2 = await createTopic("ex-d2", { status: "candidate", origin: "discovered" });
    const d3 = await createTopic("ex-d3", { status: "candidate", origin: "discovered" });
    const refused = await createTopic("ex-url", { status: "candidate", origin: "discovered", name: `News from site${suffix}.com` });
    await svc().from("user_topics").insert([
      { user_id: users.b.id, topic_id: followed, source: "manual" },
      { user_id: users.b.id, topic_id: followedRefused, source: "manual" },
    ]);
    await svc().from("topic_relations").insert([
      { topic_id: parent, related_topic_id: d1 },
      { topic_id: parent2, related_topic_id: d1 },
      { topic_id: parent, related_topic_id: d2 },
      { topic_id: parent2, related_topic_id: d3 },
      { topic_id: parent, related_topic_id: refused },
    ]);

    const base = await getPolicy({ fresh: true });
    const policy: Policy = { ...base, discovery: { ...base.discovery, maxNewTopicsPerDay: 2 } };
    const scope = { topicIds: [parent, parent2, followed, followedRefused, researched, d1, d2, d3, refused], budgetKey };
    const first = await explorerTick(ctxFor(policy), scope);
    expect(first.summary).toMatchObject({ followed: 1, researched: 1, discovered: 1, budget_left: 0 });

    const statuses = async () => {
      const rows = await svc().from("topics").select("id, status, demand_score").in("id", scope.topicIds);
      return new Map((rows.data ?? []).map((r) => [r.id, r]));
    };
    let now = await statuses();
    expect(now.get(followed)?.status).toBe("active");
    expect(now.get(researched)?.status).toBe("active");
    expect(now.get(d1)?.status).toBe("active"); // linked by two active topics
    expect(Number(now.get(d1)?.demand_score)).toBe(3); // 0.3 × the strongest parent's demand of 10
    expect(now.get(d2)?.status).toBe("candidate");
    expect(now.get(d3)?.status).toBe("candidate");
    expect(now.get(refused)?.status).toBe("candidate");
    expect(now.get(followedRefused)?.status).toBe("candidate");

    // The day's budget is spent: a second tick activates nothing more, however often it runs.
    const again = await explorerTick(ctxFor(policy), scope);
    expect(again.status).toBe("empty");
    const budget = await svc().from("settings").select("value").eq("key", budgetKey).single();
    expect(budget.data?.value).toMatchObject({ used: 2 });

    // A followed candidate is activated even with no budget at all.
    await svc().from("topics").update({ status: "candidate" }).eq("id", followed);
    const none: Policy = { ...base, discovery: { ...base.discovery, maxNewTopicsPerDay: 0 } };
    const third = await explorerTick(ctxFor(none), scope);
    expect(third.summary).toMatchObject({ followed: 1, researched: 0, discovered: 0 });
    now = await statuses();
    expect(now.get(followed)?.status).toBe("active");
    expect(now.get(refused)?.status).toBe("candidate");
  });
});

/* ------------------------------------------------------------------------------------------------
 * 4. Daily briefs
 * ---------------------------------------------------------------------------------------------- */

const briefTopics: { a: string; b: string } = { a: "", b: "" };
const findingsOf: { a: string[]; b: string[] } = { a: [], b: [] };

describe("daily briefs", () => {
  beforeAll(async () => {
    const now = new Date();
    briefTopics.a = await createTopic("brief-a");
    briefTopics.b = await createTopic("brief-b");
    await followTopic(users.a.id, briefTopics.a, "manual");
    await followTopic(users.b.id, briefTopics.b, "manual");
    const kinds: FindingKind[] = ["trend", "pattern", "pattern", "debate", "audience_voice"];
    for (const [i, kind] of kinds.entries()) {
      const saved = await upsertFinding(findingDraft(briefTopics.a, kind, `Alpha finding ${i}`, { score: 70 - i }), now);
      findingsOf.a.push(saved.id);
    }
    for (const [i, kind] of (["trend", "pattern", "standout_post"] as FindingKind[]).entries()) {
      const saved = await upsertFinding(findingDraft(briefTopics.b, kind, `Beta finding ${i}`, { score: 65 - i }), now);
      findingsOf.b.push(saved.id);
    }
    await svc().from("profiles").update({ focus: { summary: `Sells handmade ${MARKER} lamps to architects.` } }).eq("user_id", users.a.id);
    await svc().from("profiles").update({ focus: { summary: "Runs a small design studio." } }).eq("user_id", users.b.id);
    await svc().from("profiles").update({ last_seen_at: now.toISOString() }).in("user_id", [users.a.id, users.b.id, users.c.id]);
  });

  it("writes briefs only for recently active customers who follow topics", async () => {
    const policy = await getPolicy({ fresh: true });
    const ticked = await briefingsTick(ctxFor(policy), { userIds: [users.a.id, users.b.id, users.c.id] });
    expect(ticked.summary).toMatchObject({ customers: 2, queued: 2 });
    expect(await requestBrief(users.c.id, new Date())).toEqual({ queued: false, reason: "no_topics" });

    const drained = await drainJobs({ userIds: [users.a.id, users.b.id, users.c.id], kinds: ["brief.generate"] });
    expect(drained).toMatchObject({ done: 2, failed: 0 });

    const today = new Date().toISOString().slice(0, 10);
    const rows = await svc().from("daily_briefs").select("user_id, status, content, finding_ids").in("user_id", [users.a.id, users.b.id, users.c.id]).eq("brief_date", today);
    expect(rows.data?.map((r) => r.user_id).sort()).toEqual([users.a.id, users.b.id].sort());

    const a = rows.data?.find((r) => r.user_id === users.a.id);
    expect(a?.status).toBe("ready");
    const content = DailyBriefContentSchema.parse(a?.content);
    expect(content.know.length).toBeGreaterThan(0);
    const referenced = [...content.know.map((k) => k.finding_id), ...content.create.flatMap((c) => c.finding_ids)];
    expect(referenced.every((id) => findingsOf.a.includes(id))).toBe(true);
    expect((a?.finding_ids ?? []).every((id) => findingsOf.a.includes(id))).toBe(true);

    const b = rows.data?.find((r) => r.user_id === users.b.id);
    const bContent = DailyBriefContentSchema.parse(b?.content);
    expect([...bContent.know.map((k) => k.finding_id), ...bContent.create.flatMap((c) => c.finding_ids)].every((id) => findingsOf.b.includes(id))).toBe(true);
    expect(JSON.stringify(b?.content)).not.toContain(MARKER);
    expect(JSON.stringify(b?.content)).not.toContain("lamps");
  });

  it("writes nothing for a customer without topics", async () => {
    const policy = await getPolicy({ fresh: true });
    const today = new Date().toISOString().slice(0, 10);
    expect(await writeBriefFor(users.c.id, today, { policy, now: new Date() })).toMatchObject({ status: "empty", reason: "no_topics" });
    const rows = await svc().from("daily_briefs").select("id").eq("user_id", users.c.id);
    expect(rows.data).toEqual([]);
  });

  it("does not ask the provider again for a brief that exists", async () => {
    const policy = await getPolicy({ fresh: true });
    const today = new Date().toISOString().slice(0, 10);
    expect(await writeBriefFor(users.a.id, today, { policy, now: new Date() })).toMatchObject({ status: "exists" });
    expect(await requestBrief(users.a.id, new Date())).toEqual({ queued: false, reason: "exists" });
    const calls = await svc().from("provider_calls").select("id").eq("user_id", users.a.id).eq("operation", "brief");
    expect(calls.data?.length).toBe(1);
  });

  it("does not let customers who cannot be briefed use up a tick's limit", async () => {
    const policy = await getPolicy({ fresh: true });
    const thin = await createUser("g");
    const ready = await createUser("h");
    const thinTopic = await createTopic("brief-thin");
    await followTopic(thin.id, thinTopic, "manual");
    await followTopic(ready.id, briefTopics.a, "manual");
    const seen = Date.now();
    // The customer with too few findings was seen last, so the tick looks at them first.
    await svc().from("profiles").update({ last_seen_at: new Date(seen).toISOString() }).eq("user_id", thin.id);
    await svc().from("profiles").update({ last_seen_at: new Date(seen - 60_000).toISOString() }).eq("user_id", ready.id);

    const ticked = await briefingsTick(ctxFor(policy), { userIds: [thin.id, ready.id], maxQueued: 1 });
    expect(ticked.summary).toMatchObject({ customers: 2, checked: 2, queued: 1, not_queued_not_enough_findings: 1 });
    const queued = await svc().from("jobs").select("user_id").eq("kind", "brief.generate").in("user_id", [thin.id, ready.id]);
    expect(queued.data?.map((j) => j.user_id)).toEqual([ready.id]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 5. Research-finished emails
 * ---------------------------------------------------------------------------------------------- */

describe("email.send: research finished", () => {
  const runs: Record<string, string> = {};
  let sessionId = "";

  beforeAll(async () => {
    const db = svc();
    const session = await db.from("research_sessions").insert({ user_id: users.a.id, title: `Hooks research ${suffix}` }).select("id").single();
    sessionId = session.data?.id as string;
    const report = {
      version: 1,
      headline: `Fix-first hooks are winning ${suffix}`,
      answer: "Short answer.",
      confidence: "moderate",
      key_findings: [
        { title: "Lead with the fix", detail: "d", evidence: [] },
        { title: "Keep it short", detail: "d", evidence: [] },
      ],
      patterns: [],
      trends: [],
      audience: [],
      debates: [],
      opportunities: [],
      creators: [],
      limitations: [],
      followups: [],
      evidence: [],
      window: { from: "2026-12-01", to: "2026-12-09" },
      generated_at: new Date().toISOString(),
    };
    const make = async (key: string, userId: string, over: { viewed_at?: string } = {}) => {
      const row = await db
        .from("research_runs")
        .insert({ session_id: userId === users.a.id ? sessionId : null, user_id: userId, origin: "user", question: `private question ${MARKER}`, status: "complete", phase: "done", notify_on_complete: true, report, completed_at: new Date().toISOString(), ...over })
        .select("id")
        .single();
      runs[key] = row.data?.id as string;
    };
    await make("fresh", users.a.id);
    await make("viewed", users.a.id, { viewed_at: new Date().toISOString() });
    await make("prefOff", users.b.id);
    await make("unsubscribed", users.d.id);
    await make("foreign", users.a.id);
    await db.from("email_preferences").update({ research_complete: false }).eq("user_id", users.b.id);
    await db.from("email_preferences").update({ unsubscribed_all: true }).eq("user_id", users.d.id);
  });

  it("sends once for an unviewed finished run, even with two jobs at once, and never otherwise", async () => {
    const send = (key: string, userId: string, runId: string) =>
      enqueue("email.send", { template: "researchComplete", userId, to: null, data: { runId } }, { dedupeKey: `${PREFIX}rc-${key}`, paid: false, background: true, userId });
    await send("fresh-1", users.a.id, runs.fresh);
    await send("fresh-2", users.a.id, runs.fresh);
    await send("viewed", users.a.id, runs.viewed);
    await send("pref-off", users.b.id, runs.prefOff);
    await send("unsubscribed", users.d.id, runs.unsubscribed);
    await send("foreign", users.b.id, runs.foreign);
    const drained = await drainJobs({ dedupePrefix: `${PREFIX}rc-`, concurrency: 4 });
    expect(drained).toMatchObject({ ran: 6, done: 6, failed: 0 });

    expect(await sentEmails(users.a.id, "research_complete", `email:research:${runs.fresh}`)).toBe(1);
    expect(await sentEmails(users.a.id, "research_complete", `email:research:${runs.viewed}`)).toBe(0);
    expect(await sentEmails(users.a.id, "research_complete", `email:research:${runs.foreign}`)).toBe(0);
    expect(await sentEmails(users.b.id, "research_complete")).toBe(0);
    expect(await sentEmails(users.d.id, "research_complete")).toBe(0);

    const rows = await svc().from("research_runs").select("id, notified_at").in("id", Object.values(runs));
    const notified = new Map((rows.data ?? []).map((r) => [r.id, r.notified_at]));
    expect(notified.get(runs.fresh)).not.toBeNull();
    for (const key of ["viewed", "prefOff", "unsubscribed", "foreign"]) expect(notified.get(runs[key])).toBeNull();

    const mails = (await mailsTo(users.a.email)).filter((m) => m.Subject.includes("Your research is ready"));
    expect(mails).toHaveLength(1);
    const text = await mailText(mails[0].ID);
    expect(text).toContain(`/research/${sessionId}`);
    expect(text).toContain("Lead with the fix");
    expect(text).not.toContain(MARKER);
    expect(await mailsTo(users.b.email)).toHaveLength(0);
    expect(await mailsTo(users.d.email)).toHaveLength(0);
  });

  it("refuses an unknown template for good", async () => {
    const policy = await getPolicy({ fresh: true });
    await expect(sendNotification({ template: "welcomeBack", userId: users.a.id, to: null, data: {} }, { policy, now: new Date() })).rejects.toMatchObject({ code: "unknown_template", retryable: false });
  });
});

/* ------------------------------------------------------------------------------------------------
 * 6. Digests and content alerts
 * ---------------------------------------------------------------------------------------------- */

describe("digests and content alerts", () => {
  it("queues digests only in the configured hour and only for customers who opted in", async () => {
    await svc().from("email_preferences").update({ digest: "daily" }).eq("user_id", users.a.id);
    await svc().from("email_preferences").update({ digest: "off" }).eq("user_id", users.e.id);
    const base = await getPolicy({ fresh: true });
    const now = new Date();
    const hour = now.getUTCHours();
    const scope = { userIds: [users.a.id, users.e.id] };

    expect(await queueDigests({ policy: { ...base, email: { ...base.email, digestHourUtc: (hour + 1) % 24 } }, now }, scope)).toBe(0);
    expect(await queueDigests({ policy: { ...base, email: { ...base.email, digestHourUtc: hour } }, now }, scope)).toBe(1);
    const date = now.toISOString().slice(0, 10);
    const queued = await svc().from("jobs").select("user_id, payload").eq("kind", "email.send").like("dedupe_key", `email:digest:%:${date}`).in("user_id", scope.userIds);
    expect(queued.data?.map((j) => j.user_id)).toEqual([users.a.id]);

    const drained = await drainJobs({ dedupePrefix: `email:digest:${users.a.id}:` });
    expect(drained).toMatchObject({ done: 1, failed: 0 });
    expect(await sentEmails(users.a.id, "digest", `email:digest:${users.a.id}:${date}`)).toBe(1);
    const prefs = await svc().from("email_preferences").select("last_digest_at").eq("user_id", users.a.id).single();
    expect(prefs.data?.last_digest_at).not.toBeNull();
    const mails = (await mailsTo(users.a.email)).filter((m) => m.Subject.startsWith("Your daily brief"));
    expect(mails).toHaveLength(1);
    expect(await mailText(mails[0].ID)).not.toContain(MARKER);

    // The same hour again: nothing more is queued.
    expect(await queueDigests({ policy: { ...base, email: { ...base.email, digestHourUtc: hour } }, now }, scope)).toBe(0);
  });

  it("sends no digest when nothing is new since the last one", async () => {
    const policy = await getPolicy({ fresh: true });
    const tomorrow = new Date(Date.now() + DAY);
    const result = await sendNotification(
      { template: "digest", userId: users.a.id, to: null, data: { date: tomorrow.toISOString().slice(0, 10), period: "daily" } },
      { policy, now: tomorrow },
    );
    expect(result).toEqual({ status: "skipped", template: "digest", reason: "nothing_new" });
    const off = await sendNotification({ template: "digest", userId: users.e.id, to: null, data: { date: tomorrow.toISOString().slice(0, 10), period: "daily" } }, { policy, now: tomorrow });
    expect(off).toMatchObject({ status: "skipped", reason: "preferences" });
  });

  it("alerts about a strong new finding, at most the daily limit", async () => {
    await svc().from("email_preferences").update({ content_alerts: true }).eq("user_id", users.a.id);
    const now = new Date();
    const strong = await upsertFinding(findingDraft(briefTopics.a, "pattern", "Gamma strong finding", { evidenceLevel: "demonstrated", score: 92 }), now);
    await upsertFinding(findingDraft(briefTopics.a, "trend", "Gamma second finding", { evidenceLevel: "demonstrated", score: 88 }), now);
    findingsOf.a.push(strong.id);
    const base = await getPolicy({ fresh: true });
    const policy: Policy = { ...base, email: { ...base.email, alertsPerDay: 1 } };

    expect(await queueAlerts({ policy, now }, { userIds: [users.a.id] })).toBe(1);
    const drained = await drainJobs({ match: (job) => job.kind === "email.send" && job.user_id === users.a.id && (job.dedupe_key ?? "").startsWith(`email:alert:${users.a.id}:`) });
    expect(drained).toMatchObject({ done: 1, failed: 0 });
    expect(await sentEmails(users.a.id, "content_alert", `email:alert:${users.a.id}:${strong.id}`)).toBe(1);
    expect((await mailsTo(users.a.email)).filter((m) => m.Subject.startsWith("Worth a look"))).toHaveLength(1);

    // The day's limit is reached: nothing more is queued.
    expect(await queueAlerts({ policy, now: new Date() }, { userIds: [users.a.id] })).toBe(0);
  });

  it("alerts a customer who follows a topic that was later merged into the finding's topic", async () => {
    const user = await createUser("m");
    const target = await createTopic("alert-target");
    const merged = await createTopic("alert-merged", { status: "merged" });
    expect((await svc().from("topics").update({ merged_into: target }).eq("id", merged)).error).toBeNull();
    expect((await svc().from("user_topics").insert({ user_id: user.id, topic_id: merged, source: "manual" })).error).toBeNull();
    await svc().from("email_preferences").update({ content_alerts: true }).eq("user_id", user.id);
    const strong = await upsertFinding(findingDraft(target, "pattern", "Merged strong finding", { evidenceLevel: "demonstrated", score: 93 }), new Date());
    const base = await getPolicy({ fresh: true });
    const policy: Policy = { ...base, email: { ...base.email, alertsPerDay: 1 } };

    expect(await queueAlerts({ policy, now: new Date() }, { userIds: [user.id] })).toBe(1);
    const drained = await drainJobs({ match: (job) => job.kind === "email.send" && job.user_id === user.id && (job.dedupe_key ?? "").startsWith(`email:alert:${user.id}:`) });
    expect(drained).toMatchObject({ done: 1, failed: 0 });
    expect(await sentEmails(user.id, "content_alert", `email:alert:${user.id}:${strong.id}`)).toBe(1);
  });

  it("catches up later the same day when no tick ran in the digest hour, once", async () => {
    const user = users.f;
    await svc().from("email_preferences").update({ digest: "daily", last_digest_at: null }).eq("user_id", user.id);
    const dayKey = `it_digest_day_${suffix}`;
    settingsToDelete.push(dayKey, `${dayKey}x`);
    const base = await getPolicy({ fresh: true });
    const today = new Date().toISOString().slice(0, 10);
    const noon = new Date(`${today}T12:30:00.000Z`);
    const policy: Policy = { ...base, email: { ...base.email, digestHourUtc: 11 } };

    const late = await digestsTick(ctxFor(policy, noon), { userIds: [user.id], dayKey });
    expect(late.summary).toMatchObject({ digests: 1, digest_pass: "catch_up" });
    const again = await digestsTick(ctxFor(policy, new Date(noon.getTime() + HOUR)), { userIds: [user.id], dayKey });
    expect(again.summary).toMatchObject({ digests: 0, digest_pass: "not_due" });
    // Before the digest hour nothing is due, caught up or not.
    const early = await digestsTick(ctxFor({ ...policy, email: { ...policy.email, digestHourUtc: 13 } }, noon), { userIds: [user.id], dayKey: `${dayKey}x` });
    expect(early.summary).toMatchObject({ digests: 0, digest_pass: "not_due" });
    const queued = await svc().from("jobs").select("id").eq("kind", "email.send").eq("dedupe_key", `email:digest:${user.id}:${today}`);
    expect(queued.data).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 7. Onboarding
 * ---------------------------------------------------------------------------------------------- */

describe("onboarding", () => {
  const text = [
    `Zebra${word} gardening`,
    `Quokka${word} pottery`,
    `Narwhal${word} baking`,
    `Otter${word} knitting`,
    `Lemur${word} sailing`,
    `Ibis${word} chess, plus our private client note ${MARKER}`,
  ].join("; ");

  it("turns the text into followed topics, keeps the words private and is idempotent", async () => {
    const user = users.e;
    const run = async () => {
      await enqueue("topics.resolve", { userId: user.id, text }, { dedupeKey: `topics:${user.id}`, priority: PRIORITY.onboarding, userId: user.id });
      return drainJobs({ userIds: [user.id], kinds: ["topics.resolve"] });
    };
    expect(await run()).toMatchObject({ done: 1, failed: 0 });
    // The finished job keeps no copy of the customer's words.
    const finished = await svc().from("jobs").select("payload").eq("kind", "topics.resolve").eq("user_id", user.id);
    expect(finished.data?.length).toBeGreaterThan(0);
    for (const row of finished.data ?? []) expect(JSON.stringify(row.payload)).not.toContain(MARKER);

    const follows = await svc().from("user_topics").select("topic_id, source, topics(name, status, origin)").eq("user_id", user.id);
    expect(follows.data).toHaveLength(5);
    for (const row of follows.data ?? []) {
      expect(row.source).toBe("onboarding");
      expect(row.topics).toMatchObject({ status: "active" });
      expect(row.topics?.name.toLowerCase()).toContain(word);
    }
    const followedIds = (follows.data ?? []).map((r) => r.topic_id);

    const profile = await svc().from("profiles").select("business_context, focus, onboarding_status").eq("user_id", user.id).single();
    expect(profile.data?.onboarding_status).toBe("completed");
    expect(profile.data?.business_context).toContain(MARKER);
    expect(profile.data?.focus).toMatchObject({ summary: expect.stringContaining("Follows") });

    const sweeps = await svc().from("jobs").select("id, payload").eq("kind", "sweep.start").in("dedupe_key", followedIds.map((id) => `sweep:${id}`));
    const sweepCount = sweeps.data?.length ?? 0;
    expect(sweepCount).toBeGreaterThan(0);
    expect(sweepCount).toBeLessThanOrEqual(3);

    // Again with the same words: nothing is resolved, followed or queued twice.
    expect(await run()).toMatchObject({ done: 1, failed: 0 });
    const job = await svc().from("jobs").select("result").eq("kind", "topics.resolve").eq("user_id", user.id).order("created_at", { ascending: false }).limit(1).single();
    expect(job.data?.result).toMatchObject({ status: "already_done" });
    expect((await svc().from("user_topics").select("topic_id").eq("user_id", user.id)).data).toHaveLength(5);
    const sweepsAgain = await svc().from("jobs").select("id").eq("kind", "sweep.start").in("dedupe_key", followedIds.map((id) => `sweep:${id}`));
    expect(sweepsAgain.data?.length).toBe(sweepCount);
    const calls = await svc().from("provider_calls").select("id").eq("user_id", user.id).eq("operation", "topics");
    expect(calls.data).toHaveLength(1);

    // The customer's own words appear in no shared table.
    const since = startedAt.toISOString();
    const shared = await Promise.all([
      svc().from("topics").select("name, description, aliases, guidance").gte("updated_at", since).limit(5000),
      svc().from("system_events").select("message, detail").gte("created_at", since).limit(5000),
      svc().from("provider_calls").select("error_message, tool_calls, fingerprint").gte("created_at", since).limit(5000),
      svc().from("agent_runs").select("summary, error").gte("started_at", since).limit(5000),
      svc().from("jobs").select("result, error").gte("updated_at", since).limit(5000),
      svc().from("findings").select("title, summary, body").gte("last_confirmed_at", since).limit(5000),
      svc().from("search_ledger").select("params").gte("last_run_at", since).limit(5000),
    ]);
    for (const result of shared) {
      expect(result.error).toBeNull();
      expect(JSON.stringify(result.data)).not.toContain(MARKER);
    }
  });

  it("asks nothing for empty or reference-only text and never leaves the customer stuck", async () => {
    const policy = await getPolicy({ fresh: true });
    const result = await resolveOnboarding(users.f.id, "https://example.com/about-us", { policy, now: new Date() });
    expect(result).toMatchObject({ status: "skipped", reason: "only_references", topicsFollowed: 0 });
    const profile = await svc().from("profiles").select("onboarding_status, business_context").eq("user_id", users.f.id).single();
    expect(profile.data).toMatchObject({ onboarding_status: "skipped", business_context: null });
    const calls = await svc().from("provider_calls").select("id").eq("user_id", users.f.id);
    expect(calls.data).toEqual([]);
  });

  it("a description added later keeps the onboarding answer and stays within the follow limit", async () => {
    const policy = await getPolicy({ fresh: true });
    const user = await createUser("addlater");
    await svc().from("profiles").update({ onboarding_status: "completed", business_context: "The original onboarding answer" }).eq("user_id", user.id);
    for (let i = 0; i < 10; i++) {
      const topicId = await createTopic(`addlater${i}`);
      topicIds.push(topicId);
      await followTopic(user.id, topicId, "manual");
    }
    const result = await resolveOnboarding(user.id, text, { policy, now: new Date(), source: "add_topic" });
    expect(result).toMatchObject({ status: "completed" });
    const follows = await svc().from("user_topics").select("topic_id").eq("user_id", user.id);
    expect(follows.data).toHaveLength(12);
    const profile = await svc().from("profiles").select("onboarding_status, business_context").eq("user_id", user.id).single();
    expect(profile.data).toMatchObject({ onboarding_status: "completed", business_context: "The original onboarding answer" });

    // At the limit, a further description follows nothing and asks the model nothing.
    const before = (await svc().from("provider_calls").select("id").eq("user_id", user.id)).data?.length ?? 0;
    expect(await resolveOnboarding(user.id, text, { policy, now: new Date(), source: "add_topic" })).toMatchObject({ status: "skipped", reason: "follow_limit" });
    expect((await svc().from("provider_calls").select("id").eq("user_id", user.id)).data?.length ?? 0).toBe(before);
    expect((await svc().from("user_topics").select("topic_id").eq("user_id", user.id)).data).toHaveLength(12);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 7b. The auth server cannot be read
 * ---------------------------------------------------------------------------------------------- */

describe("when the auth server cannot be read", () => {
  it("tries again instead of treating the customer as gone", async () => {
    const policy = await getPolicy({ fresh: true });
    const user = await createUser("o");
    const run = await svc()
      .from("research_runs")
      .insert({ user_id: user.id, origin: "user", question: "A question", status: "complete", phase: "done", notify_on_complete: true, completed_at: new Date().toISOString() })
      .select("id")
      .single();
    expect(run.error).toBeNull();
    const profileStatus = async () => (await svc().from("profiles").select("onboarding_status").eq("user_id", user.id).single()).data?.onboarding_status;

    authState.unreadable.add(user.id);
    try {
      // The research-finished email is retried, not dropped, and the run is not marked as told.
      await expect(sendNotification({ template: "researchComplete", userId: user.id, to: null, data: { runId: run.data?.id } }, { policy, now: new Date() })).rejects.toMatchObject({
        code: "account_unavailable",
        retryable: true,
      });
      expect((await svc().from("research_runs").select("notified_at").eq("id", run.data?.id as string).single()).data?.notified_at).toBeNull();

      // Onboarding is retried; on its last attempt the customer is let through rather than left waiting.
      await expect(resolveOnboarding(user.id, "Indoor gardening for beginners", { policy, now: new Date() })).rejects.toMatchObject({ code: "account_unavailable", retryable: true });
      expect(await profileStatus()).toBe("pending");
      expect(await resolveOnboarding(user.id, "Indoor gardening for beginners", { policy, now: new Date(), isLastAttempt: true })).toMatchObject({ status: "skipped", reason: "account_unavailable" });
      expect(await profileStatus()).toBe("skipped");

      // The brief is retried too, before anything is paid for.
      await expect(writeBriefFor(user.id, new Date().toISOString().slice(0, 10), { policy, now: new Date() })).rejects.toMatchObject({ code: "account_unavailable", retryable: true });
      expect((await svc().from("provider_calls").select("id").eq("user_id", user.id)).data).toEqual([]);
    } finally {
      authState.unreadable.delete(user.id);
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * 8. Housekeeping
 * ---------------------------------------------------------------------------------------------- */

describe("housekeeping", () => {
  it("runs twice without changing anything the second time", async () => {
    const db = svc();
    const now = new Date();
    const topic = await createTopic("hk", { is_public: true });
    const expired = await upsertFinding(findingDraft(topic, "trend", "Delta expiring finding"), now);
    await db.from("findings").update({ valid_until: new Date(now.getTime() - HOUR).toISOString() }).eq("id", expired.id);
    const oldJob = await db
      .from("jobs")
      .insert({ kind: "agent.tick", payload: { agent: "housekeeping" }, status: "done", dedupe_key: `${PREFIX}old`, finished_at: new Date(now.getTime() - 20 * DAY).toISOString(), paid: false, background: true })
      .select("id")
      .single();
    const bucket = `it-sys-${suffix}`;
    await db.from("rate_limits").insert([
      { bucket, window_start: new Date(now.getTime() - 4 * DAY).toISOString(), count: 1 },
      { bucket, window_start: new Date(Math.floor(now.getTime() / HOUR) * HOUR).toISOString(), count: 1 },
    ]);
    const creator = await db.from("creators").insert({ handle: `${tag}hk`, is_public: true }).select("id").single();
    creatorIds.push(creator.data?.id as string);

    await holdDailyHousekeeping();
    const policy = await getPolicy({ fresh: true });
    const first = await runAgentTick("housekeeping", ctxFor(policy));
    agentRunIds.push(first.agentRunId as string);

    const snapshot = async () => {
      const [finding, job, limits, onboardingJobs, topicRow] = await Promise.all([
        db.from("findings").select("status, valid_until, last_confirmed_at").eq("id", expired.id).single(),
        db.from("jobs").select("id").eq("id", oldJob.data?.id as string),
        db.from("rate_limits").select("window_start, count").eq("bucket", bucket).order("window_start"),
        db.from("jobs").select("payload, status").eq("kind", "topics.resolve").eq("user_id", users.e.id).order("created_at"),
        db.from("topics").select("status, demand_score, post_count, qualified_post_count, is_public").eq("id", topic).single(),
      ]);
      return { finding: finding.data, job: job.data, limits: limits.data, onboardingJobs: onboardingJobs.data, topic: topicRow.data };
    };
    const afterFirst = await snapshot();
    expect(afterFirst.finding?.status).toBe("expired");
    expect(afterFirst.job).toEqual([]);
    // Finished onboarding jobs keep nothing of what the customer wrote.
    expect(afterFirst.onboardingJobs?.length).toBeGreaterThan(0);
    for (const job of afterFirst.onboardingJobs ?? []) expect(JSON.stringify(job.payload)).not.toContain(MARKER);
    // The four-day-old window is gone (by intel.purge_rate_limits, or by the fallback where the
    // database does not have it yet); the current one stays.
    expect(afterFirst.limits).toHaveLength(1);
    expect(Date.parse(afterFirst.limits?.[0]?.window_start ?? "")).toBeGreaterThan(now.getTime() - DAY);

    const second = await runAgentTick("housekeeping", ctxFor(policy));
    agentRunIds.push(second.agentRunId as string);
    expect(second.summary.daily).toBe("already done today");
    expect(await snapshot()).toEqual(afterFirst);
    expect(await scrubFinishedOnboardingJobs()).toBeGreaterThanOrEqual(0);

    // Public pages follow the substance rules, and a second pass changes nothing.
    const scope = { topicIds: [topic], creatorIds: [creator.data?.id as string] };
    expect(await maintainPublicPages(now, scope)).toEqual({ topics: { madePublic: 0, madePrivate: 1 }, creators: { madePublic: 0, madePrivate: 1 } });
    expect(await maintainPublicPages(now, scope)).toEqual({ topics: { madePublic: 0, madePrivate: 0 }, creators: { madePublic: 0, madePrivate: 0 } });
    expect(await refreshTouchedTopics(now, policy.sources.minRelevance, [topic])).toBe(1);
    const counted = await snapshot();
    expect(await refreshTouchedTopics(now, policy.sources.minRelevance, [topic])).toBe(1);
    expect(await snapshot()).toEqual(counted);
  });

  it("never keeps a creator page public while someone asked for its removal, however the request names the account", async () => {
    const db = svc();
    const handle = `${tag}rm`;
    const created = await db.from("creators").insert({ handle, is_public: false }).select("id").single();
    expect(created.error).toBeNull();
    const creatorId = created.data?.id as string;
    creatorIds.push(creatorId);
    const baseline = await db.from("creator_baselines").insert({ creator_id: creatorId, window_days: 30, sample_size: 12, reliability: "reliable" }).select("id").single();
    expect(baseline.error).toBeNull();
    expect((await db.from("creators").update({ latest_baseline_id: baseline.data?.id }).eq("id", creatorId)).error).toBeNull();
    expect((await db.from("creator_reports").insert({ creator_id: creatorId, handle, status: "complete", requested_via: "agent", completed_at: new Date().toISOString() })).error).toBeNull();
    const at = new Date(Date.now() - 3 * DAY);
    const posts = Array.from({ length: 8 }, (_, i) => {
      const id = snowflake(at, 900 + i);
      return { platform_post_id: id, creator_id: creatorId, url: `https://x.com/${handle}/status/${id}`, posted_at: at.toISOString(), views: 1000 + i, metrics_observed_at: new Date().toISOString(), observation_count: 1 };
    });
    expect((await db.from("posts").insert(posts)).error).toBeNull();

    // With substance and no request, the page becomes public …
    expect((await maintainPublicPages(new Date(), { creatorIds: [creatorId] })).creators).toEqual({ madePublic: 1, madePrivate: 0 });
    // … and a request that names the account by a bare link takes it down again.
    const request = await db.from("removal_requests").insert({ kind: "creator", reference: `x.com/${handle.toUpperCase()}`, status: "open" }).select("id").single();
    expect(request.error).toBeNull();
    try {
      expect((await maintainPublicPages(new Date(), { creatorIds: [creatorId] })).creators).toEqual({ madePublic: 0, madePrivate: 1 });
      expect((await db.from("creators").select("is_public").eq("id", creatorId).single()).data?.is_public).toBe(false);
    } finally {
      await db.from("removal_requests").delete().eq("id", request.data?.id as string);
    }
  });
});
