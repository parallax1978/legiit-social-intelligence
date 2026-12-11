/**
 * The data behind the Intelligence dashboard and the public pages, against the local database:
 * getToday (groups, caps, topic statuses, warming up, no-topics fallback, the briefing), the
 * customer's state on findings, isolation between customers, topic additions and onboarding,
 * the API listing, and the public selections. Every row is created here with a unique suffix and
 * removed afterwards; no job is run.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activeLensKeys, sweepJobKey } from "@/lib/agents/requests";
import type { Actor } from "@/lib/auth/actor";
import { ensureProfileForAccount } from "@/lib/auth/profile";
import { followTopic } from "@/lib/corpus";
import { getFeedItem, listFeed } from "@/lib/feed/listing";
import { getHomepageExamples, getPublicTopic, homepageWorthy, listPublicTopics } from "@/lib/feed/public";
import { dismissFinding, markSeen, restoreFinding, touchLastSeen } from "@/lib/feed/state";
import { themeKey, upsertFinding } from "@/lib/feed/store";
import { FEED_GROUPS, GROUP_CAPS, GROUP_KINDS, getToday, utcDay } from "@/lib/feed/today";
import {
  MAX_FOLLOWED_TOPICS,
  TOPIC_MESSAGES,
  addTopic,
  followTopicById,
  listMyTopics,
  onboardingJobKey,
  removeTopic,
  skipOnboarding,
  submitInterests,
  suggestTopics,
  topicAdditionsBucket,
} from "@/lib/feed/topics";
import type { DailyBriefContent, Finding, FindingBody, FindingKind, TodayView } from "@/lib/feed/types";
import { peekLimit, takeLimit } from "@/lib/limits";
import type { EvidenceItem } from "@/lib/research/types";
import { getPolicy } from "@/lib/settings/store";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import { deleteJobs } from "../support/drain";

const sfx = Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STARTED = new Date();

const userIds: string[] = [];
const topicIds: string[] = [];
const creatorIds: string[] = [];
const runIds: string[] = [];
let lowBits = Math.floor(Math.random() * 1_000_000);

/* ------------------------------------------------------------------------------------------------
 * Fixtures
 * ---------------------------------------------------------------------------------------------- */

function snowflake(postedMs: number): string {
  lowBits = (lowBits + 1) % 4_000_000;
  return ((BigInt(postedMs) - BigInt("1288834974657")) * BigInt(4_194_304) + BigInt(lowBits)).toString();
}

async function makeUser(label: string): Promise<Actor> {
  const email = `it-${label}-${sfx}@example.test`;
  const { data, error } = await svc().auth.admin.createUser({ email, password: `Feed-${sfx}-Pass-9!`, email_confirm: true });
  expect(error).toBeNull();
  const id = data.user!.id;
  userIds.push(id);
  await ensureProfileForAccount(id);
  return { userId: id, email, emailVerified: true, isAdmin: false, via: "session", scopes: ["*"], db: svc() };
}

type TopicRow = { id: string; slug: string; name: string };

async function makeTopic(label: string, over: { status?: string; is_public?: boolean; description?: string } = {}): Promise<TopicRow> {
  const row = unwrapOne(
    await svc()
      .from("topics")
      .insert({ slug: `feed-${label}-${sfx}`, name: `Feed ${label} ${sfx}`, status: over.status ?? "active", origin: "admin", is_public: over.is_public ?? false, description: over.description ?? null })
      .select("id, slug, name")
      .single(),
    "insert topic",
  );
  topicIds.push(row.id);
  return row;
}

type CreatorRow = { id: string; handle: string };

async function makeCreator(tag: string): Promise<CreatorRow> {
  const handle = `${tag}${sfx}`.slice(0, 15);
  const row = unwrapOne(await svc().from("creators").insert({ handle }).select("id, handle").single(), "insert creator");
  creatorIds.push(row.id);
  return row;
}

type PostRow = { id: string; platformPostId: string; handle: string; text: string; postedAt: string; views: number | null };

async function makePost(
  creator: CreatorRow,
  spec: { text?: string; hoursAgo?: number; views?: number | null; likes?: number; status?: string; measured?: boolean; topicId?: string; relevance?: number } = {},
): Promise<PostRow> {
  const posted = Date.now() - (spec.hoursAgo ?? 10) * HOUR;
  const pid = snowflake(posted);
  const text = spec.text ?? `A specific, useful post about the subject from ${creator.handle}, number ${pid.slice(-4)}.`;
  const views = spec.views === undefined ? 50_000 : spec.views;
  const measured = spec.measured ?? true;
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
        views: measured ? views : null,
        likes: measured ? (spec.likes ?? 800) : null,
        replies: measured ? 20 : null,
        reposts: measured ? 10 : null,
        quotes: measured ? 2 : null,
        bookmarks: measured ? 30 : null,
        metrics_observed_at: measured ? new Date(Date.now() - 24 * HOUR).toISOString() : null,
        observation_count: measured ? 1 : 0,
        status: spec.status ?? "active",
      })
      .select("id")
      .single(),
    "insert post",
  );
  if (spec.topicId) unwrap(await svc().from("post_topics").insert({ post_id: row.id, topic_id: spec.topicId, relevance: spec.relevance ?? 0.9 }), "link post");
  return { id: row.id, platformPostId: pid, handle: creator.handle, text, postedAt: new Date(posted).toISOString(), views: measured ? views : null };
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

function evidenceFor(post: PostRow, over: Partial<EvidenceItem> = {}): EvidenceItem {
  return {
    alias: "P1",
    post_id: post.id,
    platform: "x",
    platform_post_id: post.platformPostId,
    url: `https://x.com/${post.handle}/status/${post.platformPostId}`,
    handle: post.handle,
    display_name: null,
    followers: 4_000,
    text: post.text,
    post_type: "original",
    media_type: "none",
    posted_at: post.postedAt,
    observed_at: new Date(Date.now() - 24 * HOUR).toISOString(),
    metrics: { views: post.views, likes: 800, replies: 20, reposts: 10, quotes: 2, bookmarks: 30 },
    classification: "high_performer",
    score: 70,
    performance: "Measured reach well above this subject's usual.",
    facts: {
      age_hours: 10,
      engagement_rate: 0.02,
      follower_reach: 12.5,
      baseline_median_views: null,
      baseline_sample: null,
      baseline_reliability: null,
      outlier_ratio: null,
      niche_percentile: null,
      observed_velocity: null,
      observation_count: 1,
    },
    flags: {
      typical_for_account: false,
      large_account_unverified: false,
      still_growing: false,
      exceptional: false,
      small_account: true,
      views_unavailable: false,
      weak_engagement: false,
    },
    relevance: 0.9,
    role: "example",
    analysis: null,
    evidence_kind: "provider_reported",
    ...over,
  };
}

function bodyFor(kind: FindingKind, items: EvidenceItem[], handle: string): FindingBody {
  switch (kind) {
    case "standout_post":
      return { kind, takeaway: "Why it matters", evidence: items };
    case "emerging_topic":
    case "trend":
      return { kind, description: "Description", basis: "Basis", evidence: items };
    case "pattern":
      return { kind, pattern_kind: "hook", observed: "Observed", interpretation: "Interpretation", evidence: items };
    case "audience_voice":
      return { kind, voice_kind: "question", insight: "Insight", evidence: items };
    case "debate":
      return { kind, positions: ["Yes", "No"], evidence: items };
    case "opportunity":
      return { kind, topic: "Topic", hook: "Hook", format: "Thread", audience: "Founders", why: "Why", original_angle: "Angle", evidence: items };
    case "creator_to_watch":
      return { kind, handle, display_name: null, followers: 3_000, why: "Why", stats: { breakouts: 1, posts_measured: 9, median_views: 800, best_views: 9_000 }, evidence: items };
  }
}

let titleCounter = 0;

async function addFinding(kind: FindingKind, topicId: string, opts: { score: number; post: PostRow; handle?: string; ev?: Partial<EvidenceItem>; now?: Date }): Promise<string> {
  const n = titleCounter++;
  const title = `Finding w${n}a${sfx} w${n}b${sfx}`;
  const handle = opts.handle ?? opts.post.handle;
  const noveltyKey = kind === "standout_post" ? `post:${opts.post.id}` : kind === "creator_to_watch" ? handle.toLowerCase() : themeKey(title);
  const result = await upsertFinding(
    {
      kind,
      topicId,
      title,
      summary: "Summary",
      body: bodyFor(kind, [evidenceFor(opts.post, opts.ev)], handle),
      evidenceLevel: "demonstrated",
      independentCreators: 1,
      score: opts.score,
      lens: "standouts",
      sourceRunId: null,
      noveltyKey,
      postIds: kind === "standout_post" ? [opts.post.id] : [],
    },
    opts.now ?? new Date(),
  );
  expect(result.created).toBe(true);
  return result.id;
}

function allFindings(view: Pick<TodayView, (typeof FEED_GROUPS)[number]>): Finding[] {
  return FEED_GROUPS.flatMap((g) => view[g]);
}

async function liveJobs(dedupeKey: string): Promise<{ id: string; kind: string; payload: Json; user_id: string | null; priority: number }[]> {
  return unwrapRows(await svc().from("jobs").select("id, kind, payload, user_id, priority").eq("dedupe_key", dedupeKey).in("status", ["queued", "running"]), "list jobs");
}

async function insertBrief(userId: string, date: string, content: DailyBriefContent): Promise<void> {
  unwrap(
    await svc()
      .from("daily_briefs")
      .insert({ user_id: userId, brief_date: date, status: "ready", content: content as unknown as NonNullable<Json>, finding_ids: [], generated_at: new Date().toISOString() }),
    "insert brief",
  );
}

/* ------------------------------------------------------------------------------------------------
 * Shared state
 * ---------------------------------------------------------------------------------------------- */

let A: Actor;
let B: Actor;
let N: Actor;
let W: Actor;
const t: Record<string, TopicRow> = {};
const f: Record<string, string> = {};
const standoutIds: string[] = [];
const sweepTopicIds: string[] = [];

beforeAll(async () => {
  [A, B, N, W] = await Promise.all([makeUser("a"), makeUser("b"), makeUser("n"), makeUser("w")]);
  t.ready = await makeTopic("ready");
  t.researching = await makeTopic("researching");
  t.queued = await makeTopic("queued");
  t.hidden = await makeTopic("private");
  t.library = await makeTopic("library");

  const run = unwrapOne(
    await svc()
      .from("research_runs")
      .insert({ origin: "agent", question: "What is working on this subject?", topic_id: t.researching.id, mission: { topic_id: t.researching.id, lenses: ["standouts"], reason: "manual" }, status: "running" })
      .select("id")
      .single(),
    "insert run",
  );
  runIds.push(run.id);

  const [x, y, z] = await Promise.all([makeCreator("fx"), makeCreator("fy"), makeCreator("fz")]);
  const xPosts = await Promise.all([1, 2, 3, 4].map((h) => makePost(x, { hoursAgo: h })));
  const yPosts = await Promise.all([5, 6].map((h) => makePost(y, { hoursAgo: h })));
  const zPosts = await Promise.all([7, 8].map((h) => makePost(z, { hoursAgo: h })));
  const standoutPosts = [...xPosts, ...yPosts, ...zPosts];
  for (const [i, post] of standoutPosts.entries()) standoutIds.push(await addFinding("standout_post", t.ready.id, { score: 90 - i, post }));
  const any = xPosts[0];
  for (const i of [0, 1, 2, 3]) f[`emerging${i}`] = await addFinding("emerging_topic", t.ready.id, { score: 60 - i, post: any });
  for (const i of [0, 1, 2, 3]) f[`trend${i}`] = await addFinding("trend", t.ready.id, { score: 55 - i, post: any });
  for (const i of [0, 1, 2, 3, 4, 5]) f[`pattern${i}`] = await addFinding("pattern", t.ready.id, { score: 50 - i, post: any });
  for (const i of [0, 1, 2, 3]) f[`voice${i}`] = await addFinding("audience_voice", t.ready.id, { score: 40 - i, post: any, ev: { classification: "discussion", role: "discussion" } });
  for (const i of [0, 1, 2, 3]) f[`debate${i}`] = await addFinding("debate", t.ready.id, { score: 35 - i, post: any, ev: { classification: "discussion", role: "discussion" } });
  for (const i of [0, 1, 2, 3, 4, 5]) f[`idea${i}`] = await addFinding("opportunity", t.ready.id, { score: 45 - i, post: any });
  for (const i of [0, 1, 2, 3, 4]) f[`creator${i}`] = await addFinding("creator_to_watch", t.ready.id, { score: 30 - i, post: any, handle: `cw${i}${sfx}` });
  f.expired = await addFinding("pattern", t.ready.id, { score: 99, post: any });
  unwrap(await svc().from("findings").update({ status: "expired" }).eq("id", f.expired), "expire finding");
  f.privateTopic = await addFinding("pattern", t.hidden.id, { score: 70, post: any });
  f.libraryTop = await addFinding("pattern", t.library.id, { score: 100, post: any });

  for (const topic of [t.ready, t.researching, t.queued]) await followTopic(A.userId, topic.id, "manual");
  for (const topic of [t.researching, t.queued]) await followTopic(W.userId, topic.id, "onboarding");
}, 120_000);

afterAll(async () => {
  const db = svc();
  await deleteJobs({ userIds });
  for (const topicId of [...topicIds, ...sweepTopicIds]) await deleteJobs({ dedupePrefix: sweepJobKey(topicId) });
  if (runIds.length > 0) await db.from("research_runs").delete().in("id", runIds);
  for (const id of userIds) await db.from("rate_limits").delete().eq("bucket", topicAdditionsBucket(id));
  for (const id of userIds) await db.auth.admin.deleteUser(id);
  const allTopics = [...new Set([...topicIds, ...sweepTopicIds])];
  if (allTopics.length > 0) await db.from("topics").delete().in("id", allTopics);
  if (creatorIds.length > 0) await db.from("creators").delete().in("id", creatorIds);
}, 120_000);

/* ------------------------------------------------------------------------------------------------
 * 1. Groups, caps, statuses, warming up, fallback
 * ---------------------------------------------------------------------------------------------- */

describe("getToday", () => {
  it("groups the customer's findings with their caps and variety rules", async () => {
    const view = await getToday(A);
    expect(view.standouts).toHaveLength(6);
    expect(view.momentum).toHaveLength(6);
    expect(view.patterns).toHaveLength(5);
    expect(view.voices).toHaveLength(6);
    expect(view.opportunities).toHaveLength(5);
    expect(view.creators).toHaveLength(4);
    for (const group of FEED_GROUPS) {
      expect(view[group].length).toBeLessThanOrEqual(GROUP_CAPS[group]);
      expect(view[group].every((x) => GROUP_KINDS[group].includes(x.kind))).toBe(true);
      expect(view[group].every((x) => x.topic?.id === t.ready.id && x.seen === false && x.saved === false)).toBe(true);
    }
    // Two standouts per creator at most: the third and fourth by the first creator make room.
    const byCreator = new Map<string, number>();
    for (const s of view.standouts) {
      const handle = s.body.kind === "standout_post" ? s.body.evidence[0].handle : "";
      byCreator.set(handle, (byCreator.get(handle) ?? 0) + 1);
    }
    expect([...byCreator.values()]).toEqual([2, 2, 2]);
    expect(view.standouts.map((s) => s.id)).toEqual([standoutIds[0], standoutIds[1], standoutIds[4], standoutIds[5], standoutIds[6], standoutIds[7]]);
    // Strongest first, and nothing expired or on someone else's topic.
    expect(view.patterns.map((p) => p.id)).toEqual([f.pattern0, f.pattern1, f.pattern2, f.pattern3, f.pattern4]);
    const ids = allFindings(view).map((x) => x.id);
    expect(ids).not.toContain(f.expired);
    expect(ids).not.toContain(f.privateTopic);
    const newest = allFindings(view).reduce((a, b) => (Date.parse(a.lastConfirmedAt) >= Date.parse(b.lastConfirmedAt) ? a : b));
    expect(view.freshAsOf).toBe(newest.lastConfirmedAt);
  });

  it("reports each topic as ready, researching or queued, and is not warming up once one is ready", async () => {
    const view = await getToday(A);
    expect(view.topics).toEqual([
      { id: t.ready.id, slug: t.ready.slug, name: t.ready.name, status: "ready" },
      { id: t.researching.id, slug: t.researching.slug, name: t.researching.name, status: "researching" },
      { id: t.queued.id, slug: t.queued.slug, name: t.queued.name, status: "queued" },
    ]);
    expect(view.warmingUp).toBe(false);
  });

  it("counts every topic's findings exactly, even past the API's 1,000-row cap", async () => {
    const C = await makeUser("c");
    const [first, second] = [await makeTopic("cap-one"), await makeTopic("cap-two")].sort((x, y) => x.id.localeCompare(y.id));
    await followTopic(C.userId, first.id, "manual");
    await followTopic(C.userId, second.id, "manual");
    // 1,000 current findings on the topic that sorts (and is stored) first, one on the other. They
    // are unreadable (empty body), low and old, so no other reader puts them in front of anyone.
    const now = Date.now();
    const row = (topicId: string, i: number) => ({
      kind: "pattern",
      topic_id: topicId,
      title: `Cap ${i} ${sfx}`,
      novelty_key: `theme:cap-${i}-${sfx}`,
      body: {},
      score: 0,
      status: "active",
      first_seen_at: new Date(now - 20 * DAY).toISOString(),
      last_confirmed_at: new Date(now - 20 * DAY).toISOString(),
      valid_until: new Date(now + HOUR).toISOString(),
    });
    try {
      unwrap(await svc().from("findings").insert(Array.from({ length: 1000 }, (_, i) => row(first.id, i))), "insert many findings");
      unwrap(await svc().from("findings").insert(row(second.id, 1000)), "insert one finding");
      const mine = await listMyTopics(C);
      // Oldest follow first (ties by topic id): the order they were followed in.
      expect(mine.map((x) => [x.id, x.status, x.findings])).toEqual([
        [first.id, "ready", 1000],
        [second.id, "ready", 1],
      ]);
      expect((await getToday(C)).topics.map((x) => x.status)).toEqual(["ready", "ready"]);
    } finally {
      await svc().from("findings").delete().in("topic_id", [first.id, second.id]);
    }
  });

  it("is warming up while every topic is still being researched or waiting", async () => {
    const view = await getToday(W);
    expect(view.topics.map((x) => x.status)).toEqual(["researching", "queued"]);
    expect(view.warmingUp).toBe(true);
    expect(allFindings(view)).toEqual([]);
    expect(view.freshAsOf).toBeNull();
    expect(view.brief).toBeNull();
  });

  it("shows a customer without topics the strongest current findings across the library", async () => {
    const view = await getToday(N);
    expect(view.topics).toEqual([]);
    expect(view.warmingUp).toBe(false);
    for (const group of FEED_GROUPS) {
      expect(view[group].length).toBeLessThanOrEqual(GROUP_CAPS[group]);
      expect(view[group].every((x) => GROUP_KINDS[group].includes(x.kind))).toBe(true);
    }
    const ids = allFindings(view).map((x) => x.id);
    expect(ids).not.toContain(f.expired);
    expect(view.patterns.some((p) => p.id === f.libraryTop) || view.patterns.length === GROUP_CAPS.patterns).toBe(true);
    expect(view.patterns.every((p) => p.score >= 0)).toBe(true);
    if (ids.includes(f.libraryTop)) {
      expect(await dismissFinding(N, f.libraryTop)).toBe(true);
      expect(allFindings(await getToday(N)).map((x) => x.id)).not.toContain(f.libraryTop);
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * 2. Seen, dismissed, restored
 * ---------------------------------------------------------------------------------------------- */

describe("seen and dismissed", () => {
  it("keeps a finding new for 24 hours after it is first shown and never moves that moment", async () => {
    const target = standoutIds[0];
    const t0 = new Date();
    expect(await markSeen(A, [target], { now: t0 })).toEqual({ marked: 1 });
    const stored = async () => unwrapOne(await svc().from("user_finding_state").select("seen_at").eq("user_id", A.userId).eq("finding_id", target).single(), "state").seen_at;
    expect(Date.parse((await stored())!)).toBe(t0.getTime());

    const soon = await getToday(A, { now: new Date(t0.getTime() + 2 * HOUR) });
    expect(soon.standouts.find((x) => x.id === target)?.seen).toBe(false);
    const laterNow = new Date(t0.getTime() + 25 * HOUR);
    expect((await getFeedItem(A, target, { now: laterNow }))?.seen).toBe(true);
    // Unseen findings come first: the seen standout gives its place to the creator's next unseen one.
    const later = await getToday(A, { now: laterNow });
    expect(later.standouts.map((x) => x.id)).toEqual([standoutIds[1], standoutIds[2], standoutIds[4], standoutIds[5], standoutIds[6], standoutIds[7]]);

    expect(await markSeen(A, [target], { now: new Date(t0.getTime() + 5 * HOUR) })).toEqual({ marked: 0 });
    expect(Date.parse((await stored())!)).toBe(t0.getTime());
  });

  it("marks at most 100 findings per call and ignores ids that are not current findings", async () => {
    const unknown = Array.from({ length: 100 }, (_, i) => `00000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, "0")}`);
    expect(await markSeen(A, [...unknown, f.pattern5])).toEqual({ marked: 0 });
    expect(await markSeen(A, [f.expired, f.pattern5, "not-an-id"])).toEqual({ marked: 1 });
    const rows = unwrapRows(await svc().from("user_finding_state").select("finding_id").eq("user_id", A.userId).in("finding_id", [...unknown.slice(0, 5), f.expired]), "state rows");
    expect(rows).toEqual([]);
  });

  it("keeps dismissed findings away until they are restored, even when rediscovered", async () => {
    const target = standoutIds[1];
    expect(await dismissFinding(A, target)).toBe(true);
    expect(await dismissFinding(A, target)).toBe(true);
    expect(allFindings(await getToday(A)).map((x) => x.id)).not.toContain(target);
    expect((await listFeed(A, { limit: 100 })).items.map((x) => x.id)).not.toContain(target);

    // Background research finds the same post again: the finding is refreshed, the dismissal stays.
    const post = unwrapOne(await svc().from("finding_posts").select("post_id").eq("finding_id", target).single(), "evidence");
    const row = unwrapOne(await svc().from("findings").select("title, body").eq("id", target).single(), "finding");
    const again = await upsertFinding(
      {
        kind: "standout_post",
        topicId: t.ready.id,
        title: row.title,
        summary: "Seen again",
        body: row.body as unknown as FindingBody,
        evidenceLevel: "demonstrated",
        independentCreators: 1,
        score: 89,
        lens: "standouts",
        sourceRunId: null,
        noveltyKey: `post:${post.post_id}`,
        postIds: [post.post_id],
      },
      new Date(),
    );
    expect(again).toMatchObject({ id: target, created: false });
    await markSeen(A, [target]);
    expect(allFindings(await getToday(A)).map((x) => x.id)).not.toContain(target);

    expect(await restoreFinding(A, target)).toBe(true);
    expect(await restoreFinding(A, target)).toBe(false);
    expect((await getToday(A)).standouts.map((x) => x.id)).toContain(target);
    expect(await dismissFinding(A, "00000000-0000-4000-8000-00000000abcd")).toBe(false);
    expect(await dismissFinding(A, "nonsense")).toBe(false);
  });

  it("notes the customer's visit at most once an hour", async () => {
    const t0 = new Date();
    expect(await touchLastSeen(A, { now: t0 })).toBe(true);
    expect(await touchLastSeen(A, { now: new Date(t0.getTime() + 10 * 60_000) })).toBe(false);
    expect(await touchLastSeen(A, { now: new Date(t0.getTime() + 2 * HOUR) })).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 3. The briefing
 * ---------------------------------------------------------------------------------------------- */

describe("briefing", () => {
  it("returns today's briefing without lines about dismissed or expired findings, and only to its owner", async () => {
    const now = new Date();
    const today = utcDay(now);
    const dismissed = f.voice3;
    expect(await dismissFinding(A, dismissed)).toBe(true);
    // Dismissed on a topic A does not follow (for example one A has since stopped following).
    const dismissedElsewhere = f.libraryTop;
    expect(await dismissFinding(A, dismissedElsewhere)).toBe(true);
    await insertBrief(A.userId, utcDay(new Date(now.getTime() - 2 * DAY)), { headline: "Older briefing", know: [{ finding_id: f.trend0, line: "Older" }], create: [] });
    await insertBrief(A.userId, today, {
      headline: `Briefing for A ${sfx}`,
      know: [
        { finding_id: f.pattern0, line: "Keep this" },
        { finding_id: dismissed, line: "Dismissed" },
        { finding_id: f.expired, line: "Expired" },
        { finding_id: dismissedElsewhere, line: "Dismissed on another topic" },
      ],
      create: [
        { title: "Gone", idea: "I", hook: "H", format: "Thread", finding_ids: [f.expired] },
        { title: "Kept", idea: "I", hook: "H", format: "Post", finding_ids: [f.idea0, f.expired, dismissed] },
      ],
    });

    const view = await getToday(A, { now });
    expect(view.brief).toEqual({
      date: today,
      content: {
        headline: `Briefing for A ${sfx}`,
        know: [{ finding_id: f.pattern0, line: "Keep this" }],
        create: [{ title: "Kept", idea: "I", hook: "H", format: "Post", finding_ids: [f.idea0] }],
      },
    });

    // B has no briefing of their own and never sees A's.
    expect((await getToday(B, { now })).brief).toBeNull();
    const yesterday = utcDay(new Date(now.getTime() - DAY));
    await insertBrief(B.userId, yesterday, { headline: `Briefing for B ${sfx}`, know: [{ finding_id: dismissed, line: "Not dismissed by B" }], create: [] });
    const forB = await getToday(B, { now });
    expect(forB.brief).toEqual({ date: yesterday, content: { headline: `Briefing for B ${sfx}`, know: [{ finding_id: dismissed, line: "Not dismissed by B" }], create: [] } });

    // Older than two days is not shown.
    await insertBrief(N.userId, utcDay(new Date(now.getTime() - 3 * DAY)), { headline: "Too old", know: [{ finding_id: f.pattern0, line: "x" }], create: [] });
    expect((await getToday(N, { now })).brief).toBeNull();
  });
});

/* ------------------------------------------------------------------------------------------------
 * 4. Isolation and the API listing
 * ---------------------------------------------------------------------------------------------- */

describe("isolation and listing", () => {
  it("never shows one customer's topics, state or saved flags to another", async () => {
    const saved = f.pattern1;
    const seenLongAgo = f.pattern2;
    unwrap(await svc().from("saved_items").insert({ user_id: A.userId, kind: "finding", finding_id: saved }), "save");
    await markSeen(A, [seenLongAgo], { now: new Date(Date.now() - 3 * DAY) });
    expect(await dismissFinding(A, f.idea1)).toBe(true);

    const forA = await getToday(A);
    expect(forA.patterns.find((x) => x.id === saved)?.saved).toBe(true);
    // A saw one pattern days ago, so it yields to the unseen ones; B has seen nothing.
    expect(forA.patterns.map((x) => x.id)).toEqual([f.pattern0, f.pattern1, f.pattern3, f.pattern4, f.pattern5]);
    expect((await getFeedItem(A, seenLongAgo))?.seen).toBe(true);
    expect(forA.opportunities.map((x) => x.id)).not.toContain(f.idea1);

    await followTopic(B.userId, t.ready.id, "manual");
    const forB = await getToday(B);
    expect(forB.topics.map((x) => x.id)).toEqual([t.ready.id]);
    expect(forB.patterns.find((x) => x.id === saved)?.saved).toBe(false);
    expect(forB.patterns.map((x) => x.id)).toEqual([f.pattern0, f.pattern1, f.pattern2, f.pattern3, f.pattern4]);
    expect((await getFeedItem(B, seenLongAgo))?.seen).toBe(false);
    expect(forB.opportunities.map((x) => x.id)).toContain(f.idea1);
    expect(allFindings(forB).every((x) => x.saved === false && x.seen === false)).toBe(true);

    const mine = await listMyTopics(B);
    expect(mine.map((x) => x.id)).toEqual([t.ready.id]);
    expect(mine[0]).toMatchObject({ status: "ready", addedBy: "manual" });
    expect(mine[0].findings).toBeGreaterThan(30);

    const item = await getFeedItem(B, saved);
    expect(item).toMatchObject({ id: saved, saved: false, seen: false });
    expect(await getFeedItem(A, saved)).toMatchObject({ id: saved, saved: true });
  });

  it("treats a topic that is neither followed nor public as not found", async () => {
    await expect(listFeed(B, { topicId: t.hidden.id })).rejects.toMatchObject({ name: "ResearchError", code: "not_found" });
    await expect(listFeed(B, { topicId: t.queued.id })).rejects.toMatchObject({ name: "ResearchError", code: "not_found" });
    await expect(listFeed(B, { topicId: "not-a-topic" })).rejects.toMatchObject({ code: "not_found" });
    expect(await getFeedItem(B, f.privateTopic)).toBeNull();
    expect(await getFeedItem(A, f.privateTopic)).toBeNull();
    expect(await getFeedItem(B, "00000000-0000-4000-8000-00000000abcd")).toBeNull();
    await expect(listFeed(B, { cursor: "garbage" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("pages through the feed newest first without repeats, with filters", async () => {
    const now = new Date();
    const expected = unwrapRows(
      await svc().from("findings").select("id").eq("topic_id", t.ready.id).eq("status", "active").or(`valid_until.is.null,valid_until.gt.${now.toISOString()}`),
      "current findings",
    )
      .map((r) => r.id)
      .filter((id) => id !== f.idea1 && id !== f.voice3); // dismissed by A
    const seen: string[] = [];
    let cursor: string | null = null;
    let previous: number | null = null;
    for (let page = 0; page < 20; page++) {
      const result: Awaited<ReturnType<typeof listFeed>> = await listFeed(A, { topicId: t.ready.id, limit: 7, cursor }, { now });
      for (const item of result.items) {
        const at = Date.parse(item.lastConfirmedAt);
        if (previous !== null) expect(at).toBeLessThanOrEqual(previous);
        previous = at;
        seen.push(item.id);
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...expected].sort());

    const patterns = await listFeed(A, { kinds: ["pattern"], limit: 50 }, { now });
    expect(patterns.items.length).toBeGreaterThan(0);
    expect(patterns.items.every((x) => x.kind === "pattern" && x.topic?.id === t.ready.id)).toBe(true);
    expect((await listFeed(A, { since: new Date(now.getTime() + HOUR) }, { now })).items).toEqual([]);
    expect(await listFeed(W, {}, { now })).toEqual({ items: [], nextCursor: null });
    // A page size that is not a number (from a query string) gives the default page, not an error.
    const loose = await listFeed(A, { topicId: t.ready.id, limit: Number.NaN }, { now });
    expect(loose.items.length).toBeGreaterThan(0);
    expect(loose.items.length).toBeLessThanOrEqual(20);
    expect(loose.nextCursor).not.toBeNull();
    await expect(listFeed(A, { kinds: ["nonsense" as FindingKind] })).rejects.toMatchObject({ code: "invalid_input" });
  });
});

/* ------------------------------------------------------------------------------------------------
 * 5. Adding topics and onboarding
 * ---------------------------------------------------------------------------------------------- */

describe("topics", () => {
  it("follows a short subject, requests one sweep, and does nothing twice", async () => {
    const E = await makeUser("e");
    const policy = await getPolicy({ fresh: true });
    const lenses = await activeLensKeys();
    const sweepsOn = !policy.pauses.allBackground && lenses.length > 0;

    const subject = `Kombucha brewing ${sfx}`;
    const added = await addTopic(E, `  ${subject} `);
    expect(added.status).toBe("followed");
    if (added.status !== "followed") return;
    sweepTopicIds.push(added.topic.id);
    expect(added).toMatchObject({ alreadyFollowing: false, research: sweepsOn ? "started" : "not_started", topic: { name: subject, status: "queued", addedBy: "manual" } });
    const follow = unwrapRows(await svc().from("user_topics").select("source").eq("user_id", E.userId).eq("topic_id", added.topic.id), "follow");
    expect(follow).toEqual([{ source: "manual" }]);
    expect(await liveJobs(sweepJobKey(added.topic.id))).toHaveLength(sweepsOn ? 1 : 0);

    const again = await addTopic(E, subject.toUpperCase());
    expect(again).toMatchObject({ status: "followed", alreadyFollowing: true, topic: { id: added.topic.id } });
    expect(await liveJobs(sweepJobKey(added.topic.id))).toHaveLength(sweepsOn ? 1 : 0);
    expect((await listMyTopics(E)).map((x) => x.id)).toEqual([added.topic.id]);

    for (const text of ["@kombucha_guru", "kombuchashop.com", "write to me@example.com", "https://x.com/someone"]) {
      await expect(addTopic(E, text)).rejects.toMatchObject({ name: "ResearchError", code: "invalid_input", message: TOPIC_MESSAGES.identifying });
    }
    await expect(addTopic(E, "   ")).rejects.toMatchObject({ code: "invalid_input", message: TOPIC_MESSAGES.empty });
    expect((await listMyTopics(E)).map((x) => x.id)).toEqual([added.topic.id]);

    expect(await removeTopic(E, added.topic.id)).toBe(true);
    expect(await removeTopic(E, added.topic.id)).toBe(false);
    expect(await listMyTopics(E)).toEqual([]);
  });

  it("hands longer text to the onboarding job and keeps the words out of shared places", async () => {
    const E = await makeUser("e2");
    const marker = `zebrafinch${sfx}`;
    const text = `I run a small bakery and write about sourdough for home bakers, ${marker}, mostly short threads.`;
    expect(await addTopic(E, text)).toEqual({ status: "queued" });
    const jobs = await liveJobs(onboardingJobKey(E.userId));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "topics.resolve", user_id: E.userId, priority: 50, payload: { userId: E.userId, text } });
    // The same words again are already on their way: nothing new, no second addition counted.
    expect(await addTopic(E, text)).toEqual({ status: "queued" });
    expect((await peekLimit(topicAdditionsBucket(E.userId), { limit: 10, windowSeconds: 86_400 })).used).toBe(1);
    // Different words while the first are still being worked on would be lost: the customer is told to wait.
    await expect(addTopic(E, `I also coach marathon runners on their training plans and race nutrition ${marker}.`)).rejects.toMatchObject({
      name: "ResearchError",
      code: "too_many_running",
      message: TOPIC_MESSAGES.busy,
    });
    const after = await liveJobs(onboardingJobKey(E.userId));
    expect(after.map((j) => j.payload)).toEqual([{ userId: E.userId, text, source: "add_topic" }]);
    expect((await peekLimit(topicAdditionsBucket(E.userId), { limit: 10, windowSeconds: 86_400 })).used).toBe(1);

    const H = await makeUser("h");
    const marker2 = `quokka${sfx}`;
    expect(await submitInterests(H, `We help dentists in small towns win patients with short videos ${marker2}`)).toEqual({ queued: true });
    expect(await liveJobs(onboardingJobKey(H.userId))).toHaveLength(1);
    await expect(submitInterests(H, "ab")).rejects.toMatchObject({ code: "invalid_input", message: TOPIC_MESSAGES.tooShort });
    await expect(submitInterests(H, "word ".repeat(400))).rejects.toMatchObject({ code: "invalid_input", message: TOPIC_MESSAGES.tooLong });

    const topics = unwrapRows(await svc().from("topics").select("*").gte("created_at", STARTED.toISOString()), "recent topics");
    const events = unwrapRows(await svc().from("system_events").select("*").gte("created_at", STARTED.toISOString()), "recent events");
    for (const m of [marker, marker2]) {
      expect(JSON.stringify(topics)).not.toContain(m);
      expect(JSON.stringify(events)).not.toContain(m);
    }

    // Skipping onboarding never undoes a completed one.
    await skipOnboarding(H);
    expect(unwrapOne(await svc().from("profiles").select("onboarding_status").eq("user_id", H.userId).single(), "profile").onboarding_status).toBe("skipped");
    unwrap(await svc().from("profiles").update({ onboarding_status: "completed" }).eq("user_id", H.userId), "complete");
    await skipOnboarding(H);
    expect(unwrapOne(await svc().from("profiles").select("onboarding_status").eq("user_id", H.userId).single(), "profile").onboarding_status).toBe("completed");
  });

  it("stops at twelve followed topics and ten additions a day", async () => {
    const F = await makeUser("f");
    for (let i = 0; i < MAX_FOLLOWED_TOPICS; i++) {
      const topic = await makeTopic(`limit-${i}`);
      unwrap(await svc().from("user_topics").insert({ user_id: F.userId, topic_id: topic.id, source: "manual" }), "follow");
    }
    await expect(addTopic(F, `Sourdough baking ${sfx}`)).rejects.toMatchObject({ code: "invalid_input", message: TOPIC_MESSAGES.tooMany });
    await expect(submitInterests(F, "I write about sourdough for home bakers and small cafes.")).rejects.toMatchObject({ message: TOPIC_MESSAGES.tooMany });
    await expect(followTopicById(F, t.library.id)).rejects.toMatchObject({ message: TOPIC_MESSAGES.tooMany });
    expect(await listMyTopics(F)).toHaveLength(MAX_FOLLOWED_TOPICS);

    const G = await makeUser("g");
    await takeLimit(topicAdditionsBucket(G.userId), { limit: 10, windowSeconds: 86_400, cost: 10 });
    await expect(addTopic(G, `Sourdough baking ${sfx}`)).rejects.toMatchObject({ name: "ResearchError", code: "allowance_reached", message: TOPIC_MESSAGES.daily });
    expect(await listMyTopics(G)).toEqual([]);
  });

  it("suggests active related topics first, never candidates or followed ones, and follows a pick", async () => {
    const S = await makeUser("s");
    const base = await makeTopic("base");
    const related = await makeTopic("related");
    const candidate = await makeTopic("candidate", { status: "candidate" });
    await followTopic(S.userId, base.id, "manual");
    unwrap(
      await svc()
        .from("topic_relations")
        .insert([
          { topic_id: base.id, related_topic_id: related.id, kind: "related", evidence_count: 1000 },
          { topic_id: candidate.id, related_topic_id: base.id, kind: "related", evidence_count: 2000 },
        ]),
      "relations",
    );
    const suggestions = await suggestTopics(S);
    expect(suggestions.length).toBeLessThanOrEqual(8);
    expect((await suggestTopics(S, { limit: Number.NaN })).length).toBeLessThanOrEqual(8);
    expect(suggestions[0]).toMatchObject({ id: related.id, reason: "related" });
    expect(suggestions.map((x) => x.id)).not.toContain(candidate.id);
    expect(suggestions.map((x) => x.id)).not.toContain(base.id);

    const picked = await followTopicById(S, related.id);
    expect(picked).toMatchObject({ status: "followed", alreadyFollowing: false, topic: { id: related.id } });
    sweepTopicIds.push(related.id);
    await expect(followTopicById(S, candidate.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await suggestTopics(S)).map((x) => x.id)).not.toContain(related.id);

    const fresh = await makeUser("s2");
    const popular = await suggestTopics(fresh);
    expect(popular.every((x) => x.reason === "popular")).toBe(true);
    expect(popular.map((x) => x.id)).not.toContain(candidate.id);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 6. Public surfaces
 * ---------------------------------------------------------------------------------------------- */

describe("public surfaces", () => {
  let pub: TopicRow;
  let pub2: TopicRow;
  let pubRemoved: TopicRow;
  let worthy = "";
  let weak = "";
  let privateWorthy = "";
  let removedWorthy = "";
  let breakoutPost = "";

  beforeAll(async () => {
    pub = await makeTopic("public", { is_public: true, description: "A subject with a public page." });
    pub2 = await makeTopic("public-two", { is_public: true });
    pubRemoved = await makeTopic("public-removed", { is_public: true });
    const [hw, wk, bk, rm, pv] = await Promise.all([makeCreator("hw"), makeCreator("wk"), makeCreator("bk"), makeCreator("rm"), makeCreator("pv")]);
    const longText = "Three changes to our onboarding emails doubled replies in a week, and here is exactly what we did.";
    const worthyPost = await makePost(hw, { text: longText, hoursAgo: 2, views: 50_000, topicId: pub.id });
    const weakPost = await makePost(wk, { text: longText, hoursAgo: 3, views: 2_000, topicId: pub.id });
    worthy = await addFinding("standout_post", pub.id, { score: 80, post: worthyPost });
    weak = await addFinding("standout_post", pub.id, { score: 70, post: weakPost });

    await makeBaseline(bk.id, 1000, 0.02);
    const breakout = await makePost(bk, { text: "Our citation clean-up for a dental clinic, step by step, with the numbers.", hoursAgo: 48, views: 20_000, likes: 400, topicId: pub.id });
    breakoutPost = breakout.id;
    await makePost(bk, { text: "Barely related aside.", hoursAgo: 40, views: 900, topicId: pub.id, relevance: 0.3 });
    await makePost(bk, { text: "Not measured yet.", hoursAgo: 40, measured: false, topicId: pub.id });

    const removedPost = await makePost(rm, { text: longText, hoursAgo: 1, views: 80_000, topicId: pubRemoved.id });
    removedWorthy = await addFinding("standout_post", pubRemoved.id, { score: 95, post: removedPost });
    unwrap(await svc().from("posts").update({ status: "removed" }).eq("id", removedPost.id), "remove post");

    const privatePost = await makePost(pv, { text: longText, hoursAgo: 1, views: 90_000 });
    privateWorthy = await addFinding("standout_post", t.hidden.id, { score: 99, post: privatePost });

    unwrap(
      await svc()
        .from("topic_relations")
        .insert([
          { topic_id: pub.id, related_topic_id: pub2.id, kind: "related" },
          { topic_id: t.hidden.id, related_topic_id: pub.id, kind: "related" },
        ]),
      "relations",
    );
  }, 60_000);

  it("shows only homepage-worthy standouts from public topics, and nothing when there are none", async () => {
    const examples = await getHomepageExamples();
    const ids = examples.map((x) => x.id);
    expect(ids).toContain(worthy);
    expect(ids).not.toContain(weak);
    expect(ids).not.toContain(privateWorthy);
    expect(ids).not.toContain(removedWorthy);
    expect(examples.length).toBeLessThanOrEqual(6);
    expect(examples.every((x) => x.kind === "standout_post" && homepageWorthy(x) && !("seen" in x) && !("saved" in x))).toBe(true);
    const topics = unwrapRows(await svc().from("topics").select("id, is_public, status").in("id", [...new Set(examples.map((x) => x.topic!.id))]), "topics");
    expect(topics.every((x) => x.is_public && x.status === "active")).toBe(true);
    const creators = examples.map((x) => (x.body.kind === "standout_post" ? x.body.evidence[0].handle.toLowerCase() : ""));
    expect(new Set(creators).size).toBe(creators.length);
    expect((await getHomepageExamples({ limit: 0 })).length).toBe(0);

    // With our one good example hidden, and nothing else good enough in the library, the section is empty.
    if (ids.length === 1) {
      unwrap(await svc().from("findings").update({ status: "hidden" }).eq("id", worthy), "hide");
      expect(await getHomepageExamples()).toEqual([]);
      unwrap(await svc().from("findings").update({ status: "active" }).eq("id", worthy), "unhide");
    }
  });

  it("answers public topic pages only for public topics, with measured numbers and nothing private", async () => {
    expect(await getPublicTopic(t.hidden.slug)).toBeNull();
    expect(await getPublicTopic(`feed-missing-${sfx}`)).toBeNull();
    expect(await getPublicTopic("Not A Slug!")).toBeNull();

    const page = await getPublicTopic(pub.slug);
    expect(page).not.toBeNull();
    if (!page) return;
    expect(page.topic).toEqual({ id: pub.id, slug: pub.slug, name: pub.name, description: "A subject with a public page." });
    expect(page.findings.standouts.map((x) => x.id).sort()).toEqual([worthy, weak].sort());
    expect(page.related.map((x) => x.id)).toEqual([pub2.id]);
    expect(page.stats).toMatchObject({ postsMeasured: 3, creators: 3 });
    expect(page.stats.updatedAt).not.toBeNull();
    expect(page.examples.map((x) => x.post_id)).toContain(breakoutPost);
    expect(page.examples.every((x) => x.role === "example" && (x.classification === "verified_outlier" || x.classification === "high_performer"))).toBe(true);
    const json = JSON.stringify(page);
    for (const fragment of ['"seen"', '"saved"', "followerCount", "demandScore", "business_context", "@example.test", A.userId]) expect(json).not.toContain(fragment);

    const removedPage = await getPublicTopic(pubRemoved.slug);
    expect(removedPage?.findings.standouts.map((x) => x.id)).not.toContain(removedWorthy);
  });

  it("lists public topics page by page for the directory and the sitemap", async () => {
    const found = new Map<string, { findings: number; updatedAt: string | null }>();
    const slugs: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 500; i++) {
      const page: Awaited<ReturnType<typeof listPublicTopics>> = await listPublicTopics({ limit: 2, cursor });
      expect(page.items.length).toBeLessThanOrEqual(2);
      for (const item of page.items) {
        slugs.push(item.slug);
        found.set(item.id, { findings: item.findings, updatedAt: item.updatedAt });
      }
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(found.get(pub.id)).toMatchObject({ findings: 2 });
    expect(found.get(pub.id)?.updatedAt).not.toBeNull();
    expect(found.get(pub2.id)).toEqual({ findings: 0, updatedAt: null });
    expect(found.has(t.hidden.id)).toBe(false);
    expect(found.has(t.ready.id)).toBe(false);
    await expect(listPublicTopics({ cursor: "garbage" })).rejects.toMatchObject({ code: "invalid_input" });
  });
});
