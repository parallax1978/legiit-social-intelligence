import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { svc } from "@/lib/supabase/service";
import {
  countFindingsByTopic,
  expireFindings,
  getFinding,
  listFindings,
  matchExisting,
  setFindingHidden,
  themeKey,
  titleSimilarity,
  upsertFinding,
  type FindingDraft,
} from "@/lib/feed/store";
import type { EvidenceItem } from "@/lib/research/types";

const suffix = Math.random().toString(36).slice(2, 10);
let topicId = "";
let otherTopicId = "";
let creatorId = "";
let postIds: string[] = [];

function snowflake(msAgo: number, low: number): string {
  const ms = BigInt(Date.now() - msAgo) - BigInt("1288834974657");
  return ((ms << BigInt(22)) + BigInt(low)).toString();
}

function evidence(postId: string, alias: string): EvidenceItem {
  return {
    alias,
    post_id: postId,
    platform: "x",
    platform_post_id: "1900000000000000000",
    url: "https://x.com/demo/status/1900000000000000000",
    handle: "demo",
    display_name: null,
    followers: null,
    text: "demo text",
    post_type: "original",
    media_type: "none",
    posted_at: new Date().toISOString(),
    observed_at: null,
    metrics: { views: 1000, likes: null, replies: null, reposts: null, quotes: null, bookmarks: null },
    classification: "high_performer",
    score: 50,
    performance: "1,000 views.",
    facts: {
      age_hours: 10,
      engagement_rate: null,
      follower_reach: null,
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
      small_account: false,
      views_unavailable: false,
      weak_engagement: false,
    },
    relevance: 0.9,
    role: "example",
    analysis: null,
    evidence_kind: "provider_reported",
  };
}

function trendDraft(title: string, posts: string[], over: Partial<FindingDraft> = {}): FindingDraft {
  return {
    kind: "trend",
    topicId,
    title,
    summary: "Summary",
    body: { kind: "trend", description: "Description", basis: "Basis", evidence: posts.map((p, i) => evidence(p, `P${i + 1}`)) },
    evidenceLevel: "signal",
    independentCreators: 3,
    score: 60,
    lens: "momentum",
    sourceRunId: null,
    noveltyKey: themeKey(title),
    postIds: posts,
    ...over,
  };
}

beforeAll(async () => {
  const topics = await svc()
    .from("topics")
    .insert([
      { slug: `it-findings-${suffix}`, name: `IT findings ${suffix}`, status: "active", origin: "admin" },
      { slug: `it-findings-b-${suffix}`, name: `IT findings B ${suffix}`, status: "active", origin: "admin" },
    ])
    .select("id");
  expect(topics.error).toBeNull();
  [topicId, otherTopicId] = topics.data!.map((t) => t.id);

  const handle = `if_${suffix}`.slice(0, 15);
  const creator = await svc().from("creators").insert({ handle }).select("id").single();
  expect(creator.error).toBeNull();
  creatorId = creator.data!.id;

  const posts = await svc()
    .from("posts")
    .insert(
      [1, 2, 3, 4, 5, 6].map((n) => {
        const pid = snowflake(n * 3_600_000, 100 + n);
        return {
          platform_post_id: pid,
          creator_id: creatorId,
          url: `https://x.com/${handle}/status/${pid}`,
          text: `findings test post ${n}`,
          posted_at: new Date(Date.now() - n * 3_600_000).toISOString(),
        };
      }),
    )
    .select("id");
  expect(posts.error).toBeNull();
  postIds = posts.data!.map((p) => p.id);
});

afterAll(async () => {
  if (topicId) await svc().from("topics").delete().in("id", [topicId, otherTopicId]);
  if (creatorId) await svc().from("creators").delete().eq("id", creatorId);
});

describe("theme identity (pure)", () => {
  it("ignores word order, filler words and plurals", () => {
    expect(themeKey("The rise of AI agents")).toBe(themeKey("AI agent rise"));
    expect(titleSimilarity("AI Overviews are cutting clicks", "Clicks cut by AI Overviews")).toBeGreaterThanOrEqual(0.75);
    expect(titleSimilarity("Programmatic SEO pages", "Short video hooks")).toBe(0);
  });

  it("never merges posts or creators by resemblance", () => {
    const existing = [{ id: "a", novelty_key: "post:1", title: "Same title here", status: "active", evidence_level: "signal", first_seen_at: new Date().toISOString(), postIds: ["x", "y"] }];
    expect(matchExisting({ kind: "standout_post", noveltyKey: "post:2", title: "Same title here", postIds: ["x", "y"] }, existing)).toBeNull();
    expect(matchExisting({ kind: "standout_post", noveltyKey: "post:1", title: "Other", postIds: [] }, existing)?.id).toBe("a");
  });
});

describe("findings store", () => {
  it("stores an idea once and confirms it when found again in other words", async () => {
    const t0 = new Date();
    const first = await upsertFinding(trendDraft(`Founders sharing revenue screenshots ${suffix}`, postIds.slice(0, 3)), t0);
    expect(first.created).toBe(true);

    // Same words in another order → same idea.
    const t1 = new Date(t0.getTime() + 3_600_000);
    const again = await upsertFinding(
      trendDraft(`Revenue screenshots shared by founders ${suffix}`, postIds.slice(3, 5), { evidenceLevel: "demonstrated", score: 80 }),
      t1,
    );
    expect(again.created).toBe(false);
    expect(again.id).toBe(first.id);

    // Different words but the same evidence → same idea.
    const t2 = new Date(t0.getTime() + 7_200_000);
    const overlap = await upsertFinding(trendDraft(`Build in public numbers ${suffix}`, postIds.slice(3, 6), { evidenceLevel: "signal" }), t2);
    expect(overlap.created).toBe(false);
    expect(overlap.id).toBe(first.id);

    const stored = await getFinding(first.id);
    expect(stored?.evidenceLevel).toBe("demonstrated"); // an earned level is never lowered
    expect(stored?.evidenceCount).toBe(3);
    expect(stored?.firstSeenAt && new Date(stored.firstSeenAt).getTime()).toBe(t0.getTime());
    expect(stored?.lastConfirmedAt && new Date(stored.lastConfirmedAt).getTime()).toBe(t2.getTime());

    // A genuinely different idea is new.
    const other = await upsertFinding(trendDraft(`Short threads replacing long essays ${suffix}`, postIds.slice(0, 1)), t2);
    expect(other.created).toBe(true);
    expect(other.id).not.toBe(first.id);

    // The same idea under another topic is a separate finding.
    const elsewhere = await upsertFinding(trendDraft(`Founders sharing revenue screenshots ${suffix}`, postIds.slice(0, 3), { topicId: otherTopicId }), t2);
    expect(elsewhere.created).toBe(true);
  });

  it("lists current findings, respects hiding and expiry", async () => {
    const now = new Date();
    const listed = await listFindings({ topicIds: [topicId], kinds: ["trend"], limit: 50 }, now);
    expect(listed.length).toBe(2);
    expect(listed[0].score).toBeGreaterThanOrEqual(listed[1].score);
    expect(listed[0].topic?.id).toBe(topicId);
    expect(await listFindings({ topicIds: [], limit: 10 }, now)).toEqual([]);

    const counts = await countFindingsByTopic([topicId, otherTopicId], now);
    expect(counts.get(topicId)).toBe(2);
    expect(counts.get(otherTopicId)).toBe(1);

    // Hidden: not listed, and rediscovery does not bring it back.
    const target = listed[0];
    await setFindingHidden(target.id, true);
    expect((await listFindings({ topicIds: [topicId], limit: 50 }, now)).some((f) => f.id === target.id)).toBe(false);
    expect(await getFinding(target.id)).toBeNull();
    const rediscovered = await upsertFinding(trendDraft(target.title, postIds.slice(0, 2)), new Date());
    expect(rediscovered.suppressed).toBe(true);
    expect(rediscovered.created).toBe(false);
    expect((await listFindings({ topicIds: [topicId], limit: 50 }, new Date())).some((f) => f.id === target.id)).toBe(false);
    await setFindingHidden(target.id, false);

    // Past validity: not listed even before housekeeping runs; housekeeping then retires them.
    const future = new Date(now.getTime() + 40 * 86_400_000);
    expect(await listFindings({ topicIds: [topicId, otherTopicId], limit: 50 }, future)).toEqual([]);
    const mine = await svc().from("findings").select("id").in("topic_id", [topicId, otherTopicId]);
    const before = mine.data!.length;
    await svc().from("findings").update({ valid_until: new Date(now.getTime() - 1000).toISOString() }).in("topic_id", [topicId, otherTopicId]);
    expect(await expireFindings(now)).toBeGreaterThanOrEqual(before);
    const after = await svc().from("findings").select("status").in("topic_id", [topicId, otherTopicId]);
    expect(after.data!.every((f) => f.status === "expired")).toBe(true);
  });

  it("rejects a body that does not match its kind", async () => {
    await expect(
      upsertFinding({ ...trendDraft(`Mismatch ${suffix}`, []), body: { kind: "debate", positions: [], evidence: [] } }, new Date()),
    ).rejects.toThrow();
  });
});
