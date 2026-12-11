import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** While set, the operator has paused customer-started work. The stored policy is never changed: getPolicy is wrapped. */
const policyState = vi.hoisted(() => ({ pausedUserResearch: false }));

vi.mock("@/lib/settings/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/store")>();
  return {
    ...actual,
    getPolicy: async (opts: { fresh?: boolean } = {}) => {
      const policy = await actual.getPolicy(opts);
      return policyState.pausedUserResearch ? { ...policy, pauses: { ...policy.pauses, userResearch: true } } : policy;
    },
  };
});

import type { Actor } from "@/lib/auth/actor";
import { assessPosts, ingestOutcome, quarantinePost } from "@/lib/corpus";
import { env } from "@/lib/env";
import { ProviderError } from "@/lib/errors";
import type { RawPostCandidate } from "@/lib/intel/validate";
import { peekLimit, takeLimit } from "@/lib/limits";
import { ResearchError, type ResearchErrorCode } from "@/lib/research/errors";
import {
  SAVED_LIMITS,
  SAVED_MESSAGES,
  countSaved,
  getSavedItem,
  listSaved,
  listTags,
  saveDraft,
  saveFinding,
  savePost,
  saveReadBucket,
  saveResearch,
  savedState,
  unsave,
  unsaveByTarget,
  updateSavedItem,
  type SavedItemView,
} from "@/lib/saved";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import type { Database } from "@/lib/supabase/database.types";
import { svc } from "@/lib/supabase/service";
import {
  WATCHLIST_LIMITS,
  WATCHLIST_MESSAGES,
  addCreator,
  addTopic,
  createWatchlist,
  deleteWatchlist,
  getWatchlist,
  listWatchlists,
  removeItem,
  renameWatchlist,
  watchReadBucket,
} from "@/lib/watchlists";
import { configureFake, fakeProvider } from "@/lib/xai/fake";
import type { SearchOutcome } from "@/lib/xai/types";

/**
 * Saved items and watchlists against the local database, with the offline provider.
 *
 * Every row this file creates is unique to it (a random prefix on creator handles, topic slugs and
 * test account emails) and is removed in afterAll; nothing else in the database is touched. The
 * provider is spied on so each test can count exactly which reads were made, and for whom.
 */

const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
const PREFIX = `icl${suffix}`;
const PASSWORD = `It-${suffix}-Pw-9x!`;
const LONG = 180_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date();

const handleOf = (tag: string) => `${PREFIX}${tag}`;
const READER = handleOf("rd");
const userIds: string[] = [];
const topicIds: string[] = [];
const quarantinedIds: string[] = [];

function ago(ms: number): Date {
  return new Date(NOW.getTime() - ms);
}

const X_EPOCH = BigInt("1288834974657");
let serial = Math.floor(Math.random() * 3_000_000);

/** A valid X post id whose encoded publish time is `date`. */
function idAt(date: Date): string {
  serial = (serial + 1) % 4_194_304;
  return String(((BigInt(date.getTime()) - X_EPOCH) << BigInt(22)) + BigInt(serial));
}

/* ------------------------------------------------------------------------------------------------
 * Provider script: count every read, attribute unknown posts to this file's own account
 * ---------------------------------------------------------------------------------------------- */

type PostRead = { ids: string[]; origin: string; userId: string | null };
const reads = { posts: [] as PostRead[], profiles: [] as string[], other: 0 };
const failingReads = new Set<string>();
/** Unknown posts that X reports under a given author (by post id); the rest belong to READER. */
const authors = new Map<string, string>();
const restCalls: string[] = [];

beforeAll(() => {
  configureFake({ latency: false });
  const original = {
    fetchPosts: fakeProvider.fetchPosts.bind(fakeProvider),
    fetchProfile: fakeProvider.fetchProfile.bind(fakeProvider),
    searchPosts: fakeProvider.searchPosts.bind(fakeProvider),
    fetchTimeline: fakeProvider.fetchTimeline.bind(fakeProvider),
  };
  vi.spyOn(fakeProvider, "fetchPosts").mockImplementation(async (ctx, input) => {
    reads.posts.push({ ids: input.posts.map((p) => p.id), origin: ctx.origin, userId: ctx.userId ?? null });
    if (input.posts.some((p) => failingReads.has(p.id))) throw new ProviderError("server", "Test: the reader is unavailable");
    // X would report the post under its real author; here every unknown post belongs to this file's reader account.
    return original.fetchPosts(ctx, { ...input, posts: input.posts.map((p) => ({ ...p, handle: p.handle ?? authors.get(p.id) ?? READER })) });
  });
  vi.spyOn(fakeProvider, "fetchProfile").mockImplementation(async (ctx, input) => {
    reads.profiles.push(input.handle.toLowerCase());
    return original.fetchProfile(ctx, input);
  });
  vi.spyOn(fakeProvider, "searchPosts").mockImplementation(async (ctx, input) => {
    reads.other += 1;
    return original.searchPosts(ctx, input);
  });
  vi.spyOn(fakeProvider, "fetchTimeline").mockImplementation(async (ctx, input) => {
    reads.other += 1;
    return original.fetchTimeline(ctx, input);
  });
  // Counts database requests (the clients resolve the global fetch on every request).
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/rest/v1/")) restCalls.push(url);
    return realFetch(input, init);
  });
});

function readCount(): number {
  return reads.posts.length + reads.profiles.length + reads.other;
}

/* ------------------------------------------------------------------------------------------------
 * Accounts
 * ---------------------------------------------------------------------------------------------- */

type TestActor = Actor & { email: string };

/** A test account whose Actor reads through the service client (as API keys do). */
async function createActor(label: string, opts: { verified?: boolean } = {}): Promise<TestActor> {
  const verified = opts.verified ?? true;
  const email = `it-${suffix}-${label}@example.test`;
  const { data, error } = await svc().auth.admin.createUser({ email, password: PASSWORD, email_confirm: verified });
  if (error || !data.user) throw new Error(`could not create test user ${label}: ${error?.message ?? "no user"}`);
  userIds.push(data.user.id);
  return { userId: data.user.id, email, emailVerified: verified, isAdmin: false, via: "api_key", scopes: ["*"], db: svc() };
}

/** The same account signed in through its own client: row-level security applies to its reads. */
async function sessionOf(actor: TestActor): Promise<Actor> {
  const db = createClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
    db: { schema: "intel" },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const signIn = await db.auth.signInWithPassword({ email: actor.email, password: PASSWORD });
  if (signIn.error) throw new Error(`could not sign in ${actor.email}: ${signIn.error.message}`);
  return { ...actor, via: "session", db };
}

async function failure(promise: Promise<unknown>): Promise<ResearchError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ResearchError) return err;
    throw err;
  }
  throw new Error("expected the call to fail, but it succeeded");
}

async function expectCode(promise: Promise<unknown>, code: ResearchErrorCode): Promise<ResearchError> {
  const err = await failure(promise);
  expect(err.code).toBe(code);
  return err;
}

/* ------------------------------------------------------------------------------------------------
 * Library fixtures
 * ---------------------------------------------------------------------------------------------- */

type Shape = { views: number | null; likes: number; replies: number; reposts: number };
const PROVEN: Shape = { views: 40_000, likes: 900, replies: 60, reposts: 120 };
const EMERGING: Shape = { views: 11_000, likes: 260, replies: 20, reposts: 30 };
const DISCUSSION: Shape = { views: 2_500, likes: 40, replies: 10, reposts: 5 };
const LOW: Shape = { views: 300, likes: 1, replies: 0, reposts: 0 };

type Fixture = { platformId: string; url: string; handle: string; text: string };

function candidate(handle: string, postedAt: Date, shape: Shape, text: string): RawPostCandidate & Fixture {
  const id = idAt(postedAt);
  const url = `https://x.com/${handle}/status/${id}`;
  return {
    id,
    platformId: id,
    url,
    handle,
    displayName: `Test ${handle}`,
    text,
    postedAt: postedAt.toISOString(),
    views: shape.views,
    likes: shape.likes,
    replies: shape.replies,
    reposts: shape.reposts,
    quotes: 0,
    bookmarks: 0,
    postType: "original",
    mediaType: "none",
    language: "en",
  };
}

function outcome(candidates: (RawPostCandidate & Fixture)[]): SearchOutcome {
  return {
    usable: true,
    unusableReason: null,
    candidates,
    citations: candidates.map((c) => c.url),
    searchCalls: 1,
    postsFetched: candidates.length,
    usersFetched: null,
    toolCalls: [],
    leads: { next_queries: [], related_topics: [], creators: [] },
    notes: "",
    observedAt: NOW,
    profile: null,
  };
}

/** Store posts in the library the way a search would, and class them. Returns library ids by platform id. */
async function addToLibrary(policy: Policy, candidates: (RawPostCandidate & Fixture)[]): Promise<Map<string, string>> {
  const result = await ingestOutcome({ outcome: outcome(candidates), callId: null, source: "search", discoveredVia: "test", policy, now: NOW });
  if (!result.stored) throw new Error(`fixtures were not stored: ${result.discardReason ?? "unknown"}`);
  const ids = new Map(result.posts.map((p) => [p.platformPostId, p.id]));
  if (ids.size !== candidates.length) throw new Error(`only ${ids.size} of ${candidates.length} fixtures were stored`);
  await assessPosts([...ids.values()], { topicId: null, policy, now: NOW });
  return ids;
}

async function classesOf(ids: string[]): Promise<Map<string, string | null>> {
  const { data, error } = await svc().from("posts").select("id, classification").in("id", ids);
  if (error) throw new Error(error.message);
  return new Map((data ?? []).map((r) => [r.id, r.classification]));
}

async function postRowByPlatformId(platformId: string) {
  const { data, error } = await svc().from("posts").select("id, status, classification, assessed_at, discovered_via, creator_id").eq("platform_post_id", platformId).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function providerCallsFor(userId: string): Promise<number> {
  const result = await svc().from("provider_calls").select("id", { count: "exact", head: true }).eq("user_id", userId);
  if (result.error) throw new Error(result.error.message);
  return result.count ?? 0;
}

async function sessionRow(id: string) {
  const { data, error } = await svc().from("research_sessions").select("id, is_saved").eq("id", id).single();
  if (error) throw new Error(error.message);
  return data;
}

async function insertSession(userId: string, title: string, isSaved = false): Promise<string> {
  const { data, error } = await svc().from("research_sessions").insert({ user_id: userId, title, is_saved: isSaved }).select("id").single();
  if (error) throw new Error(error.message);
  return data.id;
}

async function insertDraft(userId: string, title: string): Promise<string> {
  const { data, error } = await svc().from("content_drafts").insert({ user_id: userId, kind: "hooks", platform: "x", title, status: "ready" }).select("id").single();
  if (error) throw new Error(error.message);
  return data.id;
}

async function insertTopic(tag: string, status: "active" | "candidate"): Promise<string> {
  const { data, error } = await svc()
    .from("topics")
    .insert({ slug: `${PREFIX}-${tag}`, name: `Topic ${PREFIX} ${tag}`, status, origin: "admin" })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  topicIds.push(data.id);
  return data.id;
}

async function insertFinding(topicId: string, tag: string, title: string, opts: { status?: "active" | "expired"; at: Date }): Promise<string> {
  const { data, error } = await svc()
    .from("findings")
    .insert({
      kind: "pattern",
      topic_id: topicId,
      title,
      summary: `Summary of ${title}`,
      body: { kind: "pattern", pattern_kind: "hook", observed: "Posts that open with a number did well.", interpretation: "A concrete number sets expectations.", evidence: [] },
      novelty_key: `${PREFIX}-${tag}`,
      status: opts.status ?? "active",
      first_seen_at: opts.at.toISOString(),
      last_confirmed_at: opts.at.toISOString(),
    })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return data.id;
}

/* ------------------------------------------------------------------------------------------------
 * Shared state
 * ---------------------------------------------------------------------------------------------- */

let policy: Policy;
let alice: TestActor;
let bob: TestActor;
let carol: TestActor;
let dave: TestActor;
let uma: TestActor;
let erin: TestActor;
let fay: TestActor;

const S1 = handleOf("s1");
const S2 = handleOf("s2");
const W1 = handleOf("w1");
const W2 = handleOf("w2");

// Posts by S1 (saving) and S2 (listing).
const sProven = candidate(S1, ago(3 * DAY), PROVEN, `${PREFIX} proven post about pricing pages`);
const sLow = candidate(S1, ago(3 * DAY + HOUR), LOW, `${PREFIX} quiet post about nothing much`);
const sQuar = candidate(S1, ago(3 * DAY + 2 * HOUR), DISCUSSION, `${PREFIX}quar post that will be set aside`);
const sBlocked = candidate(S1, ago(3 * DAY + 3 * HOUR), DISCUSSION, `${PREFIX} post that was set aside before anyone saved it`);
const dPosts = [1, 2, 3, 4, 5].map((n) =>
  candidate(S2, ago((n + 1) * DAY), n % 2 === 0 ? PROVEN : DISCUSSION, n === 3 ? `Listing post ${n} about ${PREFIX}zeta onboarding` : `Listing post ${n} about onboarding`),
);

// Posts by watched creators.
const w1Proven = [2, 3, 4].map((d) => candidate(W1, ago(d * DAY), PROVEN, `${PREFIX} W1 proven ${d}d`));
const w1Emerging = [6, 8].map((h) => candidate(W1, ago(h * HOUR), EMERGING, `${PREFIX} W1 emerging ${h}h`));
const w1Discussion = [3, 5].map((d) => candidate(W1, ago(d * DAY + 30 * 60_000), DISCUSSION, `${PREFIX} W1 discussion ${d}d`));
const w1Low = candidate(W1, ago(DAY), LOW, `${PREFIX} W1 low reach`);
const w1Old = candidate(W1, ago(20 * DAY), PROVEN, `${PREFIX} W1 proven but old`);
const w2Discussion = candidate(W2, ago(2 * DAY), DISCUSSION, `${PREFIX} W2 discussion`);
const w2Low = candidate(W2, ago(DAY + HOUR), LOW, `${PREFIX} W2 low reach`);

let lib = new Map<string, string>();
const libId = (f: Fixture): string => {
  const id = lib.get(f.platformId);
  if (!id) throw new Error(`fixture ${f.platformId} is not in the library`);
  return id;
};

let topicActive = "";
let topicCandidate = "";
const findingIds: string[] = []; // fa1 (newest) … fa4 on the active topic
let findingExpired = "";
let findingToHide = "";

beforeAll(async () => {
  policy = await getPolicy();
  [alice, bob, carol, dave, uma, erin, fay] = await Promise.all([
    createActor("alice"),
    createActor("bob"),
    createActor("carol"),
    createActor("dave"),
    createActor("uma", { verified: false }),
    createActor("erin"),
    createActor("fay"),
  ]);

  lib = await addToLibrary(policy, [
    sProven,
    sLow,
    sQuar,
    sBlocked,
    ...dPosts,
    ...w1Proven,
    ...w1Emerging,
    ...w1Discussion,
    w1Low,
    w1Old,
    w2Discussion,
    w2Low,
  ]);
  if (await quarantinePost(libId(sBlocked), "test: set aside")) quarantinedIds.push(libId(sBlocked));

  topicActive = await insertTopic("topic", "active");
  topicCandidate = await insertTopic("cand", "candidate");
  for (let i = 1; i <= 4; i += 1) findingIds.push(await insertFinding(topicActive, `fa${i}`, `Finding ${i} ${PREFIX}`, { at: ago(i * HOUR) }));
  findingExpired = await insertFinding(topicActive, "fexp", `Expired finding ${PREFIX}`, { status: "expired", at: ago(10 * DAY) });
  findingToHide = await insertFinding(topicCandidate, "fhide", `Withdrawn finding ${PREFIX}`, { at: ago(2 * HOUR) });
}, LONG);

afterAll(async () => {
  vi.restoreAllMocks();
  const db = svc();
  if (userIds.length) {
    await db.from("saved_items").delete().in("user_id", userIds);
    await db.from("watchlists").delete().in("user_id", userIds);
    await db.from("content_drafts").delete().in("user_id", userIds);
    await db.from("research_sessions").delete().in("user_id", userIds);
    await db.from("provider_calls").delete().in("user_id", userIds);
    await db
      .from("rate_limits")
      .delete()
      .in(
        "bucket",
        userIds.flatMap((id) => [saveReadBucket(id), watchReadBucket(id)]),
      );
  }
  if (quarantinedIds.length) await db.from("system_events").delete().eq("code", "post_quarantined").in("detail->>postId", quarantinedIds);
  if (topicIds.length) {
    await db.from("findings").delete().in("topic_id", topicIds);
    await db.from("topics").delete().in("id", topicIds);
  }
  // Removes their posts and observations too.
  await db.from("creators").delete().like("handle_lower", `${PREFIX}%`);
  for (const id of userIds) await db.auth.admin.deleteUser(id);
}, LONG);

/* ------------------------------------------------------------------------------------------------
 * Fixtures
 * ---------------------------------------------------------------------------------------------- */

describe("fixtures", () => {
  it("are classed as each test expects", async () => {
    const want: [Fixture, string][] = [
      [sProven, "high_performer"],
      [sLow, "unqualified"],
      [dPosts[0], "discussion"],
      [dPosts[1], "high_performer"],
      ...w1Proven.map((f): [Fixture, string] => [f, "high_performer"]),
      ...w1Emerging.map((f): [Fixture, string] => [f, "emerging"]),
      ...w1Discussion.map((f): [Fixture, string] => [f, "discussion"]),
      [w1Low, "unqualified"],
      [w1Old, "high_performer"],
      [w2Discussion, "discussion"],
      [w2Low, "unqualified"],
    ];
    const classes = await classesOf(want.map(([f]) => libId(f)));
    expect(want.map(([f]) => classes.get(libId(f)))).toEqual(want.map(([, c]) => c));
  });
});

/* ------------------------------------------------------------------------------------------------
 * 1–3. Saving posts
 * ---------------------------------------------------------------------------------------------- */

describe("saving posts", () => {
  let aliceProvenItem = "";

  it("saves a library post by id and by link, once, without reading anything", async () => {
    const before = readCount();
    const first = await savePost(alice, { postId: libId(sProven), source: "app", note: "  Strong opener  ", tags: ["Hooks", "#pricing"] });
    aliceProvenItem = first.id;
    expect(first.kind).toBe("post");
    expect(first.note).toBe("Strong opener");
    expect(first.tags).toEqual(["hooks", "pricing"]);
    expect(first.source).toBe("app");
    if (first.kind !== "post" || first.post.state !== "available") throw new Error("expected an available saved post");
    expect(first.post.postId).toBe(libId(sProven));
    expect(first.post.classLabel).toBe("High performer");
    expect(first.post.proven).toBe(true);
    expect(first.post.evidence.metrics.views).toBe(40_000);
    expect(first.post.evidence.handle).toBe(S1);
    expect(first.post.observedAt).not.toBeNull();

    // The same post by any link form: the same item, note and tags kept when not given.
    for (const url of [
      `https://twitter.com/${S1}/status/${sProven.platformId}?s=20`,
      `x.com/${S1}/status/${sProven.platformId}`,
      `https://mobile.twitter.com/${S1}/status/${sProven.platformId}/photo/1`,
      `https://x.com/i/status/${sProven.platformId}`,
    ]) {
      const again = await savePost(alice, { url, source: "extension" });
      expect(again.id).toBe(first.id);
      expect(again.note).toBe("Strong opener");
      expect(again.tags).toEqual(["hooks", "pricing"]);
    }
    // Given again: note and tags change.
    const changed = await savePost(alice, { postId: libId(sProven), source: "app", note: "Reworked", tags: ["hooks"] });
    expect(changed.id).toBe(first.id);
    expect(changed.note).toBe("Reworked");
    expect(changed.tags).toEqual(["hooks"]);
    expect(readCount()).toBe(before);
    expect(await countSaved(alice)).toBe(1);
  });

  it("shows a Low reach post as exactly that, never as proof", async () => {
    const item = await savePost(alice, { postId: libId(sLow), source: "app" });
    if (item.kind !== "post" || item.post.state !== "available") throw new Error("expected an available saved post");
    expect(item.post.classLabel).toBe("Low reach");
    expect(item.post.proven).toBe(false);
    expect(item.post.evidence.classification).toBe("unqualified");
  });

  it("refuses unusable input", async () => {
    await expectCode(savePost(alice, { source: "app" }), "invalid_input");
    await expectCode(savePost(alice, { postId: libId(sProven), url: sProven.url, source: "app" }), "invalid_input");
    await expectCode(savePost(alice, { url: "https://example.com/someone/status/1234567890123456789", source: "app" }), "invalid_input");
    await expectCode(savePost(alice, { url: `https://x.com/${S1}`, source: "app" }), "invalid_input");
    await expectCode(savePost(alice, { url: `https://x.com/${S1}/status/${idAt(new Date(NOW.getTime() + 2 * DAY))}`, source: "app" }), "invalid_input");
    await expectCode(savePost(alice, { postId: randomUUID(), source: "app" }), "not_found");
    await expectCode(savePost(alice, { postId: "not-a-uuid", source: "app" }), "not_found");
    await expectCode(savePost(alice, { postId: libId(sProven), source: "app", note: "x".repeat(501) }), "invalid_input");
    await expectCode(savePost(alice, { postId: libId(sProven), source: "app", tags: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }), "invalid_input");
    await expectCode(savePost(alice, { postId: libId(sProven), source: "app", tags: ["no_underscores"] }), "invalid_input");
  });

  it("does not save a post that was set aside, and does not read it again", async () => {
    const before = readCount();
    const err = await expectCode(savePost(alice, { url: sBlocked.url, source: "app" }), "unavailable");
    expect(err.message).toBe(SAVED_MESSAGES.blockedPost);
    expect(readCount()).toBe(before);
  });

  it("does not pay to read a post by an account that was removed, and does not invite a retry", async () => {
    const setAside = handleOf("sb");
    const { error } = await svc().from("creators").insert({ handle: setAside, status: "removed", discovered_via: "test" });
    if (error) throw new Error(error.message);
    const savedBefore = await countSaved(alice);

    // The link names the account: refused without a read.
    const before = reads.posts.length;
    const byLink = await expectCode(savePost(alice, { url: `https://x.com/${setAside}/status/${idAt(ago(9 * DAY))}`, source: "app" }), "unavailable");
    expect(byLink.message).toBe(SAVED_MESSAGES.blockedPost);
    expect(reads.posts.length).toBe(before);

    // The link names no account and the read shows the post is theirs: nothing is stored, and the
    // customer is told it is not available rather than to try again (no later read could store it).
    const platformId = idAt(ago(9 * DAY + HOUR));
    authors.set(platformId, setAside);
    const afterRead = await expectCode(savePost(alice, { url: `https://x.com/i/status/${platformId}`, source: "app" }), "unavailable");
    expect(afterRead.message).toBe(SAVED_MESSAGES.blockedPost);
    expect(reads.posts.length).toBe(before + 1);
    expect(await postRowByPlatformId(platformId)).toBeNull();
    expect(await countSaved(alice)).toBe(savedBefore);
  });

  it("reads nothing, and uses none of the day's reads, while the operator has paused customer work", async () => {
    const bucket = saveReadBucket(alice.userId);
    const window = { limit: SAVED_LIMITS.newPostReadsPerDay, windowSeconds: 86_400 };
    const usedBefore = (await peekLimit(bucket, window)).used;
    const before = readCount();
    policyState.pausedUserResearch = true;
    try {
      const err = await expectCode(savePost(alice, { url: `https://x.com/${READER}/status/${idAt(ago(10 * DAY))}`, source: "app" }), "paused");
      expect(err.message).toBe(SAVED_MESSAGES.readsPaused);
      // Posts the library already holds can still be saved.
      expect((await savePost(alice, { url: sProven.url, source: "app" })).kind).toBe("post");
    } finally {
      policyState.pausedUserResearch = false;
    }
    expect(readCount()).toBe(before);
    expect((await peekLimit(bucket, window)).used).toBe(usedBefore);
  });

  it("reads an unknown post once, stores and classes it, then saves it; a second save reads nothing", async () => {
    const platformId = idAt(ago(2 * DAY));
    const before = reads.posts.length;
    const item = await savePost(alice, { url: `https://x.com/${READER}/status/${platformId}`, source: "app", tags: ["found"] });
    expect(reads.posts.length).toBe(before + 1);
    expect(reads.posts[reads.posts.length - 1]).toEqual({ ids: [platformId], origin: "user", userId: alice.userId });

    const row = await postRowByPlatformId(platformId);
    expect(row).not.toBeNull();
    expect(row?.status).toBe("active");
    expect(row?.discovered_via).toBe("saved");
    expect(row?.classification).not.toBeNull();
    expect(row?.assessed_at).not.toBeNull();
    if (item.kind !== "post" || item.post.state !== "available") throw new Error("expected an available saved post");
    expect(item.post.postId).toBe(row?.id);
    expect(item.post.evidence.platform_post_id).toBe(platformId);
    expect(item.post.evidence.handle).toBe(READER);

    // Saved again (by link, by anyone): the library already has it.
    const again = await savePost(alice, { url: `https://x.com/${READER}/status/${platformId}`, source: "app" });
    expect(again.id).toBe(item.id);
    const bobs = await savePost(bob, { url: `https://twitter.com/${READER}/status/${platformId}`, source: "api" });
    expect(bobs.id).not.toBe(item.id);
    expect(bobs.source).toBe("api");
    expect(reads.posts.length).toBe(before + 1);
  });

  it("attributes a read to where the save came from", async () => {
    const platformId = idAt(ago(3 * DAY));
    const item = await savePost(alice, { url: `https://x.com/${READER}/status/${platformId}`, source: "mcp" });
    expect(item.source).toBe("mcp");
    expect(reads.posts[reads.posts.length - 1]).toEqual({ ids: [platformId], origin: "mcp", userId: alice.userId });
  });

  it("saves nothing when the post cannot be read (2)", async () => {
    const savedBefore = await countSaved(alice);

    // Published two minutes ago: the reader returns nothing for it.
    const fresh = idAt(ago(2 * 60_000));
    const callsBefore = reads.posts.length;
    const err = await expectCode(savePost(alice, { url: `https://x.com/${READER}/status/${fresh}`, source: "app" }), "unavailable");
    expect(err.message).toBe(SAVED_MESSAGES.readUnavailable);
    expect(reads.posts.length).toBe(callsBefore + 1);
    expect(await postRowByPlatformId(fresh)).toBeNull();

    // The provider fails outright.
    const broken = idAt(ago(4 * DAY));
    failingReads.add(broken);
    const err2 = await expectCode(savePost(alice, { url: `https://x.com/${READER}/status/${broken}`, source: "app" }), "unavailable");
    expect(err2.message).toBe(SAVED_MESSAGES.readUnavailable);
    expect(reads.posts.length).toBe(callsBefore + 2);
    expect(await postRowByPlatformId(broken)).toBeNull();

    expect(await countSaved(alice)).toBe(savedBefore);
  });

  it("limits reads of unknown posts per day, but never saves of known ones (3)", async () => {
    // 39 of carol's 40 reads for today are already used.
    await takeLimit(saveReadBucket(carol.userId), { limit: SAVED_LIMITS.newPostReadsPerDay, windowSeconds: 86_400, cost: SAVED_LIMITS.newPostReadsPerDay - 1 });
    const before = reads.posts.length;
    await savePost(carol, { url: `https://x.com/${READER}/status/${idAt(ago(5 * DAY))}`, source: "app" });
    expect(reads.posts.length).toBe(before + 1);

    const err = await expectCode(savePost(carol, { url: `https://x.com/${READER}/status/${idAt(ago(6 * DAY))}`, source: "app" }), "allowance_reached");
    expect(err.message).toMatch(/40 posts/);
    expect(reads.posts.length).toBe(before + 1);

    const known = await savePost(carol, { postId: libId(sProven), source: "app" });
    expect(known.kind).toBe("post");
    expect(reads.posts.length).toBe(before + 1);
  });

  it("needs a confirmed email to read an unknown post, not to save a known one (3)", async () => {
    const before = readCount();
    const callsBefore = await providerCallsFor(uma.userId);
    await expectCode(savePost(uma, { url: `https://x.com/${READER}/status/${idAt(ago(7 * DAY))}`, source: "app" }), "not_verified");
    expect(readCount()).toBe(before);
    expect(await providerCallsFor(uma.userId)).toBe(callsBefore);
    const known = await savePost(uma, { url: sProven.url, source: "app" });
    expect(known.kind).toBe("post");
  });

  it("stops at the saved-item limit, before any read", async () => {
    // Fill fay's library to the limit with research conversations, written directly.
    const sessions = Array.from({ length: SAVED_LIMITS.maxItems }, () => ({ id: randomUUID(), user_id: fay.userId, title: `${PREFIX} filler` }));
    for (let i = 0; i < sessions.length; i += 1000) {
      const { error } = await svc().from("research_sessions").insert(sessions.slice(i, i + 1000));
      if (error) throw new Error(error.message);
    }
    for (let i = 0; i < sessions.length; i += 1000) {
      const { error } = await svc()
        .from("saved_items")
        .insert(sessions.slice(i, i + 1000).map((s) => ({ user_id: fay.userId, kind: "research", session_id: s.id, source: "app" })));
      if (error) throw new Error(error.message);
    }
    expect(await countSaved(fay)).toBe(SAVED_LIMITS.maxItems);

    const before = readCount();
    const err = await expectCode(savePost(fay, { postId: libId(sProven), source: "app" }), "allowance_reached");
    expect(err.message).toBe(SAVED_MESSAGES.limitReached);
    await expectCode(savePost(fay, { url: `https://x.com/${READER}/status/${idAt(ago(8 * DAY))}`, source: "app" }), "allowance_reached");
    expect(readCount()).toBe(before);
    // Saving something already saved is not a new item.
    const again = await saveResearch(fay, sessions[0].id);
    expect(again.kind).toBe("research");
    expect(await countSaved(fay)).toBe(SAVED_LIMITS.maxItems);
  }, LONG);

  it("edits and removes saved items", async () => {
    const edited = await updateSavedItem(alice, aliceProvenItem, { note: "Final note", tags: ["Launch Ideas", "hooks", "hooks"] });
    expect(edited.note).toBe("Final note");
    expect(edited.tags).toEqual(["launch ideas", "hooks"]);
    const cleared = await updateSavedItem(alice, aliceProvenItem, { note: null });
    expect(cleared.note).toBeNull();
    expect(cleared.tags).toEqual(["launch ideas", "hooks"]);
    await expectCode(updateSavedItem(alice, aliceProvenItem, { note: "x".repeat(SAVED_LIMITS.noteMax + 1) }), "invalid_input");
    await expectCode(updateSavedItem(alice, randomUUID(), { note: "x" }), "not_found");

    const lowItem = (await savedState(alice, { postIds: [libId(sLow)] })).posts[libId(sLow)];
    expect(lowItem).toBeDefined();
    expect(await unsaveByTarget(alice, { kind: "post", id: libId(sLow) })).toBe(true);
    expect(await unsaveByTarget(alice, { kind: "post", id: libId(sLow) })).toBe(false);
    expect(await getSavedItem(alice, lowItem)).toBeNull();
    await expectCode(unsave(alice, lowItem), "not_found");
  });
});

/* ------------------------------------------------------------------------------------------------
 * 4. Research and drafts
 * ---------------------------------------------------------------------------------------------- */

describe("saving research and drafts", () => {
  it("keeps the research saved mark in step with the saved item", async () => {
    const session = await insertSession(alice.userId, `${PREFIX} alice research`);
    expect((await sessionRow(session)).is_saved).toBe(false);

    const item = await saveResearch(alice, session, { note: "Revisit", tags: ["q3"] });
    expect(item.kind).toBe("research");
    if (item.kind !== "research" || item.research.state !== "available") throw new Error("expected available research");
    expect(item.research.title).toBe(`${PREFIX} alice research`);
    expect(item.research.lastRun).toBeNull();
    expect((await sessionRow(session)).is_saved).toBe(true);

    const again = await saveResearch(alice, session);
    expect(again.id).toBe(item.id);
    expect(again.note).toBe("Revisit");

    await unsave(alice, item.id);
    expect((await sessionRow(session)).is_saved).toBe(false);
    expect(await getSavedItem(alice, item.id)).toBeNull();

    await saveResearch(alice, session);
    expect((await sessionRow(session)).is_saved).toBe(true);
    expect(await unsaveByTarget(alice, { kind: "research", id: session })).toBe(true);
    expect((await sessionRow(session)).is_saved).toBe(false);
    expect((await savedState(alice, { sessionIds: [session] })).research).toEqual({});

    // A saved mark without a saved item (written by an older version) is cleared too.
    const marked = await insertSession(alice.userId, `${PREFIX} marked research`, true);
    expect(await unsaveByTarget(alice, { kind: "research", id: marked })).toBe(true);
    expect((await sessionRow(marked)).is_saved).toBe(false);
    expect(await unsaveByTarget(alice, { kind: "research", id: marked })).toBe(false);
  });

  it("saves the customer's own drafts", async () => {
    const draft = await insertDraft(alice.userId, `${PREFIX} alice hooks`);
    const item = await saveDraft(alice, draft, { tags: ["drafts"] });
    if (item.kind !== "draft" || item.draft.state !== "available") throw new Error("expected an available draft");
    expect(item.draft).toMatchObject({ draftId: draft, title: `${PREFIX} alice hooks`, kind: "hooks", platform: "x", status: "ready" });
    expect((await saveDraft(alice, draft)).id).toBe(item.id);
  });

  it("treats somebody else's research and drafts as not found", async () => {
    const bobsSession = await insertSession(bob.userId, `${PREFIX} bob research`);
    const bobsDraft = await insertDraft(bob.userId, `${PREFIX} bob hooks`);
    const unknownSession = await failure(saveResearch(alice, randomUUID()));
    const othersSession = await expectCode(saveResearch(alice, bobsSession), "not_found");
    expect(othersSession.message).toBe(unknownSession.message);
    const unknownDraft = await failure(saveDraft(alice, randomUUID()));
    const othersDraft = await expectCode(saveDraft(alice, bobsDraft), "not_found");
    expect(othersDraft.message).toBe(unknownDraft.message);
    expect((await sessionRow(bobsSession)).is_saved).toBe(false);
    expect(await unsaveByTarget(alice, { kind: "research", id: bobsSession })).toBe(false);
    expect(await savedState(alice, { sessionIds: [bobsSession], draftIds: [bobsDraft] })).toEqual({ posts: {}, findings: {}, research: {}, drafts: {} });
  });

  it("saves findings that have not been withdrawn", async () => {
    const item = await saveFinding(alice, findingIds[0]);
    if (item.kind !== "finding" || item.finding.state !== "current") throw new Error("expected a current finding");
    expect(item.finding.finding.title).toBe(`Finding 1 ${PREFIX}`);
    expect(item.finding.finding.topic?.id).toBe(topicActive);
    expect((await saveFinding(alice, findingIds[0])).id).toBe(item.id);
    await expectCode(saveFinding(alice, randomUUID()), "not_found");
  });
});

/* ------------------------------------------------------------------------------------------------
 * 5. Listing
 * ---------------------------------------------------------------------------------------------- */

describe("listing saved items", () => {
  const davesPostItems: string[] = [];
  let quarItem = "";
  let researchItem = "";
  let draftItem = "";
  let currentFindingItem = "";
  let expiredFindingItem = "";
  let hiddenFindingItem = "";
  let researchSession = "";

  async function allPages(actor: Actor, limit: number, filter: { kind?: "post" | "finding" | "research" | "draft"; tag?: string; q?: string } = {}): Promise<SavedItemView[]> {
    const out: SavedItemView[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const result = await listSaved(actor, { ...filter, limit, cursor });
      out.push(...result.items);
      expect(result.items.length).toBeLessThanOrEqual(limit);
      if (!result.nextCursor) return out;
      cursor = result.nextCursor;
    }
    throw new Error("too many pages");
  }

  beforeAll(async () => {
    // Oldest first, so the newest saves are the posts that lead the list.
    quarItem = (await savePost(dave, { postId: libId(sQuar), source: "app", note: "Set aside later", tags: ["archive"] })).id;
    researchSession = await insertSession(dave.userId, `${PREFIX} launch research`);
    researchItem = (await saveResearch(dave, researchSession, { tags: ["Launch"] })).id;
    draftItem = (await saveDraft(dave, await insertDraft(dave.userId, `${PREFIX} hook ideas`), { tags: ["launch"] })).id;
    currentFindingItem = (await saveFinding(dave, findingIds[1], { note: "Great opening line" })).id;
    expiredFindingItem = (await saveFinding(dave, findingExpired)).id;
    hiddenFindingItem = (await saveFinding(dave, findingToHide)).id;
    for (const [i, f] of dPosts.entries()) {
      davesPostItems.push((await savePost(dave, { postId: libId(f), source: "app", tags: i % 2 === 0 ? ["onboarding"] : ["onboarding", "launch"] })).id);
    }
  }, LONG);

  it("resolves a page of posts in a fixed number of reads, whatever its size", async () => {
    restCalls.length = 0;
    const small = await listSaved(dave, { kind: "post", limit: 2 });
    const smallCalls = restCalls.length;
    restCalls.length = 0;
    const large = await listSaved(dave, { kind: "post", limit: 6 });
    const largeCalls = restCalls.length;
    expect(small.items).toHaveLength(2);
    expect(large.items).toHaveLength(6);
    expect(smallCalls).toBeGreaterThan(0);
    expect(largeCalls).toBe(smallCalls);
    for (const item of large.items) {
      if (item.kind !== "post") throw new Error("expected only posts");
      expect(item.post.state).toBe("available");
    }
  });

  it("shows what happened to items since they were saved, without their content", async () => {
    expect(await quarantinePost(libId(sQuar), "test: set aside after saving")).toBe(true);
    quarantinedIds.push(libId(sQuar));
    const { error } = await svc().from("findings").update({ status: "hidden" }).eq("id", findingToHide);
    if (error) throw new Error(error.message);

    const items = new Map((await allPages(dave, 50)).map((i) => [i.id, i]));
    const quar = items.get(quarItem);
    if (quar?.kind !== "post") throw new Error("expected the saved post");
    expect(quar.post).toEqual({ state: "unavailable", postId: libId(sQuar), message: SAVED_MESSAGES.postUnavailable });
    expect(quar.note).toBe("Set aside later");
    expect(JSON.stringify(quar)).not.toContain(`${PREFIX}quar`);

    const current = items.get(currentFindingItem);
    if (current?.kind !== "finding" || current.finding.state !== "current") throw new Error("expected a current finding");
    expect(current.finding.finding.id).toBe(findingIds[1]);

    const expired = items.get(expiredFindingItem);
    if (expired?.kind !== "finding") throw new Error("expected the expired finding");
    expect(expired.finding).toMatchObject({ state: "no_longer_current", findingId: findingExpired, title: `Expired finding ${PREFIX}`, message: SAVED_MESSAGES.findingNoLongerCurrent });

    const hidden = items.get(hiddenFindingItem);
    if (hidden?.kind !== "finding") throw new Error("expected the withdrawn finding");
    expect(hidden.finding).toEqual({ state: "unavailable", findingId: findingToHide, message: SAVED_MESSAGES.findingUnavailable });
    expect(JSON.stringify(hidden)).not.toContain("Withdrawn finding");

    const research = items.get(researchItem);
    if (research?.kind !== "research" || research.research.state !== "available") throw new Error("expected available research");
    expect(research.research).toMatchObject({ sessionId: researchSession, title: `${PREFIX} launch research`, status: "active", lastRun: null });

    const draft = items.get(draftItem);
    if (draft?.kind !== "draft" || draft.draft.state !== "available") throw new Error("expected an available draft");
    expect(draft.draft).toMatchObject({ title: `${PREFIX} hook ideas`, kind: "hooks", platform: "x", status: "ready" });

    // A post set aside can no longer be found by its text.
    expect((await listSaved(dave, { q: `${PREFIX}quar` })).items).toEqual([]);
  });

  it("filters by kind, tag and search words", async () => {
    const byKind = await allPages(dave, 50, { kind: "finding" });
    expect(new Set(byKind.map((i) => i.id))).toEqual(new Set([currentFindingItem, expiredFindingItem, hiddenFindingItem]));

    const launch = await allPages(dave, 50, { tag: "LAUNCH" });
    expect(new Set(launch.map((i) => i.id))).toEqual(new Set([researchItem, draftItem, davesPostItems[1], davesPostItems[3]]));
    expect(await allPages(dave, 50, { tag: "never-used" })).toEqual([]);
    expect(await allPages(dave, 50, { tag: "%%%" })).toEqual([]);

    const byNote = await allPages(dave, 50, { q: "opening LINE" });
    expect(byNote.map((i) => i.id)).toEqual([currentFindingItem]);

    const byText = await allPages(dave, 50, { q: `${PREFIX}zeta` });
    expect(byText.map((i) => i.id)).toEqual([davesPostItems[2]]);

    const byHandle = await allPages(dave, 50, { q: `@${S2}` });
    expect(new Set(byHandle.map((i) => i.id))).toEqual(new Set(davesPostItems));

    const byTitle = await allPages(dave, 50, { q: "hook ideas" });
    expect(byTitle.map((i) => i.id)).toEqual([draftItem]);

    const combined = await allPages(dave, 50, { kind: "post", tag: "launch", q: "onboarding" });
    expect(new Set(combined.map((i) => i.id))).toEqual(new Set([davesPostItems[1], davesPostItems[3]]));

    await expectCode(listSaved(dave, { kind: "everything" as unknown as "post" }), "invalid_input");
    await expectCode(listSaved(dave, { cursor: "not-a-cursor" }), "invalid_input");
  });

  it("pages newest first with no duplicates or gaps, ties included, while items are added", async () => {
    // Four items saved at exactly the same moment: the cursor must break the tie.
    const tied = [davesPostItems[0], davesPostItems[1], draftItem, researchItem];
    const { error } = await svc().from("saved_items").update({ created_at: "2026-01-02T03:04:05.123456+00:00" }).in("id", tied).eq("user_id", dave.userId);
    if (error) throw new Error(error.message);

    const expected = await svc().from("saved_items").select("id").eq("user_id", dave.userId).order("created_at", { ascending: false }).order("id", { ascending: false });
    if (expected.error) throw new Error(expected.error.message);
    const order = (expected.data ?? []).map((r) => r.id);
    expect(order.length).toBe(11);

    for (const size of [1, 2, 3, 4]) {
      const pages = await allPages(dave, size);
      expect(pages.map((i) => i.id)).toEqual(order);
    }

    // A save between two pages: later pages neither repeat nor skip anything.
    const first = await listSaved(dave, { limit: 4 });
    const added = await savePost(dave, { postId: libId(sProven), source: "app" });
    const rest: string[] = [];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await listSaved(dave, { limit: 4, cursor });
      rest.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    }
    expect([...first.items.map((i) => i.id), ...rest]).toEqual(order);
    expect(rest).not.toContain(added.id);
    expect((await listSaved(dave, { limit: 1 })).items[0].id).toBe(added.id);
  });

  it("reports saved state and tags", async () => {
    const state = await savedState(dave, {
      postIds: [libId(dPosts[0]), libId(dPosts[1]), libId(w1Low)],
      findingIds: [findingIds[1], findingIds[2]],
      sessionIds: [researchSession],
    });
    expect(state.posts).toEqual({ [libId(dPosts[0])]: davesPostItems[0], [libId(dPosts[1])]: davesPostItems[1] });
    expect(state.findings).toEqual({ [findingIds[1]]: currentFindingItem });
    expect(state.research).toEqual({ [researchSession]: researchItem });
    expect(state.drafts).toEqual({});

    const tags = await listTags(dave);
    expect(tags).toEqual([
      { tag: "onboarding", count: 5 },
      { tag: "launch", count: 4 },
      { tag: "archive", count: 1 },
    ]);
  });

  it("reads the same under row-level security as through the service client", async () => {
    const session = await sessionOf(dave);
    const viaRls = await allPages(session, 5);
    const viaService = await allPages(dave, 5);
    expect(viaRls.map((i) => i.id)).toEqual(viaService.map((i) => i.id));
    expect(viaRls.find((i) => i.id === researchItem)).toMatchObject({ kind: "research", research: { state: "available" } });
  });
});

/* ------------------------------------------------------------------------------------------------
 * 6. Watchlists
 * ---------------------------------------------------------------------------------------------- */

describe("watchlists", () => {
  let activityList = "";

  it("creates, renames, lists and deletes lists", async () => {
    const list = await createWatchlist(alice, "  Competitors \n list  ");
    expect(list).toMatchObject({ name: "Competitors list", itemCount: 0, creatorCount: 0, topicCount: 0 });
    const renamed = await renameWatchlist(alice, list.id, "Rivals");
    expect(renamed.name).toBe("Rivals");
    expect((await listWatchlists(alice)).map((l) => l.name)).toContain("Rivals");
    await expectCode(createWatchlist(alice, "   "), "invalid_input");
    await expectCode(createWatchlist(alice, "x".repeat(WATCHLIST_LIMITS.nameMax + 1)), "invalid_input");
    await expectCode(renameWatchlist(alice, randomUUID(), "Nope"), "not_found");

    await deleteWatchlist(alice, list.id);
    expect(await getWatchlist(alice, list.id)).toBeNull();
    expect((await listWatchlists(alice)).map((l) => l.id)).not.toContain(list.id);
    await expectCode(deleteWatchlist(alice, list.id), "not_found");
  });

  it("adds known creators and topics without reading anything; duplicates change nothing", async () => {
    const before = readCount();
    const list = await createWatchlist(alice, "Activity");
    activityList = list.id;
    const w1 = await addCreator(alice, list.id, `@${W1.toUpperCase()}`);
    if (w1.kind !== "creator" || w1.creator.state !== "available") throw new Error("expected an available creator");
    expect(w1.creator.handle).toBe(W1);
    expect(w1.creator.url).toBe(`https://x.com/${W1}`);
    const w2 = await addCreator(alice, list.id, `https://x.com/${W2}`);
    expect(w2.kind).toBe("creator");
    const topic = await addTopic(alice, list.id, topicActive);
    if (topic.kind !== "topic" || topic.topic.state !== "available") throw new Error("expected an available topic");
    expect(topic.topic).toMatchObject({ id: topicActive, slug: `${PREFIX}-topic`, name: `Topic ${PREFIX} topic`, findingCount: 4 });

    expect((await addCreator(alice, list.id, `twitter.com/${W1}`)).itemId).toBe(w1.itemId);
    expect((await addTopic(alice, list.id, topicActive)).itemId).toBe(topic.itemId);
    expect(readCount()).toBe(before);

    await expectCode(addTopic(alice, list.id, topicCandidate), "not_found");
    await expectCode(addTopic(alice, list.id, randomUUID()), "not_found");
    await expectCode(addCreator(alice, list.id, "not a handle!"), "invalid_input");
    await expectCode(addCreator(alice, randomUUID(), W1), "not_found");

    const summary = (await listWatchlists(alice)).find((l) => l.id === list.id);
    expect(summary).toMatchObject({ itemCount: 3, creatorCount: 2, topicCount: 1 });
  });

  it("looks up an unknown account once, then adds it like any other", async () => {
    const fresh = handleOf("new");
    const list = await createWatchlist(alice, "New accounts");
    const before = readCount();
    const item = await addCreator(alice, list.id, `https://x.com/${fresh}`, { source: "extension" });
    expect(reads.profiles).toEqual([fresh]);
    expect(readCount()).toBe(before + 1);
    if (item.kind !== "creator" || item.creator.state !== "available") throw new Error("expected an available creator");
    expect(item.creator.handle.toLowerCase()).toBe(fresh);
    expect(item.creator.followers).not.toBeNull();
    expect(item.creator.followersObservedAt).not.toBeNull();

    const other = await createWatchlist(alice, "Same account again");
    await addCreator(alice, other.id, fresh);
    expect(readCount()).toBe(before + 1);

    // Unconfirmed email: no lookup.
    const umaList = await createWatchlist(uma, "Uma");
    await expectCode(addCreator(uma, umaList.id, handleOf("nv")), "not_verified");
    // An account set aside: no lookup.
    const { error } = await svc().from("creators").insert({ handle: handleOf("blk"), status: "quarantined", discovered_via: "test" });
    if (error) throw new Error(error.message);
    const blocked = await expectCode(addCreator(alice, list.id, handleOf("blk")), "unavailable");
    expect(blocked.message).toBe(WATCHLIST_MESSAGES.blockedCreator);
    // Out of lookups for today: no lookup.
    await takeLimit(watchReadBucket(carol.userId), { limit: WATCHLIST_LIMITS.lookupsPerDay, windowSeconds: 86_400, cost: WATCHLIST_LIMITS.lookupsPerDay });
    const carolList = await createWatchlist(carol, "Carol");
    await expectCode(addCreator(carol, carolList.id, handleOf("lim")), "allowance_reached");
    expect(await addCreator(carol, carolList.id, W1)).toMatchObject({ kind: "creator" });
    expect(readCount()).toBe(before + 1);
  });

  it("looks nothing up, and uses none of the day's lookups, while the operator has paused customer work", async () => {
    const list = await createWatchlist(alice, "Paused");
    const bucket = watchReadBucket(alice.userId);
    const window = { limit: WATCHLIST_LIMITS.lookupsPerDay, windowSeconds: 86_400 };
    const usedBefore = (await peekLimit(bucket, window)).used;
    const before = readCount();
    policyState.pausedUserResearch = true;
    try {
      const err = await expectCode(addCreator(alice, list.id, handleOf("pz")), "paused");
      expect(err.message).toBe(WATCHLIST_MESSAGES.lookupsPaused);
      // Accounts the library already knows can still be added.
      expect((await addCreator(alice, list.id, W1)).kind).toBe("creator");
    } finally {
      policyState.pausedUserResearch = false;
    }
    expect(readCount()).toBe(before);
    expect((await peekLimit(bucket, window)).used).toBe(usedBefore);
    await deleteWatchlist(alice, list.id);
  });

  it("enforces 10 lists and 50 items a list", async () => {
    for (let i = 1; i <= WATCHLIST_LIMITS.maxLists; i += 1) await createWatchlist(erin, `List ${i}`);
    const err = await expectCode(createWatchlist(erin, "One too many"), "allowance_reached");
    expect(err.message).toBe(WATCHLIST_MESSAGES.listLimit);

    const full = (await listWatchlists(erin))[0];
    const fillers = Array.from({ length: WATCHLIST_LIMITS.maxItems - 1 }, (_, i) => ({ handle: handleOf(`f${i + 1}`), discovered_via: "test" }));
    const created = await svc().from("creators").insert(fillers).select("id");
    if (created.error) throw new Error(created.error.message);
    const items = (created.data ?? []).map((c) => ({ watchlist_id: full.id, user_id: erin.userId, kind: "creator", creator_id: c.id }));
    const inserted = await svc().from("watchlist_items").insert(items);
    if (inserted.error) throw new Error(inserted.error.message);

    const fiftieth = await addTopic(erin, full.id, topicActive);
    expect(fiftieth.kind).toBe("topic");
    const before = readCount();
    const limit = await expectCode(addCreator(erin, full.id, W1), "allowance_reached");
    expect(limit.message).toBe(WATCHLIST_MESSAGES.itemLimit);
    await expectCode(addCreator(erin, full.id, handleOf("over")), "allowance_reached");
    expect(readCount()).toBe(before);
    // Already on the list: returned as it is, even when the list is full.
    expect((await addTopic(erin, full.id, topicActive)).itemId).toBe(fiftieth.itemId);

    await removeItem(erin, full.id, fiftieth.itemId);
    await expectCode(removeItem(erin, full.id, fiftieth.itemId), "not_found");
    expect((await addCreator(erin, full.id, W1)).kind).toBe("creator");
    expect((await listWatchlists(erin)).find((l) => l.id === full.id)?.itemCount).toBe(WATCHLIST_LIMITS.maxItems);
  });

  it("shows recent activity from the library only, best first, without reading anything", async () => {
    const before = readCount();
    const callsBefore = await providerCallsFor(alice.userId);
    const view = await getWatchlist(alice, activityList, { since: ago(90 * 60_000) });
    if (!view) throw new Error("expected the watchlist");
    expect(view.items.map((i) => i.kind)).toEqual(["creator", "creator", "topic"]);
    expect(view.activity.windowDays).toBe(14);

    const wanted = [...w1Proven, ...w1Emerging, w2Discussion].map(libId);
    expect(view.activity.posts.map((p) => p.evidence.post_id)).toEqual(wanted);
    expect(view.activity.posts.map((p) => p.classLabel)).toEqual(["High performer", "High performer", "High performer", "Emerging", "Emerging", "Discussion"]);
    expect(view.activity.posts.map((p) => p.proven)).toEqual([true, true, true, false, false, false]);
    expect(view.activity.posts.filter((p) => p.handle === W1)).toHaveLength(WATCHLIST_LIMITS.postsPerCreator);
    expect(view.activity.posts.every((p) => p.evidence.classification !== "unqualified")).toBe(true);
    expect(view.activity.posts.every((p) => p.isNew)).toBe(true);

    expect(view.activity.findings.map((f) => f.finding.id)).toEqual(findingIds.slice(0, 3));
    expect(view.activity.findings.map((f) => f.isNew)).toEqual([true, false, false]);
    expect(view.activity.findings.every((f) => f.topicId === topicActive)).toBe(true);

    const later = await getWatchlist(alice, activityList, { since: new Date(Date.now() + 60_000) });
    expect(later?.activity.posts.some((p) => p.isNew)).toBe(false);

    // A set-aside creator is shown as unavailable, and its posts leave the activity.
    const { error } = await svc().from("creators").update({ status: "quarantined" }).eq("handle_lower", W2);
    if (error) throw new Error(error.message);
    try {
      const after = await getWatchlist(alice, activityList);
      expect(after?.items[1]).toMatchObject({ kind: "creator", creator: { state: "unavailable", message: WATCHLIST_MESSAGES.creatorUnavailable } });
      expect(after?.activity.posts.map((p) => p.evidence.post_id)).toEqual(wanted.slice(0, 5));
    } finally {
      await svc().from("creators").update({ status: "active" }).eq("handle_lower", W2);
    }

    expect(readCount()).toBe(before);
    expect(await providerCallsFor(alice.userId)).toBe(callsBefore);
  });

  it("reads the same under row-level security as through the service client", async () => {
    const session = await sessionOf(alice);
    const viaRls = await getWatchlist(session, activityList);
    const viaService = await getWatchlist(alice, activityList);
    expect(viaRls?.items.map((i) => i.itemId)).toEqual(viaService?.items.map((i) => i.itemId));
    expect(viaRls?.activity.posts.length).toBe(viaService?.activity.posts.length);
  });
});

/* ------------------------------------------------------------------------------------------------
 * 7. Isolation
 * ---------------------------------------------------------------------------------------------- */

describe("isolation", () => {
  it("never shows, changes or removes another customer's saved items, nor reveals they exist", async () => {
    const targetId = (await savedState(alice, { postIds: [libId(sProven)] })).posts[libId(sProven)];
    if (!targetId) throw new Error("expected alice's saved post");
    const target = await getSavedItem(alice, targetId);
    if (!target) throw new Error("expected alice's saved post");
    const random = randomUUID();

    expect(await getSavedItem(bob, target.id)).toBeNull();
    expect((await listSaved(bob, { limit: 50 })).items.map((i) => i.id)).not.toContain(target.id);
    const unknownUpdate = await failure(updateSavedItem(bob, random, { note: "mine now" }));
    const othersUpdate = await expectCode(updateSavedItem(bob, target.id, { note: "mine now" }), "not_found");
    expect(othersUpdate.message).toBe(unknownUpdate.message);
    const unknownUnsave = await failure(unsave(bob, random));
    const othersUnsave = await expectCode(unsave(bob, target.id), "not_found");
    expect(othersUnsave.message).toBe(unknownUnsave.message);
    expect(await unsaveByTarget(bob, { kind: "post", id: libId(sProven) })).toBe(false);
    expect((await savedState(bob, { postIds: [libId(sProven)] })).posts[libId(sProven)]).toBeUndefined();
    expect((await listTags(bob)).map((t) => t.tag)).not.toContain("launch ideas");

    // Alice's item is untouched.
    const still = await getSavedItem(alice, target.id);
    expect(still?.id).toBe(target.id);
    expect(still?.note).toBe(target.note);

    // Bob's own signed-in client cannot read it either.
    const session = await sessionOf(bob);
    const direct = await session.db.from("saved_items").select("id").eq("id", target.id);
    expect(direct.error).toBeNull();
    expect(direct.data).toEqual([]);
  });

  it("never shows, changes or removes another customer's watchlists, nor reveals they exist", async () => {
    const lists = await listWatchlists(alice);
    const target = lists.find((l) => l.itemCount > 0);
    if (!target) throw new Error("expected one of alice's lists with items");
    const view = await getWatchlist(alice, target.id);
    const item = view?.items[0];
    if (!item) throw new Error("expected an item");
    const random = randomUUID();

    expect(await getWatchlist(bob, target.id)).toBeNull();
    expect((await listWatchlists(bob)).map((l) => l.id)).not.toContain(target.id);
    // Each call on Alice's list fails exactly like the same call on a list that does not exist.
    const calls: ((id: string) => Promise<unknown>)[] = [
      (id) => renameWatchlist(bob, id, "Taken"),
      (id) => deleteWatchlist(bob, id),
      (id) => addCreator(bob, id, W1),
      (id) => addTopic(bob, id, topicActive),
      (id) => removeItem(bob, id, item.itemId),
    ];
    for (const call of calls) {
      const others = await expectCode(call(target.id), "not_found");
      const unknown = await failure(call(random));
      expect(others.message).toBe(unknown.message);
    }
    // Bob's own list cannot be used to reach Alice's item either.
    const bobs = await createWatchlist(bob, "Bob");
    await expectCode(removeItem(bob, bobs.id, item.itemId), "not_found");

    const after = await getWatchlist(alice, target.id);
    expect(after?.name).toBe(target.name);
    expect(after?.items.map((i) => i.itemId)).toEqual(view?.items.map((i) => i.itemId));

    const session = await sessionOf(bob);
    const direct = await session.db.from("watchlists").select("id").eq("id", target.id);
    expect(direct.error).toBeNull();
    expect(direct.data).toEqual([]);
    const directItems = await session.db.from("watchlist_items").select("id").eq("watchlist_id", target.id);
    expect(directItems.data).toEqual([]);
  });
});
