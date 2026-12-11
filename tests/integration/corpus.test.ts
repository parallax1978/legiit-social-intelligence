import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  assessPosts,
  bumpDemand,
  findReusableSearch,
  fingerprintSearch,
  followTopic,
  followerHistory,
  getAnalyses,
  getCohort,
  getCreator,
  getCreatorByHandle,
  getCreators,
  getLatestBaseline,
  getLatestBaselines,
  getPostByPlatformId,
  getPostFacts,
  getPosts,
  getTopic,
  getTopicBySlug,
  ingestOutcome,
  isBaselineFresh,
  linkTopics,
  listCreatorPosts,
  listTopics,
  listUserTopics,
  postsNeedingRefresh,
  quarantinePost,
  recallTopicPosts,
  recomputeBaseline,
  recordSearch,
  refreshTopicCounters,
  rememberWorkingQueries,
  resolveTopic,
  saveAnalyses,
  searchCreators,
  setTopicRelevance,
  similarityFilters,
  slugify,
  toEvidenceItem,
  touchCreatorCounters,
  unfollowTopic,
  type IngestInput,
  type IngestResult,
} from "@/lib/corpus";
import { FatalError } from "@/lib/errors";
import { isProvenExample } from "@/lib/intel/qualify";
import { postIdToDate } from "@/lib/intel/snowflake";
import type { Assessment } from "@/lib/intel/types";
import type { RawPostCandidate } from "@/lib/intel/validate";
import { DEFAULT_POLICY } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import { svc } from "@/lib/supabase/service";
import type { CallOutcome, SearchOutcome } from "@/lib/xai/types";

/**
 * The shared library against the local database.
 *
 * Every row this suite creates carries a random tag (creator handles, topic names) and is removed
 * again in afterAll; nothing else in the database is touched.
 *
 * Following a topic needs a real account id, so one test creates a throw-away account through the
 * auth service's own admin API and deletes it afterwards. That test only runs against a local
 * stack (see LOCAL_STACK), never against a project shared with anything else.
 */

const policy = DEFAULT_POLICY;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date();
const LOCAL_STACK = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "");

const tag = `t${randomUUID().replace(/-/g, "").slice(0, 7)}`;
const TAG = tag.toUpperCase();
const handle = {
  a: `${tag}_a`,
  b: `${tag}_b`,
  x: `${tag}xa`,
  small: `${tag}_s`,
  large: `${tag}_l`,
  other: `${tag}_o`,
  unusable: `${tag}_u`,
  m1: `${tag}_m1`,
  m2: `${tag}_m2`,
  m3: `${tag}_m3`,
};

const X_EPOCH = BigInt("1288834974657");
let serial = Math.floor(Math.random() * 3_000_000);

/** A valid X post id whose encoded publish time is exactly `date`. */
function idAt(date: Date): string {
  serial = (serial + 1) % 4_194_304;
  return String(((BigInt(date.getTime()) - X_EPOCH) << BigInt(22)) + BigInt(serial));
}

function ago(ms: number): Date {
  return new Date(NOW.getTime() - ms);
}

type Candidate = RawPostCandidate & { id: string; url: string; handle: string; text: string };
type CandidateFields = Omit<RawPostCandidate, "id" | "url" | "handle" | "text"> & { text?: string };

/** A post as a provider would transcribe it: an original, text-only post by `author`, published at `postedAt`. */
function candidate(author: string, postedAt: Date, fields: CandidateFields = {}): Candidate {
  const id = idAt(postedAt);
  const { text, ...rest } = fields;
  return {
    postedAt: postedAt.toISOString(),
    postType: "original",
    mediaType: "none",
    ...rest,
    id,
    url: `https://x.com/${author}/status/${id}`,
    handle: author,
    text: text ?? `${tag} field note ${id}`,
  };
}

function outcome(candidates: RawPostCandidate[], observedAt: Date, extra: Partial<SearchOutcome> = {}): SearchOutcome {
  return {
    usable: true,
    unusableReason: null,
    candidates,
    citations: candidates.map((c) => (typeof c.url === "string" ? c.url : "")).filter((u) => u !== ""),
    searchCalls: 1,
    postsFetched: candidates.length,
    usersFetched: null,
    toolCalls: [],
    leads: { next_queries: [], related_topics: [], creators: [] },
    notes: "",
    observedAt,
    profile: null,
    ...extra,
  };
}

const ledger: Array<{ callId: string; outcome: CallOutcome }> = [];
const discardedCalls: string[] = [];

async function ingest(o: SearchOutcome, callId: string | null, extra: Partial<IngestInput> = {}): Promise<IngestResult> {
  return ingestOutcome({
    outcome: o,
    callId,
    source: "search",
    discoveredVia: "research",
    policy,
    now: NOW,
    recordOutcome: async (id, counts) => {
      ledger.push({ callId: id, outcome: counts });
    },
    ...extra,
  });
}

function rows<T>(result: { data: T[] | null; error: { message: string } | null }): T[] {
  expect(result.error).toBeNull();
  return result.data ?? [];
}

async function postRow(id: string) {
  const found = rows(
    await svc()
      .from("posts")
      .select(
        "id, platform_post_id, creator_id, posted_at, views, likes, replies, reposts, quotes, bookmarks, author_followers, metrics_observed_at, observation_count, evidence, status, classification, assessment, assessed_at, performance_score",
      )
      .eq("id", id),
  );
  expect(found).toHaveLength(1);
  return found[0];
}

async function observationsOf(postId: string) {
  return rows(
    await svc().from("post_observations").select("observed_at, views, likes, source, provider_call_id, cited, flags").eq("post_id", postId).order("observed_at", { ascending: true }),
  );
}

async function creatorRows(handleLower: string) {
  return rows(
    await svc()
      .from("creators")
      .select(
        "id, handle, display_name, bio, followers, following, verified_type, platform_user_id, followers_observed_at, profile_observed_at, post_count, qualified_post_count, outlier_post_count, latest_baseline_id, baseline_checked_at, status",
      )
      .eq("handle_lower", handleLower),
  );
}

async function topicRow(id: string) {
  const found = rows(
    await svc()
      .from("topics")
      .select("id, slug, name, description, status, aliases, guidance, demand_score, follower_count, research_count, post_count, qualified_post_count, cohort, cohort_computed_at, merged_into")
      .eq("id", id),
  );
  expect(found).toHaveLength(1);
  return found[0];
}

function time(value: string | null): number | null {
  return value === null ? null : new Date(value).getTime();
}

// Moments at which the provider responses in this suite "completed".
const T_OBS1 = ago(3 * HOUR);
const T_MID = ago(2 * HOUR);
const T_OBS2 = ago(1 * HOUR);
const T_OBS3 = ago(30 * 60_000);
const T_OBS4 = ago(10 * 60_000);
const T_TIMELINE = ago(5 * 60_000);

// The first response: three good posts, one the provider did not cite, and one repeated.
const cA = candidate(handle.a, ago(30 * HOUR), { views: 1500, likes: 20, reposts: null, authorFollowers: 800, displayName: "Tester A" });
const cB = candidate(handle.b, ago(20 * HOUR), { views: 0, likes: 3 });
const cX = candidate(handle.x, ago(10 * HOUR), { views: 1000, likes: 10 });
const cUncited = candidate(handle.a, ago(9 * HOUR), { views: 99 });
const call1 = randomUUID();
const firstOutcome = outcome([cA, cB, cX, cUncited, { ...cA, views: null, likes: null }], T_OBS1, { citations: [cA.url, cB.url, cX.url] });

// State shared by the tests below, which run in order.
const ids = { a: "", b: "", x: "", loose: "", breakout: "", smallQuiet: "", largeOrdinary: "", small: "", large: "" };
let smallPostIds: string[] = [];
let largePostIds: string[] = [];
const topicIds: string[] = [];
const fingerprints: string[] = [];
const userIds: string[] = [];
const assessments = new Map<string, Assessment>();

afterAll(async () => {
  const db = svc();
  if (fingerprints.length > 0) await db.from("search_ledger").delete().in("fingerprint", fingerprints);
  for (const userId of userIds) await db.auth.admin.deleteUser(userId);
  if (topicIds.length > 0) await db.from("topics").delete().in("id", topicIds);
  await db.from("topics").delete().like("slug", `${tag}-%`);
  // Removing the creators removes their posts, observations, snapshots, baselines and analyses with them.
  await db.from("creators").delete().like("handle_lower", `${tag}%`);
  for (const callId of discardedCalls) await db.from("system_events").delete().eq("source", "corpus.ingest").contains("detail", { callId });
  if (ids.x) await db.from("system_events").delete().eq("source", "corpus.posts").contains("detail", { postId: ids.x });
});

describe("ingestion gate", () => {
  it("stores validated posts, creators and observations from a provider response", async () => {
    const result = await ingest(firstOutcome, call1);

    expect(result.stored).toBe(true);
    expect(result.discardReason).toBeNull();
    expect(result).toMatchObject({ candidates: 5, accepted: 3, rejected: 1, duplicates: 1 });
    expect(result.rejections).toEqual({ not_cited: 1 });
    expect(result.posts.map((p) => p.platformPostId)).toEqual([cA.id, cB.id, cX.id]);
    expect(result.posts.map((p) => p.handle)).toEqual([handle.a, handle.b, handle.x]);
    expect(result.posts.every((p) => p.isNew)).toBe(true);
    expect(result.postIds).toEqual(result.posts.map((p) => p.id));
    expect(result.newPostIds).toEqual(result.postIds);
    expect(result.creatorIds).toHaveLength(3);
    expect([...result.newCreatorIds].sort()).toEqual([...result.creatorIds].sort());
    [ids.a, ids.b, ids.x] = result.postIds;

    // The publish time comes from the post id, never from the response.
    const a = await postRow(ids.a);
    expect(time(a.posted_at)).toBe(postIdToDate(cA.id)?.getTime());
    expect(time(a.posted_at)).toBe(ago(30 * HOUR).getTime());
    expect(a).toMatchObject({
      platform_post_id: cA.id,
      views: 1500,
      likes: 20,
      replies: null,
      reposts: null,
      quotes: null,
      bookmarks: null,
      author_followers: 800,
      observation_count: 1,
      evidence: "provider_reported",
      status: "active",
      classification: null,
      assessment: null,
      performance_score: null,
    });
    expect(time(a.metrics_observed_at)).toBe(T_OBS1.getTime());

    // A number that was not observed is null: zero views means "not reported", it is never a fact.
    const b = await postRow(ids.b);
    expect(b).toMatchObject({ views: null, likes: 3, replies: null, author_followers: null, observation_count: 1 });
    const bLooks = await observationsOf(ids.b);
    expect(bLooks).toHaveLength(1);
    expect(bLooks[0]).toMatchObject({ views: null, likes: 3, source: "search", provider_call_id: call1, cited: true });
    expect(bLooks[0].flags).toContain("views_zero_treated_unknown");
    expect(time(bLooks[0].observed_at)).toBe(T_OBS1.getTime());

    const [creatorA] = await creatorRows(handle.a);
    expect(creatorA).toMatchObject({ handle: handle.a, display_name: "Tester A", followers: 800, following: null, status: "active", profile_observed_at: null });
    expect(time(creatorA.followers_observed_at)).toBe(T_OBS1.getTime());
    const [creatorB] = await creatorRows(handle.b);
    expect(creatorB).toMatchObject({ followers: null, followers_observed_at: null, display_name: null });

    // Follower history only gets a point where a count was actually seen.
    const snapshots = rows(await svc().from("creator_snapshots").select("creator_id, followers, provider_call_id, source").in("creator_id", result.creatorIds));
    expect(snapshots).toEqual([{ creator_id: creatorA.id, followers: 800, provider_call_id: call1, source: "search" }]);

    expect(ledger).toEqual([{ callId: call1, outcome: { candidates: 5, newPosts: 3, duplicatePosts: 1, newCreators: 3, rejectedItems: 1 } }]);
  });

  it("reads stored posts back with their author, in the order asked for", async () => {
    const posts = await getPosts([ids.x, "not-an-id", ids.a, randomUUID(), ids.b, ids.a]);
    expect(posts.map((p) => p.id)).toEqual([ids.x, ids.a, ids.b]);
    const a = posts[1];
    expect(a).toMatchObject({
      platform: "x",
      platformPostId: cA.id,
      handle: handle.a,
      displayName: "Tester A",
      followers: 800,
      url: cA.url,
      text: cA.text,
      postType: "original",
      mediaType: "none",
      observationCount: 1,
      evidence: "provider_reported",
      classification: null,
      assessment: null,
      score: null,
    });
    expect(a.postedAt.getTime()).toBe(postIdToDate(cA.id)?.getTime());
    expect(a.observedAt?.getTime()).toBe(T_OBS1.getTime());
    expect(a.metrics).toEqual({ views: 1500, likes: 20, replies: null, reposts: null, quotes: null, bookmarks: null });
    expect(posts[2].metrics).toEqual({ views: null, likes: 3, replies: null, reposts: null, quotes: null, bookmarks: null });
    expect(posts[2].followers).toBeNull();

    expect((await getPostByPlatformId(cA.id))?.id).toBe(ids.a);
    expect(await getPostByPlatformId(idAt(ago(5 * DAY)))).toBeNull();
    expect(await getPostByPlatformId("not a post id")).toBeNull();
    expect(await getPosts([])).toEqual([]);
  });

  it("is safe to run twice for the same response", async () => {
    const again = await ingest(firstOutcome, call1);
    expect(again.stored).toBe(true);
    expect(again.postIds).toEqual([ids.a, ids.b, ids.x]);
    expect(again).toMatchObject({ candidates: 5, accepted: 3, rejected: 1, duplicates: 1 });
    expect(again.newPostIds).toEqual(again.postIds); // still the posts this response discovered
    expect(again.newCreatorIds).toEqual([]);

    for (const id of [ids.a, ids.b, ids.x]) {
      expect(await observationsOf(id)).toHaveLength(1);
      expect(await postRow(id)).toMatchObject({ observation_count: 1, evidence: "provider_reported" });
    }
    expect(rows(await svc().from("posts").select("id").in("platform_post_id", [cA.id, cB.id, cX.id, cUncited.id]))).toHaveLength(3);
    expect(rows(await svc().from("creators").select("id").like("handle_lower", `${tag}%`))).toHaveLength(3);
    expect(rows(await svc().from("creator_snapshots").select("id").in("creator_id", again.creatorIds))).toHaveLength(1);

    // A response without a ledger row is recognised by its observation time instead. An id that
    // is not a ledger id counts as "no ledger row" and is never passed on.
    const loose = outcome([candidate(handle.b, ago(8 * HOUR), { views: 700, likes: 9 })], T_OBS2);
    const first = await ingest(loose, null);
    const second = await ingest(loose, "not-a-ledger-id");
    expect(first.newPostIds).toHaveLength(1);
    expect(second.postIds).toEqual(first.postIds);
    [ids.loose] = first.postIds;
    const looks = await observationsOf(ids.loose);
    expect(looks).toHaveLength(1);
    expect(looks[0]).toMatchObject({ views: 700, likes: 9, provider_call_id: null });
    expect(ledger.map((l) => l.callId)).toEqual([call1, call1]);
  });

  it("stores nothing from an unusable response", async () => {
    const call = randomUUID();
    const unusable = outcome([candidate(handle.unusable, ago(6 * HOUR), { views: 5000 })], T_OBS1, { usable: false, unusableReason: "nothing_fetched" });
    const result = await ingest(unusable, call);
    expect(result).toMatchObject({ stored: false, discardReason: "nothing_fetched", postIds: [], newPostIds: [], creatorIds: [], newCreatorIds: [], accepted: 0, posts: [] });
    expect(await creatorRows(handle.unusable)).toEqual([]);
    expect(ledger.find((l) => l.callId === call)?.outcome).toMatchObject({ newPosts: 0, newCreators: 0 });
  });

  it("discards a mostly invalid response as a whole and logs counts only", async () => {
    const call = randomUUID();
    discardedCalls.push(call);
    const valid = candidate(handle.m1, ago(6 * HOUR), { views: 5000, text: `${tag} SECRET-MARKER text that must never be logged` });
    // Four candidates whose claimed author contradicts their own link: the mark of an invented response.
    const invented = [1, 2, 3, 4].map((n) => ({ ...candidate(handle.m3, ago((6 + n) * HOUR), { views: 100 * n }), handle: handle.m2 }));
    const result = await ingest(outcome([valid, ...invented], T_OBS1), call);

    expect(result).toMatchObject({ stored: false, discardReason: "mostly_invalid", candidates: 5, accepted: 0, rejected: 5, postIds: [], creatorIds: [] });
    expect(result.rejections).toEqual({ handle_mismatch: 4, discarded_with_response: 1 });
    for (const h of [handle.m1, handle.m2, handle.m3]) expect(await creatorRows(h)).toEqual([]);
    expect(rows(await svc().from("posts").select("id").eq("platform_post_id", valid.id))).toEqual([]);
    expect(ledger.find((l) => l.callId === call)?.outcome).toEqual({ candidates: 5, newPosts: 0, duplicatePosts: 0, newCreators: 0, rejectedItems: 5 });

    const events = rows(await svc().from("system_events").select("level, code, message, detail").eq("source", "corpus.ingest").contains("detail", { callId: call }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: "warn", code: "response_discarded" });
    expect(events[0].detail).toMatchObject({ candidates: 5, passed: 1, failed: 4, reasons: { handle_mismatch: 4 } });
    expect(JSON.stringify(events[0])).not.toContain("SECRET-MARKER");
    expect(JSON.stringify(events[0])).not.toContain("field note");
  });

  it("leaves out posts published before the requested window", async () => {
    const old = candidate(handle.b, ago(40 * HOUR), { views: 4000 });
    const result = await ingest(outcome([old], T_OBS1), randomUUID(), { notBefore: ago(24 * HOUR) });
    expect(result).toMatchObject({ stored: true, accepted: 0, rejected: 1, postIds: [] });
    expect(result.rejections).toEqual({ too_old: 1 });
    expect(await getPostByPlatformId(old.id)).toBeNull();
  });

  it("confirms a post when a second, later look agrees with the first", async () => {
    const call = randomUUID();
    const result = await ingest(outcome([{ ...cA, views: 1800, likes: 26, replies: 2 }], T_OBS2), call);
    expect(result.postIds).toEqual([ids.a]);
    expect(result.newPostIds).toEqual([]);
    expect(result.posts[0].isNew).toBe(false);
    expect(result.newCreatorIds).toEqual([]);

    const a = await postRow(ids.a);
    expect(a).toMatchObject({ views: 1800, likes: 26, replies: 2, observation_count: 2, evidence: "corroborated" });
    expect(time(a.metrics_observed_at)).toBe(T_OBS2.getTime());
    expect((await getPosts([ids.a]))[0]).toMatchObject({ evidence: "corroborated", observationCount: 2 });
    expect(ledger.find((l) => l.callId === call)?.outcome).toEqual({ candidates: 1, newPosts: 0, duplicatePosts: 1, newCreators: 0, rejectedItems: 0 });
    // The same follower count an hour later is not a new point in the creator's history.
    expect(rows(await svc().from("creator_snapshots").select("id").in("creator_id", result.creatorIds))).toHaveLength(1);

    // Two looks that agree give a measured velocity: 300 more views in two hours.
    const facts = (await getPostFacts([ids.a])).get(ids.a)?.facts;
    expect(facts?.metrics.views).toBe(1800);
    expect((facts?.observations ?? []).map((o) => [o.observedAt.getTime(), o.views])).toEqual([[T_OBS1.getTime(), 1500]]);
    const assessed = await assessPosts([ids.a], { topicId: null, policy, now: NOW });
    expect(assessed.get(ids.a)?.facts.observedVelocity).toBe(150);
    expect(assessed.get(ids.a)?.reasons).not.toContain("inconsistent_observations");
  });

  it("keeps a clearly lower later look on record without letting it replace confirmed numbers", async () => {
    await ingest(outcome([{ ...cA, views: 300, likes: 27 }], T_OBS3), randomUUID());

    const a = await postRow(ids.a);
    expect(a).toMatchObject({ views: 1800, observation_count: 3, evidence: "corroborated" });
    expect(time(a.metrics_observed_at)).toBe(T_OBS2.getTime());
    const looks = await observationsOf(ids.a);
    expect(looks.map((l) => l.views)).toEqual([1500, 1800, 300]);
    expect(looks[2].flags).toEqual(expect.arrayContaining(["views_regressed", "rejected"]));

    // The rejected look is not part of what the qualification engine sees.
    const facts = (await getPostFacts([ids.a])).get(ids.a)?.facts;
    expect(facts?.metrics.views).toBe(1800);
    expect(facts?.observedAt?.getTime()).toBe(T_OBS2.getTime());
    expect(facts?.authorFollowers).toBe(800);
    expect((facts?.observations ?? []).map((o) => [o.observedAt.getTime(), o.views])).toEqual([[T_OBS1.getTime(), 1500]]);
  });

  it("accepts the lower number once another look agrees with it, and withdraws the confirmation", async () => {
    await ingest(outcome([{ ...cA, views: 320, likes: 27 }], T_OBS4), randomUUID());

    const a = await postRow(ids.a);
    expect(a).toMatchObject({ views: 320, observation_count: 4, evidence: "provider_reported" });
    expect(time(a.metrics_observed_at)).toBe(T_OBS4.getTime());
    const looks = await observationsOf(ids.a);
    expect(looks[3].flags).toContain("views_regressed");
    expect(looks[3].flags).not.toContain("rejected");

    // Readings that disagree are never turned into a growth rate.
    const assessed = await assessPosts([ids.a], { topicId: null, policy, now: NOW });
    const assessment = assessed.get(ids.a);
    expect(assessment?.facts.observedVelocity).toBeNull();
    expect(assessment?.reasons).toContain("inconsistent_observations");
  });

  it("flags a clear drop on numbers that were never confirmed, without promoting the post", async () => {
    await ingest(outcome([{ ...cX, views: 400, likes: 11 }], T_OBS2), randomUUID());
    expect(await postRow(ids.x)).toMatchObject({ views: 400, likes: 11, observation_count: 2, evidence: "provider_reported" });
    const looks = await observationsOf(ids.x);
    expect(looks[1].flags).toContain("views_regressed");
    expect(looks[1].flags).not.toContain("rejected");
  });

  it("handles an older look that arrives late", async () => {
    const loose = (await getPosts([ids.loose]))[0];
    const look = (views: number, likes: number): RawPostCandidate => ({ id: loose.platformPostId, url: loose.url, handle: loose.handle, text: loose.text, views, likes });

    // It agrees with the newer numbers: kept, counted as confirmation, and the newer numbers stay current.
    await ingest(outcome([look(650, 8)], T_OBS1), randomUUID());
    expect(await postRow(ids.loose)).toMatchObject({ views: 700, likes: 9, observation_count: 2, evidence: "corroborated" });
    expect((await observationsOf(ids.loose))[0].flags).toEqual(["out_of_order"]);

    // It claims far more views than the post had an hour later: kept on record, never used.
    await ingest(outcome([look(9000, 8)], T_MID), randomUUID());
    const row = await postRow(ids.loose);
    expect(row).toMatchObject({ views: 700, likes: 9, observation_count: 3, evidence: "corroborated" });
    expect(time(row.metrics_observed_at)).toBe(T_OBS2.getTime());
    const looks = await observationsOf(ids.loose);
    expect(looks.map((l) => l.views)).toEqual([650, 9000, 700]);
    expect(looks[1].flags).toEqual(expect.arrayContaining(["out_of_order", "rejected"]));
    const facts = (await getPostFacts([ids.loose])).get(ids.loose)?.facts;
    expect((facts?.observations ?? []).map((o) => o.views)).toEqual([650]);
  });

  it("keeps a post with the account it was first stored under", async () => {
    const result = await ingest(outcome([{ id: cA.id, url: `https://x.com/${handle.b}/status/${cA.id}`, handle: handle.b, text: cA.text, views: 330, likes: 27 }], T_TIMELINE), randomUUID());
    expect(result.posts).toEqual([{ id: ids.a, platformPostId: cA.id, creatorId: (await creatorRows(handle.a))[0].id, handle: handle.a, isNew: false }]);
    expect(result.creatorIds).toEqual([result.posts[0].creatorId]);
    const looks = await observationsOf(ids.a);
    expect(looks[looks.length - 1].flags).toContain("author_mismatch");
    expect((await getPosts([ids.a]))[0]).toMatchObject({ handle: handle.a, url: cA.url });
    // A reading under another author never changes the post's numbers or confirms them.
    expect(looks[looks.length - 1].flags).toContain("rejected");
    expect((await postRow(ids.a)).views).not.toBe(330);
  });

  it("never stores a post that was taken down on request before it was ever stored", async () => {
    const gone = candidate(handle.m1, ago(3 * HOUR), { views: 4200 });
    const request = rows(
      await svc().from("removal_requests").insert({ kind: "post", reference: `https://x.com/i/status/${gone.id}`, status: "done", resolved_at: new Date().toISOString() }).select("id"),
    )[0] as { id: string };
    try {
      const result = await ingest(outcome([gone], T_OBS1), randomUUID());
      expect(result.rejections).toMatchObject({ blocked_post: 1 });
      expect(rows(await svc().from("posts").select("id").eq("platform_post_id", gone.id))).toEqual([]);
    } finally {
      await svc().from("removal_requests").delete().eq("id", request.id);
    }
  });

  it("brings back a post that had become unavailable when it is seen again", async () => {
    rows(await svc().from("posts").update({ status: "unavailable", status_reason: "not found" }).eq("id", ids.loose).select("id"));
    expect(await getPosts([ids.loose])).toEqual([]);
    const loose = await postRow(ids.loose);
    const author = rows(await svc().from("creators").select("handle").eq("id", loose.creator_id))[0].handle;
    await ingest(outcome([{ id: loose.platform_post_id, url: `https://x.com/${author}/status/${loose.platform_post_id}`, handle: author, text: "seen again", views: 720, likes: 9 }], T_OBS4), randomUUID());
    expect(await postRow(ids.loose)).toMatchObject({ status: "active", views: 720, observation_count: 4 });
    expect(await getPosts([ids.loose])).toHaveLength(1);
  });

  it("never writes to a quarantined post again and hides it from readers", async () => {
    expect(await quarantinePost(ids.x, "numbers look invented")).toBe(true);
    expect(await quarantinePost(randomUUID(), "unknown post")).toBe(false);
    expect(await quarantinePost("not-an-id", "unknown post")).toBe(false);
    expect(await getPosts([ids.x])).toEqual([]);
    expect(await getPostByPlatformId(cX.id)).toBeNull();
    expect((await getPostFacts([ids.x])).size).toBe(0);
    expect((await assessPosts([ids.x], { topicId: null, policy, now: NOW })).size).toBe(0);

    const result = await ingest(outcome([{ ...cX, views: 90_000, likes: 500 }], T_OBS4), randomUUID());
    expect(result).toMatchObject({ stored: true, accepted: 0, rejected: 1, postIds: [], creatorIds: [] });
    expect(result.rejections).toEqual({ blocked_post: 1 });
    expect(await postRow(ids.x)).toMatchObject({ status: "quarantined", views: 400, observation_count: 2, classification: null });
  });
});

describe("creators, baselines and qualification", () => {
  const smallViews = [250, 280, 300, 310, 290, 330, 270, 300, 320, 305];
  const largeViews = [48_000, 52_000, 50_000, 47_000, 55_000, 51_000, 49_000, 53_000, 50_500, 46_000];
  // A small account's ordinary fortnight (the first post got a single like), then one post that travelled.
  const smallHistory = smallViews.map((views, i) => candidate(handle.small, ago((i + 4) * DAY), { views, likes: i === 0 ? 1 : Math.round(views * 0.01), authorFollowers: 900 }));
  const breakout = candidate(handle.small, ago(60 * HOUR), { views: 30_000, likes: 600, authorFollowers: 900, text: `${tag} the post that travelled` });
  const quoted = candidate(handle.other, ago(50 * HOUR), { views: 900_000, likes: 9000 });
  // A big account whose every post reaches about fifty thousand people.
  const largeHistory = largeViews.map((views, i) =>
    candidate(handle.large, ago((i + 4) * DAY), { views, likes: Math.round(views * 0.01), replies: Math.round(views * 0.002), authorFollowers: 2_000_000 }),
  );
  const largeOrdinary = candidate(handle.large, ago(72 * HOUR), { views: 50_000, likes: 700, authorFollowers: 2_000_000 });
  const smallCall = randomUUID();

  it("ingests an account timeline: only the account's own posts, plus its profile", async () => {
    const result = await ingest(
      outcome([...smallHistory, breakout, quoted], T_TIMELINE, {
        profile: { handle: `@${handle.small}`, displayName: "Small Maker", bio: "Writes about widgets.", followers: 900, following: 120, verifiedType: "Blue", userId: "1234567890" },
      }),
      smallCall,
      { source: "timeline", discoveredVia: "baseline", onlyHandle: `@${handle.small.toUpperCase()}` },
    );
    expect(result).toMatchObject({ stored: true, candidates: 12, accepted: 11, rejected: 1 });
    expect(result.rejections).toEqual({ other_handle: 1 });
    expect(new Set(result.posts.map((p) => p.handle))).toEqual(new Set([handle.small]));
    expect(result.creatorIds).toHaveLength(1);
    [ids.small] = result.creatorIds;
    smallPostIds = result.postIds;
    ids.smallQuiet = result.postIds[0];
    ids.breakout = result.postIds[10];

    expect(await creatorRows(handle.other)).toEqual([]);
    const [creator] = await creatorRows(handle.small);
    expect(creator).toMatchObject({ id: ids.small, display_name: "Small Maker", bio: "Writes about widgets.", followers: 900, following: 120, verified_type: "blue", platform_user_id: "1234567890" });
    expect(time(creator.profile_observed_at)).toBe(T_TIMELINE.getTime());
    expect((await observationsOf(ids.breakout))[0]).toMatchObject({ source: "timeline", provider_call_id: smallCall, views: 30_000, cited: true });

    const large = await ingest(outcome([...largeHistory, largeOrdinary], T_TIMELINE), randomUUID(), { source: "timeline", discoveredVia: "baseline", onlyHandle: handle.large });
    expect(large.accepted).toBe(11);
    [ids.large] = large.creatorIds;
    largePostIds = large.postIds;
    ids.largeOrdinary = large.postIds[10];

    // A profile for a different account than the one asked for is not stored.
    const wrong = await ingest(outcome([], T_TIMELINE, { profile: { handle: handle.a, displayName: "Somebody Else", followers: 5 } }), randomUUID(), { source: "profile", onlyHandle: handle.large });
    expect(wrong).toMatchObject({ stored: true, accepted: 0, creatorIds: [] });
    expect((await creatorRows(handle.a))[0]).toMatchObject({ display_name: "Tester A", followers: 800 });

    await expect(ingest(outcome([], T_TIMELINE), null, { onlyHandle: "not a handle" })).rejects.toBeInstanceOf(FatalError);
  });

  it("applies a fetched profile to a creator the library already knows", async () => {
    const [before] = await creatorRows(handle.a);
    expect(before).toMatchObject({ followers: 800, bio: null, profile_observed_at: null });
    const result = await ingest(
      // Counts arrive as text, "following: 0" is how a hidden count comes back, and the rest is noise.
      outcome([], T_TIMELINE, { profile: { handle: `@${handle.a}`, displayName: "Tester A, renamed", bio: "Tests things.", followers: "1,250", following: 0, verifiedType: "not a type!", userId: "abc" } }),
      randomUUID(),
      { source: "profile", discoveredVia: "grade", onlyHandle: handle.a },
    );
    expect(result).toMatchObject({ stored: true, accepted: 0, postIds: [], creatorIds: [before.id], newCreatorIds: [] });

    const [after] = await creatorRows(handle.a);
    expect(after).toMatchObject({ handle: handle.a, display_name: "Tester A, renamed", bio: "Tests things.", followers: 1250, following: null, verified_type: null, platform_user_id: null, status: "active" });
    expect(time(after.profile_observed_at)).toBe(T_TIMELINE.getTime());
    expect(time(after.followers_observed_at)).toBe(T_TIMELINE.getTime());
    // A different count is a new point in the follower history; the unchanged counts in between were not.
    expect(await followerHistory(before.id)).toEqual([
      { observedAt: T_OBS1, followers: 800, following: null },
      { observedAt: T_TIMELINE, followers: 1250, following: null },
    ]);
  });

  it("computes an account baseline from the stored posts and keeps its sample", async () => {
    expect(await getLatestBaseline(ids.small)).toBeNull();
    const stored = await recomputeBaseline(ids.small, { policy, now: NOW, providerCallId: smallCall });
    expect(stored.creatorId).toBe(ids.small);
    expect(stored.baseline).toMatchObject({ reliability: "reliable", sampleSize: 11, medianViews: 300, windowDays: policy.qualification.baselineWindowDays });
    expect(stored.baseline.computedAt.getTime()).toBe(NOW.getTime());
    expect(stored.baseline.sample).toHaveLength(11);
    expect(stored.baseline.sample.map((s) => s.id)).toContain(breakout.id);

    const saved = rows(await svc().from("creator_baselines").select("id, sample_size, sample_post_ids, sample, provider_call_id, method").eq("creator_id", ids.small));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ id: stored.id, sample_size: 11, provider_call_id: smallCall });
    expect([...saved[0].sample_post_ids].sort()).toEqual([...smallHistory.map((c) => c.id), breakout.id].sort());
    expect(saved[0].sample).toEqual(expect.arrayContaining([expect.objectContaining({ id: breakout.id, views: 30_000, likes: 600, post_type: "original" })]));

    const [creator] = await creatorRows(handle.small);
    expect(creator.latest_baseline_id).toBe(stored.id);
    expect(time(creator.baseline_checked_at)).toBe(NOW.getTime());

    expect((await getLatestBaseline(ids.small))?.id).toBe(stored.id);
    const latest = await getLatestBaselines([ids.small, ids.large, randomUUID()]);
    expect([...latest.keys()]).toEqual([ids.small]);
    expect(latest.get(ids.small)?.baseline).toEqual(stored.baseline);

    expect(isBaselineFresh(stored, policy, NOW)).toBe(true);
    expect(isBaselineFresh(stored, policy, new Date(NOW.getTime() + (policy.cache.baselineFreshDays + 1) * DAY))).toBe(false);
    expect(isBaselineFresh(null, policy, NOW)).toBe(false);

    const large = await recomputeBaseline(ids.large, { policy, now: NOW });
    expect(large.baseline).toMatchObject({ reliability: "reliable", sampleSize: 11 });
    await expect(recomputeBaseline(randomUUID(), { policy, now: NOW })).rejects.toMatchObject({ name: "FatalError", code: "creator_not_found" });
  });

  it("classes a post far above its creator's usual as a breakout, and a big account's ordinary post as typical", async () => {
    const assessed = await assessPosts([ids.breakout, ids.smallQuiet, ids.largeOrdinary, randomUUID()], { topicId: null, policy, now: NOW });
    expect([...assessed.keys()].sort()).toEqual([ids.breakout, ids.smallQuiet, ids.largeOrdinary].sort());

    // Thirty thousand views against a usual three hundred (the post itself is left out of its own yardstick).
    const top = assessed.get(ids.breakout);
    expect(top?.classification).toBe("verified_outlier");
    expect(top?.facts).toMatchObject({ baselineSample: 10, baselineReliability: "reliable", baselineMedianViews: 300, outlierRatio: 100, nicheSource: "prior" });
    expect(top?.flags.exceptional).toBe(true);
    expect(top && isProvenExample(top)).toBe(true);

    // Fifty thousand views is strong reach, but it is what this account always gets.
    const ordinary = assessed.get(ids.largeOrdinary);
    expect(ordinary?.classification).toBe("high_performer");
    expect(ordinary?.flags).toMatchObject({ typicalForAccount: true, belowAccountUsual: false });
    expect(ordinary && isProvenExample(ordinary)).toBe(false);
    expect(ordinary?.summary).toMatch(/Normal for this account/);

    expect(assessed.get(ids.smallQuiet)?.classification).toBe("unqualified");

    // The result is stored on the post, and nothing else about the post changed.
    const row = await postRow(ids.breakout);
    expect(row).toMatchObject({ classification: "verified_outlier", performance_score: top?.score, views: 30_000, likes: 600, observation_count: 1, platform_post_id: breakout.id, creator_id: ids.small, status: "active" });
    expect(row.assessment).toEqual(JSON.parse(JSON.stringify(top)));
    expect(time(row.assessed_at)).toBe(NOW.getTime());
    expect(time(row.posted_at)).toBe(postIdToDate(breakout.id)?.getTime());

    const [post] = await getPosts([ids.breakout]);
    expect(post.text).toBe(`${tag} the post that travelled`);
    expect(post.classification).toBe("verified_outlier");
    expect(post.assessment).toEqual(top);
    expect(post.score).toBe(top?.score);
    expect(post.assessedAt?.getTime()).toBe(NOW.getTime());

    const item = toEvidenceItem(post, { alias: "P1", relevance: 0.9, role: "example" });
    expect(item).toMatchObject({ post_id: ids.breakout, handle: handle.small, classification: "verified_outlier", performance: top?.summary, evidence_kind: "provider_reported", followers: 900, relevance: 0.9 });
    expect(item.facts).toMatchObject({ outlier_ratio: 100, baseline_sample: 10, observation_count: 1 });
    const [unassessed] = await getPosts([smallPostIds[1]]);
    expect(() => toEvidenceItem(unassessed, { alias: "P2", relevance: 0.9, role: "example" })).toThrowError(FatalError);
  });

  it("recounts creator counters and finds creators", async () => {
    await touchCreatorCounters([ids.small, ids.large, randomUUID()]);
    const [small] = await creatorRows(handle.small);
    expect(small).toMatchObject({ handle: handle.small, display_name: "Small Maker", followers: 900, post_count: 11, qualified_post_count: 1, outlier_post_count: 1 });
    const [large] = await creatorRows(handle.large);
    expect(large).toMatchObject({ post_count: 11, qualified_post_count: 1, outlier_post_count: 0 });

    expect(await getCreator(ids.small)).toMatchObject({
      id: ids.small,
      handle: handle.small,
      displayName: "Small Maker",
      bio: "Writes about widgets.",
      followers: 900,
      following: 120,
      verifiedType: "blue",
      postCount: 11,
      qualifiedPostCount: 1,
      outlierPostCount: 1,
      latestBaselineId: small.latest_baseline_id,
    });
    expect((await getCreators([ids.large, "not-an-id", ids.small])).map((c) => c.id)).toEqual([ids.large, ids.small]);
    expect(await getCreator(randomUUID())).toBeNull();
    expect((await getCreatorByHandle(`@${handle.small.toUpperCase()}`))?.id).toBe(ids.small);
    expect(await getCreatorByHandle("no such handle!")).toBeNull();

    // Best matches first, by audience size. The underscore is matched literally: the handle
    // written without one is not a match.
    expect((await searchCreators(`${tag}_`, 10)).map((c) => c.handle)).toEqual([handle.large, handle.a, handle.small, handle.b]);
    expect((await searchCreators(`${tag}_`, 2)).map((c) => c.handle)).toEqual([handle.large, handle.a]);
    expect((await searchCreators("tester a, renamed", 100)).map((c) => c.handle)).toContain(handle.a);
    expect((await searchCreators(`@${handle.small}`, 5)).map((c) => c.handle)).toEqual([handle.small]);
    expect((await searchCreators("small maker", 100)).some((c) => c.id === ids.small)).toBe(true);
    // A wildcard is searched for as the character it is.
    expect((await searchCreators("%", 100)).every((c) => (c.displayName ?? "").includes("%"))).toBe(true);
    expect(await searchCreators("   ", 5)).toEqual([]);
    expect(await searchCreators(tag, 0)).toEqual([]);

    expect(await followerHistory(ids.small)).toEqual([{ observedAt: T_TIMELINE, followers: 900, following: 120 }]);
    expect(await followerHistory(randomUUID())).toEqual([]);

    const recent = await listCreatorPosts(ids.small, { since: ago(30 * DAY), limit: 5 });
    expect(recent).toHaveLength(5);
    expect(recent[0].id).toBe(ids.breakout);
    expect(recent.every((p, i) => i === 0 || p.postedAt.getTime() <= recent[i - 1].postedAt.getTime())).toBe(true);
    expect(await listCreatorPosts(ids.small, { since: ago(30 * DAY), limit: 50 })).toHaveLength(11);
    expect(await listCreatorPosts(ids.small, { since: ago(2 * DAY), limit: 5 })).toEqual([]);
  });

  it("lists promising recent posts that are due for another look", async () => {
    // Strong reach from an account without any history to compare against: worth another look.
    const strong = await ingest(outcome([candidate(handle.a, ago(30 * HOUR), { views: 20_000, likes: 300 })], T_TIMELINE), randomUUID());
    const [strongId] = strong.postIds;
    expect((await assessPosts([strongId], { topicId: null, policy, now: NOW })).get(strongId)).toMatchObject({
      classification: "high_performer",
      flags: { typicalForAccount: false, belowAccountUsual: false, needsBaseline: true },
    });

    const due = await postsNeedingRefresh({ maxAgeDays: 7, minIntervalMinutes: 0, limit: 5000 }, NOW);
    const dueIds = new Set(due.map((p) => p.id));
    expect(dueIds.has(ids.breakout)).toBe(true);
    expect(dueIds.has(strongId)).toBe(true);
    expect(dueIds.has(ids.largeOrdinary)).toBe(false); // an account's ordinary result is not worth re-checking
    expect(dueIds.has(ids.smallQuiet)).toBe(false);
    expect(dueIds.has(smallPostIds[1])).toBe(false); // never assessed
    expect(due.every((p) => p.classification === "emerging" || p.classification === "verified_outlier" || p.classification === "high_performer")).toBe(true);

    const notYet = await postsNeedingRefresh({ maxAgeDays: 7, minIntervalMinutes: 600, limit: 5000 }, NOW);
    expect(notYet.some((p) => p.id === ids.breakout)).toBe(false);
    const tooOld = await postsNeedingRefresh({ maxAgeDays: 1, minIntervalMinutes: 0, limit: 5000 }, NOW);
    expect(tooOld.some((p) => p.id === ids.breakout)).toBe(false);
  });

  it("stores interpretations of posts as cleaned, bounded text", async () => {
    const blank = { hook: null, hookType: null, format: null, angle: null, emotion: null, narrative: null, contentType: null, audienceSignal: null, controversy: null, isPromotional: null, summary: null };
    const written = await saveAnalyses(
      [
        { ...blank, postId: ids.breakout, hook: "A number up front\u0000", hookType: "statistic", format: "thread", angle: "contrarian", audienceSignal: "Desire", controversy: 0.2, isPromotional: false, summary: "x".repeat(5000) },
        { ...blank, postId: ids.largeOrdinary, audienceSignal: "applause", controversy: 7 },
        { ...blank, postId: "not-an-id", hook: "ignored" },
      ],
      "grok-test",
      { now: NOW },
    );
    expect(written).toBe(2);
    const analyses = await getAnalyses([ids.breakout, ids.largeOrdinary, ids.smallQuiet]);
    expect([...analyses.keys()].sort()).toEqual([ids.breakout, ids.largeOrdinary].sort());
    expect(analyses.get(ids.breakout)).toMatchObject({ postId: ids.breakout, hook: "A number up front", hookType: "statistic", format: "thread", angle: "contrarian", audienceSignal: "desire", controversy: 0.2, isPromotional: false });
    expect(analyses.get(ids.breakout)?.summary).toHaveLength(800);
    expect(analyses.get(ids.largeOrdinary)).toEqual({ ...blank, postId: ids.largeOrdinary });

    // An interpretation travels with the evidence built from the post, always as interpretation.
    const [post] = await getPosts([ids.breakout]);
    expect(toEvidenceItem(post, { alias: "P7", relevance: null, role: "example", analysis: analyses.get(ids.breakout) }).analysis).toEqual({ hook: "A number up front", hook_type: "statistic", format: "thread", angle: "contrarian" });

    await saveAnalyses([{ ...blank, postId: ids.breakout, hook: "Rewritten" }], "grok-test");
    expect((await getAnalyses([ids.breakout])).get(ids.breakout)).toEqual({ ...blank, postId: ids.breakout, hook: "Rewritten" });
    expect(rows(await svc().from("post_analysis").select("post_id, model").eq("post_id", ids.breakout))).toEqual([{ post_id: ids.breakout, model: "grok-test" }]);
  });
});

describe("topics", () => {
  let widgets = "";
  let pottery = "";

  async function taggedTopicCount(): Promise<number> {
    return rows(await svc().from("topics").select("id").like("slug", `${tag}-%`)).length;
  }

  it("creates a candidate topic for a new subject and finds it again instead of duplicating it", async () => {
    const created = await resolveTopic({ name: `  ${TAG}   widget care `, scope: "Looking after widgets", include: ["cleaning", "storage"], origin: "user_demand" });
    widgets = created.id;
    topicIds.push(created.id);
    expect(created).toMatchObject({ name: `${TAG} widget care`, slug: `${tag}-widget-care`, status: "candidate", origin: "user_demand", description: null, aliases: [], demandScore: 0, followerCount: 0, postCount: 0 });
    expect(created.slug).toBe(slugify(`${TAG} widget care`));
    expect(created.guidance).toEqual({ scope: "Looking after widgets", include: ["cleaning", "storage"] });

    // The same subject written differently: found by slug, by a close spelling, then by the remembered alias.
    const bySlug = await resolveTopic({ name: `${tag} WIDGET care`, origin: "discovered" });
    expect(bySlug).toMatchObject({ id: widgets, name: `${TAG} widget care`, aliases: [] });
    const bySimilarity = await resolveTopic({ name: `${TAG} widgets care`, origin: "onboarding" });
    expect(bySimilarity.id).toBe(widgets);
    expect(bySimilarity.aliases).toEqual([`${tag} widgets care`]);
    const byAlias = await resolveTopic({ name: `${TAG}  Widgets  Care`, origin: "onboarding" });
    expect(byAlias).toMatchObject({ id: widgets, aliases: [`${tag} widgets care`], origin: "user_demand", status: "candidate" });
    expect(await taggedTopicCount()).toBe(1);
  });

  it("fills gaps in what a topic knows but never overwrites it", async () => {
    const again = await resolveTopic({ name: `${TAG} widget care`, description: "Keeping widgets in working order.", scope: "A weaker, later scope", include: ["other"], exclude: ["gadgets"], origin: "admin" });
    expect(again.id).toBe(widgets);
    expect(again.description).toBe("Keeping widgets in working order.");
    expect(again.guidance).toEqual({ scope: "Looking after widgets", include: ["cleaning", "storage"], exclude: ["gadgets"] });
    expect(again.origin).toBe("user_demand");

    const later = await resolveTopic({ name: `${TAG} widget care`, description: "A different description", exclude: ["everything"], origin: "admin" });
    expect(later.description).toBe("Keeping widgets in working order.");
    expect(later.guidance.exclude).toEqual(["gadgets"]);

    // A different subject becomes its own topic, and identifying references never reach a shared topic.
    const other = await resolveTopic(
      { name: `${TAG} pottery glazing`, description: "As asked by @somecustomer", scope: "See https://example.com/brief", include: ["glaze recipes", "mail jane@example.org"], origin: "user_demand" },
      { activate: true },
    );
    pottery = other.id;
    topicIds.push(other.id);
    expect(other.id).not.toBe(widgets);
    expect(other).toMatchObject({ status: "active", description: null, slug: `${tag}-pottery-glazing` });
    expect(other.guidance).toEqual({ include: ["glaze recipes"] });
    expect(await taggedTopicCount()).toBe(2);
  });

  it("rejects names that are not generic subject names and creates nothing for them", async () => {
    for (const name of [`${TAG} tips by @somecreator`, `https://example.com/${tag}`, `${tag}@example.org`, `${TAG} deals at mystore.com`, "", "x".repeat(81)]) {
      await expect(resolveTopic({ name, origin: "user_demand" })).rejects.toMatchObject({ name: "FatalError", code: "invalid_topic_name" });
    }
    expect(await taggedTopicCount()).toBe(2);
  });

  it("reads and lists topics", async () => {
    expect((await getTopic(widgets))?.slug).toBe(`${tag}-widget-care`);
    expect((await getTopicBySlug(`${tag}-widget-care`))?.id).toBe(widgets);
    expect(await getTopic(randomUUID())).toBeNull();
    expect(await getTopic("not-an-id")).toBeNull();
    expect(await getTopicBySlug("No Such Slug!")).toBeNull();
    expect(await getTopicBySlug(`${tag}-no-such-topic`)).toBeNull();

    const candidates = await listTopics({ status: "candidate", limit: 5000, orderBy: "recent" });
    expect(candidates.some((t) => t.id === widgets)).toBe(true);
    expect(candidates.some((t) => t.id === pottery)).toBe(false);
    expect(candidates.every((t) => t.status === "candidate")).toBe(true);
    expect(candidates.every((t, i) => i === 0 || t.createdAt.getTime() <= candidates[i - 1].createdAt.getTime())).toBe(true);
    const all = await listTopics({ limit: 5000 });
    expect(all.filter((t) => t.id === widgets || t.id === pottery)).toHaveLength(2);
    expect(all.every((t, i) => i === 0 || t.demandScore <= all[i - 1].demandScore)).toBe(true);
    expect(await listTopics({ limit: 0 })).toEqual([]);
  });

  it("counts demand atomically", async () => {
    await bumpDemand(widgets, { research: true });
    await Promise.all([bumpDemand(widgets, { amount: 2 }), bumpDemand(widgets), bumpDemand(widgets, { amount: 0.5 })]);
    expect(await topicRow(widgets)).toMatchObject({ demand_score: 4.5, research_count: 1 });
    expect((await getTopic(widgets))?.demandScore).toBe(4.5);
    await bumpDemand(widgets, { amount: -100 }); // decay never takes the score below zero
    expect(await topicRow(widgets)).toMatchObject({ demand_score: 0, research_count: 1 });
    await bumpDemand(randomUUID(), { research: true }); // unknown topic: nothing to count, no error
  });

  it.skipIf(!LOCAL_STACK)("lets a customer follow and unfollow a topic, privately", async () => {
    const account = await svc().auth.admin.createUser({ email: `${tag}@example.test`, password: randomUUID(), email_confirm: true });
    expect(account.error).toBeNull();
    const userId = account.data.user?.id ?? "";
    expect(userId).not.toBe("");
    userIds.push(userId);

    // Following counts as demand and turns a candidate topic into an active one.
    const followed = await followTopic(userId, widgets, "manual");
    expect(followed).toMatchObject({ id: widgets, status: "active", followerCount: 1, demandScore: 1 });
    await followTopic(userId, widgets, "research"); // again: nothing changes
    expect(await topicRow(widgets)).toMatchObject({ follower_count: 1, demand_score: 1, status: "active" });
    expect(rows(await svc().from("user_topics").select("topic_id, source").eq("user_id", userId))).toEqual([{ topic_id: widgets, source: "manual" }]);
    await followTopic(userId, pottery, "onboarding");

    const mine = await listUserTopics(userId);
    expect(mine.map((t) => t.id)).toEqual([widgets, pottery]);
    expect(mine[0]).toMatchObject({ followSource: "manual", name: `${TAG} widget care`, followerCount: 1 });
    expect(mine[0].followedAt).toBeInstanceOf(Date);
    // Another customer sees none of it.
    expect(await listUserTopics(randomUUID())).toEqual([]);
    expect(await listUserTopics("not-an-id")).toEqual([]);

    expect(await unfollowTopic(randomUUID(), widgets)).toBe(false);
    expect((await topicRow(widgets)).follower_count).toBe(1);
    expect(await unfollowTopic(userId, widgets)).toBe(true);
    expect(await unfollowTopic(userId, widgets)).toBe(false);
    expect((await topicRow(widgets)).follower_count).toBe(0);
    expect((await listUserTopics(userId)).map((t) => t.id)).toEqual([pottery]);
    expect((await topicRow(pottery)).follower_count).toBe(1);

    await expect(followTopic(userId, randomUUID(), "manual")).rejects.toMatchObject({ name: "FatalError", code: "topic_not_found" });
    await expect(followTopic("not-an-id", widgets, "manual")).rejects.toMatchObject({ name: "FatalError", code: "invalid_user" });
  });

  it("links related topics and remembers search phrasing that worked", async () => {
    expect(await linkTopics(widgets, pottery, "adjacent")).toBe(true);
    expect(await linkTopics(widgets, pottery, "adjacent")).toBe(true);
    expect(await linkTopics(widgets, widgets, "related")).toBe(false);
    expect(await linkTopics(widgets, randomUUID(), "related")).toBe(false);
    expect(rows(await svc().from("topic_relations").select("related_topic_id, kind, evidence_count").eq("topic_id", widgets))).toEqual([{ related_topic_id: pottery, kind: "adjacent", evidence_count: 2 }]);

    // Phrasing that names an account is not kept; repeated phrasing is kept once, newest last.
    expect(await rememberWorkingQueries(widgets, ["widget care tips min_faves:20", "from:somecreator widgets", "Widget  Care TIPS min_faves:20", "storing widgets"])).toEqual([
      "Widget Care TIPS min_faves:20",
      "storing widgets",
    ]);
    const kept = await rememberWorkingQueries(
      widgets,
      Array.from({ length: 14 }, (_, i) => `widget question ${i + 1}`),
    );
    expect(kept).toHaveLength(12);
    expect(kept?.[0]).toBe("widget question 3");
    expect(kept?.[11]).toBe("widget question 14");
    const topic = await getTopic(widgets);
    expect(topic?.guidance.queries).toEqual(kept);
    expect(topic?.guidance.scope).toBe("Looking after widgets"); // the rest of the guidance is untouched
    expect(await rememberWorkingQueries(randomUUID(), ["anything"])).toBeNull();
  });

  it("finds a topic by a remembered alias, whatever punctuation the names contain", async () => {
    // An alias that shares no letters with the topic's own name (or with this suite's tag), so
    // that nothing but the stored alias can lead to the topic.
    const stranger = Array.from(String(parseInt(tag.slice(1), 16)), (digit) => "hjkmqsuvwx"[Number(digit)]).join("");
    const alias = `${stranger} wheel (stage 2), bowls & cups`;
    rows(await svc().from("topics").update({ aliases: [alias] }).eq("id", pottery).select("id"));
    const spelling = `${stranger.toUpperCase()} Wheel  (stage 2), Bowls & cups`;
    const bySimilarityAlone = rows(await svc().from("topics").select("id").or(similarityFilters(spelling).join(",")));
    expect(bySimilarityAlone.some((t) => t.id === pottery)).toBe(false);
    expect(await resolveTopic({ name: spelling, origin: "discovered" })).toMatchObject({ id: pottery, aliases: [alias], name: `${TAG} pottery glazing` });

    // Names with apostrophes, brackets, commas and colons are matched like any other.
    const before = await taggedTopicCount();
    const first = await resolveTopic({ name: `${TAG} men's gadgets (small), repairs: a guide`, origin: "discovered" });
    topicIds.push(first.id);
    expect(first.slug).toBe(`${tag}-mens-gadgets-small-repairs-a-guide`);
    const again = await resolveTopic({ name: `${TAG} Men's gadget (small), repairs: a guide`, origin: "discovered" });
    expect(again).toMatchObject({ id: first.id, aliases: [`${tag} men's gadget (small), repairs: a guide`] });
    expect(await taggedTopicCount()).toBe(before + 1);
  });

  it("resolves a merged topic to the topic it was merged into", async () => {
    const duplicate = await resolveTopic({ name: `${TAG} ceramic kilns`, origin: "discovered" });
    topicIds.push(duplicate.id);
    expect(duplicate.id).not.toBe(pottery);
    rows(await svc().from("topics").update({ status: "merged", merged_into: pottery }).eq("id", duplicate.id).select("id"));

    expect((await getTopic(duplicate.id))?.id).toBe(pottery);
    expect((await getTopicBySlug(`${tag}-ceramic-kilns`))?.id).toBe(pottery);
    const resolved = await resolveTopic({ name: `${TAG} ceramic kilns`, origin: "user_demand" });
    expect(resolved.id).toBe(pottery);
    expect(resolved.aliases).toContain(`${tag} ceramic kilns`);
    expect((await listTopics({ limit: 5000 })).some((t) => t.id === duplicate.id)).toBe(false);
    expect((await listTopics({ status: "merged", limit: 5000 })).some((t) => t.id === duplicate.id)).toBe(true);
  });
});

describe("topic relevance, niche statistics and recall", () => {
  let topicId = "";
  let emptyTopicId = "";
  const later = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

  it("remembers the more decided relevance judgement", async () => {
    const topic = await resolveTopic({ name: `${TAG} gizmo repair`, origin: "discovered" }, { activate: true });
    topicId = topic.id;
    topicIds.push(topic.id);

    const all = [...smallPostIds, ...largePostIds];
    expect(all).toHaveLength(22);
    const written = await setTopicRelevance(
      [
        ...all.map((postId) => ({ postId, topicId, relevance: 0.9, reason: "about repairing gizmos" })),
        { postId: "not-an-id", topicId, relevance: 0.9, reason: null },
        { postId: randomUUID(), topicId: "not-an-id", relevance: 0.9, reason: null },
        { postId: all[0], topicId, relevance: Number.NaN, reason: null },
      ],
      { now: NOW },
    );
    expect(written).toBe(22);

    // An unsure re-reading does not replace a clear judgement; a clearer one does.
    expect(await setTopicRelevance([{ postId: ids.breakout, topicId, relevance: 0.55, reason: "unsure" }])).toBe(0);
    expect(await setTopicRelevance([{ postId: largePostIds[0], topicId, relevance: 0.08, reason: "about something else" }])).toBe(1);
    const stored = rows(await svc().from("post_topics").select("post_id, relevance, reason").eq("topic_id", topicId).in("post_id", [ids.breakout, largePostIds[0]]));
    expect(stored.find((r) => r.post_id === ids.breakout)).toMatchObject({ relevance: 0.9, reason: "about repairing gizmos" });
    expect(stored.find((r) => r.post_id === largePostIds[0])).toMatchObject({ relevance: 0.08, reason: "about something else" });
    expect(await setTopicRelevance([{ postId: largePostIds[0], topicId, relevance: 0.93, reason: "about repairing gizmos after all" }])).toBe(1);
  });

  it("measures a topic's reach distribution, stores it and reuses it for six hours", async () => {
    const cohort = await getCohort(topicId, policy, NOW);
    // 22 posts: ten around 300 views, one of 30,000 and eleven around 50,000, so the median lies
    // half-way between the 11th (30,000) and the 12th (46,000).
    expect(cohort?.n).toBe(22);
    expect(cohort?.views.p50).toBe(38_000);
    expect(cohort?.views.p25).toBeCloseTo(301.25, 6);
    expect(cohort?.views.p90).toBeCloseTo(51_900, 6);
    expect(cohort?.velocity?.p50).toBeGreaterThan(0);
    const row = await topicRow(topicId);
    expect(row.cohort).toMatchObject({ n: 22, window_days: 28 });
    expect(time(row.cohort_computed_at)).toBe(NOW.getTime());

    // One post stops counting as on-topic: the stored distribution is still used until it is six hours old.
    expect(await setTopicRelevance([{ postId: largePostIds[0], topicId, relevance: 0.02, reason: "off-topic after all" }])).toBe(1);
    expect((await getCohort(topicId, policy, later(1)))?.n).toBe(22);
    expect(time((await topicRow(topicId)).cohort_computed_at)).toBe(NOW.getTime());
    const measuredAgain = await getCohort(topicId, policy, later(7));
    expect(measuredAgain?.n).toBe(21);
    expect(measuredAgain?.views.p50).toBe(30_000);
    expect(time((await topicRow(topicId)).cohort_computed_at)).toBe(later(7).getTime());

    // A topic nothing was measured for has no distribution; that is remembered too.
    const empty = await resolveTopic({ name: `${TAG} sprocket folklore`, origin: "discovered" });
    emptyTopicId = empty.id;
    topicIds.push(empty.id);
    expect(await getCohort(emptyTopicId, policy, NOW)).toBeNull();
    const emptyRow = await topicRow(emptyTopicId);
    expect(emptyRow.cohort).toMatchObject({ n: 0 });
    expect(time(emptyRow.cohort_computed_at)).toBe(NOW.getTime());
    expect(await getCohort(randomUUID(), policy, NOW)).toBeNull();
    expect(await getCohort("not-an-id", policy, NOW)).toBeNull();
  });

  it("assesses posts against the topic's own statistics", async () => {
    const all = [...smallPostIds, ...largePostIds];
    const assessed = await assessPosts(all, { topicId, policy, now: later(7) });
    expect(assessed.size).toBe(22);
    for (const [id, assessment] of assessed) assessments.set(id, assessment);

    // 21 measured posts: the topic's numbers count, the general prior still weighs in.
    const top = assessed.get(ids.breakout);
    expect(top?.classification).toBe("verified_outlier");
    expect(top?.facts.nicheSource).toBe("blended");
    expect(top?.facts.outlierRatio).toBe(100);
    expect(assessed.get(ids.largeOrdinary)).toMatchObject({ classification: "high_performer", flags: { typicalForAccount: true } });
    expect(assessed.get(ids.largeOrdinary)?.summary).toMatch(/of the posts we have measured on this subject/);
    expect(assessed.get(ids.smallQuiet)?.classification).toBe("unqualified");

    const stored = rows(await svc().from("posts").select("id, classification, performance_score").in("id", all));
    expect(stored).toHaveLength(22);
    for (const row of stored) {
      expect(row.classification).toBe(assessed.get(row.id)?.classification);
      expect(row.performance_score).toBe(assessed.get(row.id)?.score);
    }
  });

  it("recounts what the library holds on a topic", async () => {
    const onTopic = [...smallPostIds, ...largePostIds].filter((id) => id !== largePostIds[0]);
    const qualified = onTopic.filter((id) => assessments.get(id)?.classification !== "unqualified");
    expect(qualified.length).toBeGreaterThan(0);
    expect(qualified.length).toBeLessThan(onTopic.length);

    expect(await refreshTopicCounters(topicId, { minRelevance: 0.6 })).toEqual({ postCount: 21, qualifiedPostCount: qualified.length });
    expect(await topicRow(topicId)).toMatchObject({ post_count: 21, qualified_post_count: qualified.length });
    expect((await getTopic(topicId))?.qualifiedPostCount).toBe(qualified.length);
    expect(await refreshTopicCounters(topicId, { minRelevance: 0.01 })).toMatchObject({ postCount: 22 });
    expect(await refreshTopicCounters(emptyTopicId, { minRelevance: 0.6 })).toEqual({ postCount: 0, qualifiedPostCount: 0 });
    expect(await refreshTopicCounters(randomUUID(), { minRelevance: 0.6 })).toBeNull();

    // Without an explicit minimum the operator's policy decides what counts as on-topic.
    const minimum = (await getPolicy()).sources.minRelevance;
    expect((await refreshTopicCounters(topicId))?.postCount).toBe(minimum <= 0.02 ? 22 : minimum <= 0.9 ? 21 : 0);
  });

  it("recalls on-topic posts, strongest first, without low-reach posts", async () => {
    const since = ago(30 * DAY);
    const expected = [...smallPostIds, ...largePostIds].filter((id) => id !== largePostIds[0] && assessments.get(id)?.classification !== "unqualified");
    const recalled = await recallTopicPosts(topicId, { since, minRelevance: 0.6, limit: 50 });
    expect(recalled.map((p) => p.id).sort()).toEqual([...expected].sort());
    expect(recalled[0].id).toBe(ids.breakout);
    expect(recalled.every((p) => p.classification !== null && p.classification !== "unqualified")).toBe(true);
    expect(recalled.every((p, i) => i === 0 || (p.score ?? -1) <= (recalled[i - 1].score ?? -1))).toBe(true);
    expect(recalled.some((p) => p.id === ids.smallQuiet)).toBe(false);

    expect((await recallTopicPosts(topicId, { since, minRelevance: 0.6, limit: 50, classes: ["verified_outlier"] })).map((p) => p.id)).toEqual([ids.breakout]);
    expect(await recallTopicPosts(topicId, { since, minRelevance: 0.6, limit: 50, classes: ["unqualified"] })).toEqual([]);
    expect(await recallTopicPosts(topicId, { since, minRelevance: 0.95, limit: 50 })).toEqual([]);
    expect(await recallTopicPosts(topicId, { since, minRelevance: 0.6, limit: 3 })).toHaveLength(3);
    expect(await recallTopicPosts(topicId, { since: ago(2 * DAY), minRelevance: 0.6, limit: 50 })).toEqual([]);
    expect(await recallTopicPosts(emptyTopicId, { since, minRelevance: 0.6, limit: 50 })).toEqual([]);
    expect(await recallTopicPosts("not-an-id", { since, minRelevance: 0.6, limit: 50 })).toEqual([]);

    // A post nobody has assessed yet is recalled too (last), so the caller can assess it.
    const fresh = await ingest(outcome([candidate(handle.small, ago(26 * HOUR), { views: 5000, likes: 80, authorFollowers: 900 })], T_TIMELINE), randomUUID());
    await setTopicRelevance([{ postId: fresh.postIds[0], topicId, relevance: 0.8, reason: "about repairing gizmos" }]);
    const withFresh = await recallTopicPosts(topicId, { since, minRelevance: 0.6, limit: 50 });
    expect(withFresh).toHaveLength(expected.length + 1);
    expect(withFresh[withFresh.length - 1]).toMatchObject({ id: fresh.postIds[0], classification: null, score: null });
    expect((await recallTopicPosts(topicId, { since, minRelevance: 0.6, limit: 50, classes: ["verified_outlier", "high_performer", "emerging", "discussion"] })).map((p) => p.id).sort()).toEqual(
      [...expected].sort(),
    );
  });
});

describe("search-reuse ledger", () => {
  it("reuses an equivalent search inside the window and counts runs and reuses", async () => {
    const topic = await resolveTopic({ name: `${TAG} gizmo repair`, origin: "discovered" });
    const search = { kind: "discovery", topicId: topic.id, intent: "proven", queries: [`${tag} gizmo repair tips`, "Fixing gizmos min_faves:20"], fromDate: "2026-11-27", toDate: "2026-12-11", handles: [] as string[] };
    const fingerprint = fingerprintSearch(search);
    fingerprints.push(fingerprint);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintSearch({ ...search, queries: ["fixing  GIZMOS min_faves:20", `${TAG} gizmo repair tips`] })).toBe(fingerprint);
    expect(await findReusableSearch(fingerprint, 12, NOW)).toBeNull();

    const call = randomUUID();
    const postIds = [ids.breakout, ids.largeOrdinary];
    const params = { intent: "proven", queries: search.queries };
    await recordSearch({ fingerprint, kind: "discovery", topicId: topic.id, params, postIds: [...postIds, ids.breakout, "not-an-id"], providerCallId: call, candidates: 14, newPosts: 2 }, { now: NOW });
    // The same provider call recorded again (a retried job) is still one run.
    await recordSearch({ fingerprint, kind: "discovery", topicId: topic.id, params, postIds, providerCallId: call, candidates: 14, newPosts: 2 }, { now: NOW });

    expect(await findReusableSearch(fingerprint, 12, new Date(NOW.getTime() + HOUR))).toEqual({ postIds, lastRunAt: NOW });
    expect(await findReusableSearch(fingerprint, 12, new Date(NOW.getTime() + 13 * HOUR))).toBeNull();
    expect(await findReusableSearch(fingerprint, 0, NOW)).toBeNull();
    expect(await findReusableSearch(fingerprintSearch({ ...search, intent: "emerging" }), 12, NOW)).toBeNull();
    expect(await findReusableSearch("not-a-fingerprint", 12, NOW)).toBeNull();

    const stored = rows(await svc().from("search_ledger").select("kind, topic_id, run_count, reuse_count, last_candidates, last_new_posts, last_qualified, provider_call_id, params").eq("fingerprint", fingerprint));
    expect(stored).toEqual([{ kind: "discovery", topic_id: topic.id, run_count: 1, reuse_count: 1, last_candidates: 14, last_new_posts: 2, last_qualified: null, provider_call_id: call, params }]);

    // A later run of the same search replaces what was found and counts as a second run.
    const laterRun = new Date(NOW.getTime() + 20 * HOUR);
    await recordSearch({ fingerprint, kind: "discovery", topicId: topic.id, params: {}, postIds: [], providerCallId: randomUUID(), candidates: 0, newPosts: 0, qualified: 0 }, { now: laterRun });
    // A search that found nothing is still worth reusing: repeating it would pay for the same nothing.
    expect(await findReusableSearch(fingerprint, 12, new Date(laterRun.getTime() + HOUR))).toEqual({ postIds: [], lastRunAt: laterRun });
    expect(rows(await svc().from("search_ledger").select("run_count, reuse_count, last_candidates, last_qualified").eq("fingerprint", fingerprint))).toEqual([
      { run_count: 2, reuse_count: 2, last_candidates: 0, last_qualified: 0 },
    ]);

    await expect(recordSearch({ fingerprint: "nope", kind: "discovery", topicId: null, params: {}, postIds: [], providerCallId: null, candidates: null, newPosts: null })).rejects.toMatchObject({
      name: "FatalError",
      code: "invalid_fingerprint",
    });
  });
});
