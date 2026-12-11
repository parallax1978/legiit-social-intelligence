import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "@/lib/auth/actor";
import { quarantinePost } from "@/lib/corpus";
import type { CreatorReport } from "@/lib/creators/types";
import { env } from "@/lib/env";
import { REFERRAL_BONUS_CAP } from "@/lib/limits";
import { getReferralStats, listReferrals, referralBonus } from "@/lib/referrals/stats";
import { getRemovalRequest, listRemovalRequests, removalRequestBucket, resolveRemovalRequest, submitRemovalRequest } from "@/lib/removals";
import type { DraftContent, EvidenceItem, Report } from "@/lib/research/types";
import { getPolicy } from "@/lib/settings/store";
import { MAX_ACTIVE_SHARES, createShare, findShare, getSharedSnapshot, listShares, revokeShare } from "@/lib/share";
import { ensureProfileForAccount } from "@/lib/auth/profile";
import type { Database, Json } from "@/lib/supabase/database.types";
import { svc } from "@/lib/supabase/service";

/**
 * Sharing, referral statistics and removal requests against the local database. Every account,
 * creator, post, finding, request and counter here carries a random suffix and is removed by its
 * exact id or name afterwards; nothing else in the shared database is touched.
 */

const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
const PREFIX = `itsr${suffix}`;
const MARK = `zq-${suffix}-private-marker`;
const PASSWORD = `It-${suffix}-Pw-7q!`;
const LONG = 120_000;
const X_EPOCH_MS = 1288834974657n;

const handleOf = (tag: string) => `${PREFIX}${tag}`.slice(0, 15);

const userIds: string[] = [];
const removalIds = new Set<string>();
const findingIds: string[] = [];
const ips = new Set<string>();
const referralCodes: string[] = [];

type User = { id: string; email: string };

/* ------------------------------------------------------------------------------------------------
 * Fixtures
 * ---------------------------------------------------------------------------------------------- */

function json(value: unknown): NonNullable<Json> {
  return JSON.parse(JSON.stringify(value)) as NonNullable<Json>;
}

async function createUser(label: string): Promise<User> {
  const email = `it-${suffix}-${label}@example.test`;
  const { data, error } = await svc().auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (error || !data.user) throw new Error(`could not create test user ${label}: ${error?.message ?? "no user"}`);
  userIds.push(data.user.id);
  return { id: data.user.id, email };
}

function actorFor(user: User, opts: { admin?: boolean } = {}): Actor {
  return { userId: user.id, email: user.email, emailVerified: true, isAdmin: opts.admin ?? false, via: "session", scopes: ["*"], db: svc() };
}

function hex4(): string {
  return Math.floor(Math.random() * 0x10000).toString(16);
}

function newIp(): string {
  const ip = `2001:db8:${hex4()}:${hex4()}::7`;
  ips.add(ip);
  return ip;
}

/** A real-looking X post id published `hoursAgo` hours ago. */
function snowflake(hoursAgo = 30): string {
  const ms = BigInt(Date.now() - hoursAgo * 3_600_000);
  const random = BigInt(Math.floor(Math.random() * 4_194_304));
  return (((ms - X_EPOCH_MS) << 22n) | random).toString();
}

async function insertCreator(tag: string, opts: { isPublic?: boolean } = {}): Promise<{ id: string; handle: string }> {
  const handle = handleOf(tag);
  const { data, error } = await svc()
    .from("creators")
    .insert({ platform: "x", handle, display_name: `Creator ${tag}`, followers: 20_000, status: "active", is_public: opts.isPublic ?? false })
    .select("id, handle")
    .single();
  if (error || !data) throw new Error(`could not insert creator: ${error?.message}`);
  return data;
}

type LibraryPost = { id: string; platformPostId: string; handle: string };

async function insertPost(creator: { id: string; handle: string }): Promise<LibraryPost> {
  const platformPostId = snowflake();
  const { data, error } = await svc()
    .from("posts")
    .insert({
      platform: "x",
      platform_post_id: platformPostId,
      creator_id: creator.id,
      url: `https://x.com/${creator.handle}/status/${platformPostId}`,
      text: `Launch thread ${suffix}`,
      posted_at: new Date(Date.now() - 30 * 3_600_000).toISOString(),
      post_type: "original",
      media_type: "none",
      views: 40_000,
      likes: 800,
      metrics_observed_at: new Date().toISOString(),
      observation_count: 1,
      classification: "high_performer",
      status: "active",
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`could not insert post: ${error?.message}`);
  return { id: data.id, platformPostId, handle: creator.handle };
}

async function insertFinding(postIds: string[]): Promise<string> {
  const { data, error } = await svc()
    .from("findings")
    .insert({ kind: "standout_post", title: `Finding ${suffix}`, novelty_key: `it-${suffix}-${Math.random().toString(36).slice(2)}`, status: "active" })
    .select("id")
    .single();
  if (error || !data) throw new Error(`could not insert finding: ${error?.message}`);
  findingIds.push(data.id);
  const links = await svc()
    .from("finding_posts")
    .insert(postIds.map((postId) => ({ finding_id: data.id, post_id: postId, role: "evidence" })));
  if (links.error) throw new Error(links.error.message);
  return data.id;
}

async function findingStatus(id: string): Promise<string | null> {
  const { data } = await svc().from("findings").select("status").eq("id", id).maybeSingle();
  return data?.status ?? null;
}

async function postStatus(id: string): Promise<string | null> {
  const { data } = await svc().from("posts").select("status").eq("id", id).maybeSingle();
  return data?.status ?? null;
}

async function creatorRow(id: string) {
  const { data } = await svc().from("creators").select("status, status_reason, is_public").eq("id", id).maybeSingle();
  return data;
}

function ev(n: number, post: LibraryPost): EvidenceItem {
  return {
    alias: `P${n}`,
    post_id: post.id,
    platform: "x",
    platform_post_id: post.platformPostId,
    url: `https://x.com/${post.handle}/status/${post.platformPostId}`,
    handle: post.handle,
    display_name: null,
    followers: 20_000,
    text: `Launch thread ${suffix}`,
    post_type: "original",
    media_type: "none",
    posted_at: new Date(Date.now() - 30 * 3_600_000).toISOString(),
    observed_at: new Date().toISOString(),
    metrics: { views: 40_000, likes: 800, replies: null, reposts: null, quotes: null, bookmarks: null },
    classification: "high_performer",
    score: 70,
    performance: "Reached 40,000 views.",
    facts: {
      age_hours: 30,
      engagement_rate: 0.02,
      follower_reach: 2,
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

function report(posts: LibraryPost[]): Report {
  return {
    version: 1,
    headline: `Launch threads are working ${suffix}`,
    answer: "Numbered launch threads did best [P1]. A second creator saw the same [P2].",
    confidence: "moderate",
    key_findings: [
      { title: "Numbered promises", detail: "Threads with a number reached more people [P1, P2].", evidence: ["P1", "P2"] },
      { title: "Second creator", detail: "Only this post showed it [P2].", evidence: ["P2"] },
    ],
    patterns: [],
    trends: [],
    audience: [],
    debates: [],
    opportunities: [],
    creators: [],
    limitations: ["We found few older posts."],
    followups: [`Ask more about ${MARK}`],
    evidence: posts.map((p, i) => ev(i + 1, p)),
    window: { from: new Date(Date.now() - 30 * 86_400_000).toISOString(), to: new Date().toISOString() },
    generated_at: new Date().toISOString(),
  };
}

function creatorReport(handle: string, posts: LibraryPost[]): CreatorReport {
  return {
    version: 1,
    handle,
    profile: { handle, display_name: null, bio: "Builder", followers: 20_000, following: 10, followers_observed_at: new Date().toISOString(), url: `https://x.com/${handle}` },
    grade: "B",
    score: 70,
    grade_reason: null,
    dimensions: [],
    stats: {
      window_days: 30,
      posts_read: 10,
      posts_measured: 8,
      posts_settled: 6,
      posts_without_views: 0,
      originals_share: 1,
      median_views: 10_000,
      best_views: 40_000,
      median_engagement_rate: 0.02,
      breakout_count: 0,
      high_performer_count: 2,
      emerging_count: 0,
      posts_per_week: 3,
      consistency: 0.5,
      follower_count: 20_000,
      followers_observed_at: new Date().toISOString(),
      follower_change: null,
      follower_change_note: "Follower growth needs a second look on a later day.",
      reach_per_follower: 0.5,
      top_formats: [],
      usual: null,
    },
    top_posts: posts.map((p, i) => ev(i + 1, p)),
    assessment: null,
    limitations: ["Based on public posts we could read, not the account's private analytics."],
    observed_at: new Date().toISOString(),
    generated_at: new Date().toISOString(),
  };
}

function draftContent(posts: LibraryPost[]): DraftContent {
  return {
    items: [{ label: "Option 1", body: "Three launch lessons [P1].", notes: null, evidence: ["P1"] }],
    rationale: "Built on threads that did well [P1].",
    evidence: posts.map((p, i) => ev(i + 1, p)),
  };
}

/** A conversation with a finished (or unfinished) investigation, full of private text. */
async function insertResearch(user: User, opts: { status?: string; report?: Report | null } = {}): Promise<{ sessionId: string; runId: string }> {
  const db = svc();
  const session = await db
    .from("research_sessions")
    .insert({ user_id: user.id, title: `Research ${MARK}`, context: json({ summary: `Context ${MARK}` }) })
    .select("id")
    .single();
  if (session.error || !session.data) throw new Error(session.error?.message);
  const run = await db
    .from("research_runs")
    .insert({
      session_id: session.data.id,
      user_id: user.id,
      origin: "user",
      question: `How should I launch ${MARK}?`,
      brief: json({ objective: `Launch content for ${MARK}` }),
      status: opts.status ?? "complete",
      phase: opts.status === "running" ? "searching" : "done",
      progress: json([{ key: "plan", label: `Planning ${MARK}`, status: "done", detail: null, at: new Date().toISOString() }]),
      strategy: json({ note: MARK }),
      cost_usd: 1.25,
      report: opts.report === undefined || opts.report === null ? null : json(opts.report),
    })
    .select("id")
    .single();
  if (run.error || !run.data) throw new Error(run.error?.message);
  const messages = await db.from("research_messages").insert([
    { session_id: session.data.id, user_id: user.id, role: "user", kind: "question", content: `How should I launch ${MARK}?`, run_id: run.data.id },
    { session_id: session.data.id, user_id: user.id, role: "user", kind: "question", content: `Follow-up about ${MARK}` },
    { session_id: session.data.id, user_id: user.id, role: "assistant", kind: "answer", content: `Answer about ${MARK}`, data: json({ text: MARK }) },
  ]);
  if (messages.error) throw new Error(messages.error.message);
  return { sessionId: session.data.id, runId: run.data.id };
}

async function insertCreatorReport(user: User, creator: { id: string; handle: string }, posts: LibraryPost[], status = "complete"): Promise<string> {
  const { data, error } = await svc()
    .from("creator_reports")
    .insert({
      creator_id: creator.id,
      handle: creator.handle,
      requested_by: user.id,
      requested_via: "app",
      status,
      report: status === "complete" ? json(creatorReport(creator.handle, posts)) : null,
      cost_usd: 0.4,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(error?.message);
  return data.id;
}

async function insertDraft(user: User, posts: LibraryPost[], status = "ready", sessionId: string | null = null): Promise<string> {
  const { data, error } = await svc()
    .from("content_drafts")
    .insert({
      user_id: user.id,
      session_id: sessionId,
      kind: "thread",
      platform: "x",
      title: `Draft about ${MARK}`,
      content: status === "ready" ? json(draftContent(posts)) : json({}),
      source: json({ request: `Write about ${MARK}`, session_id: sessionId }),
      status,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(error?.message);
  return data.id;
}

async function shareRow(token: string) {
  const { data } = await svc().from("shares").select("*").eq("token", token).maybeSingle();
  return data;
}

async function expectError(promise: Promise<unknown>, code: string): Promise<Error & { code: string }> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: unknown }).code).toBe(code);
    return err as Error & { code: string };
  }
  throw new Error(`expected an error with code "${code}"`);
}

/* ------------------------------------------------------------------------------------------------
 * Accounts and library rows shared by the blocks below
 * ---------------------------------------------------------------------------------------------- */

let owner: User;
let other: User;
let admin: User;
let ownerActor: Actor;
let otherActor: Actor;
let adminActor: Actor;
let alpha: { id: string; handle: string };
let beta: { id: string; handle: string };
let libraryPosts: LibraryPost[];

beforeAll(async () => {
  [owner, other, admin] = await Promise.all([createUser("owner"), createUser("other"), createUser("admin")]);
  await Promise.all([owner, other, admin].map((u) => ensureProfileForAccount(u.id)));
  const updated = await svc()
    .from("profiles")
    .update({ business_context: `We run ${MARK} for clinics`, focus: json({ summary: `Focus ${MARK}` }) })
    .eq("user_id", owner.id);
  if (updated.error) throw new Error(updated.error.message);
  ownerActor = actorFor(owner);
  otherActor = actorFor(other);
  adminActor = actorFor(admin, { admin: true });
  [alpha, beta] = await Promise.all([insertCreator("al"), insertCreator("be")]);
  libraryPosts = [await insertPost(alpha), await insertPost(beta)];
}, LONG);

afterAll(async () => {
  const db = svc();
  const requestIds = [...removalIds];
  if (requestIds.length) {
    await db.from("removal_requests").delete().in("id", requestIds);
    await db.from("audit_log").delete().in("target", requestIds);
  }
  if (findingIds.length) await db.from("findings").delete().in("id", findingIds);
  const creators = (await db.from("creators").select("id").like("handle_lower", `${PREFIX}%`)).data ?? [];
  const creatorIds = creators.map((c) => c.id);
  if (creatorIds.length) {
    const posts = (await db.from("posts").select("id").in("creator_id", creatorIds)).data ?? [];
    if (posts.length) await db.from("system_events").delete().eq("code", "post_quarantined").in("detail->>postId", posts.map((p) => p.id));
    await db.from("system_events").delete().eq("code", "creator_removed").in("detail->>creatorId", creatorIds);
    // Removes their posts, creator reports, ranking entries and finding links too.
    await db.from("creators").delete().in("id", creatorIds);
  }
  if (referralCodes.length) await db.from("referral_visits").delete().in("code", referralCodes);
  if (ips.size) await db.from("rate_limits").delete().in("bucket", [...ips].map(removalRequestBucket));
  if (userIds.length) await db.from("audit_log").delete().in("actor_user_id", userIds);
  // Sessions, runs, messages, drafts, shares and referrals go with the accounts.
  for (const id of userIds) await db.auth.admin.deleteUser(id);
}, LONG);

/* ------------------------------------------------------------------------------------------------
 * Sharing
 * ---------------------------------------------------------------------------------------------- */

describe("sharing", () => {
  it("shares a finished investigation; the public snapshot carries nothing private and counts views", async () => {
    const { sessionId, runId } = await insertResearch(owner, { report: report(libraryPosts) });
    const { token, url } = await createShare(ownerActor, { kind: "research", runId });
    expect(token).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    expect(url).toBe(`${env.siteUrl()}/r/${token}`);

    const view = await getSharedSnapshot(token);
    expect(view).not.toBeNull();
    if (!view || view.snapshot.kind !== "research") throw new Error("expected a research snapshot");
    expect(view.kind).toBe("research");
    expect(view.title).toBe(`Launch threads are working ${suffix}`);
    expect(view.withdrawn).toBe(0);
    expect(view.snapshot.report.evidence.map((e) => e.alias)).toEqual(["P1", "P2"]);

    // The question, follow-up, conversation memory, brief, business context and focus all carry
    // the marker; none of it, and no account, session or run id, may reach a visitor.
    const row = await shareRow(token);
    for (const text of [JSON.stringify(view), JSON.stringify(row?.snapshot), row?.title ?? ""]) {
      expect(text).not.toContain(MARK);
      expect(text).not.toContain(owner.id);
      expect(text).not.toContain(owner.email);
      expect(text).not.toContain(sessionId);
      expect(text).not.toContain(runId);
    }
    expect(row?.session_id).toBe(sessionId);
    expect(row?.run_id).toBe(runId);
    expect(row?.view_count).toBe(1);

    await getSharedSnapshot(token, { countView: false });
    expect((await shareRow(token))?.view_count).toBe(1);
    await getSharedSnapshot(token);
    expect((await shareRow(token))?.view_count).toBe(2);
  });

  it("refuses unfinished and foreign sources, and returns the same link for the same source", async () => {
    const running = await insertResearch(owner, { status: "running" });
    await expectError(createShare(ownerActor, { kind: "research", runId: running.runId }), "not_ready");
    const noReport = await insertResearch(owner, { status: "complete", report: null });
    await expectError(createShare(ownerActor, { kind: "research", runId: noReport.runId }), "not_ready");

    const finished = await insertResearch(owner, { report: report(libraryPosts) });
    const reportId = await insertCreatorReport(owner, alpha, [libraryPosts[0]]);
    const draftId = await insertDraft(owner, [libraryPosts[0]]);
    const queuedReport = await insertCreatorReport(owner, alpha, [], "queued");
    const pendingDraft = await insertDraft(owner, [], "pending");
    await expectError(createShare(ownerActor, { kind: "creator_report", reportId: queuedReport }), "not_ready");
    await expectError(createShare(ownerActor, { kind: "draft", draftId: pendingDraft }), "not_ready");

    // Someone else's work behaves exactly like work that does not exist.
    await expectError(createShare(otherActor, { kind: "research", runId: finished.runId }), "not_found");
    await expectError(createShare(otherActor, { kind: "creator_report", reportId }), "not_found");
    await expectError(createShare(otherActor, { kind: "draft", draftId }), "not_found");
    await expectError(createShare(ownerActor, { kind: "research", runId: "00000000-0000-4000-8000-000000000000" }), "not_found");
    await expectError(createShare(ownerActor, { kind: "research", runId: "not-an-id" }), "not_found");
    expect(await findShare(otherActor, { kind: "research", runId: finished.runId })).toBeNull();

    const first = await createShare(ownerActor, { kind: "research", runId: finished.runId });
    const second = await createShare(ownerActor, { kind: "research", runId: finished.runId });
    expect(second.token).toBe(first.token);
    expect(await findShare(ownerActor, { kind: "research", runId: finished.runId })).toEqual(first);

    const creatorShare = await createShare(ownerActor, { kind: "creator_report", reportId });
    const creatorView = await getSharedSnapshot(creatorShare.token);
    expect(creatorView?.title).toBe(`@${alpha.handle}`);
    expect(JSON.stringify(creatorView)).not.toContain(owner.id);

    const draftShare = await createShare(ownerActor, { kind: "draft", draftId });
    const draftView = await getSharedSnapshot(draftShare.token);
    expect(draftView?.title).toBe("Thread for X");
    const draftJson = JSON.stringify(draftView);
    expect(draftJson).not.toContain(MARK);
    expect(draftJson).not.toContain(owner.id);

    const listed = await listShares(ownerActor);
    const mine = listed.find((s) => s.token === draftShare.token);
    expect(mine).toMatchObject({ kind: "draft", title: "Thread for X", revoked: false, source: { kind: "draft", draftId } });
    expect((await listShares(otherActor)).some((s) => s.token === draftShare.token)).toBe(false);
  });

  it("a revoked link reads as nothing, only its owner can revoke it, and at most 50 are active", async () => {
    const { runId } = await insertResearch(owner, { report: report(libraryPosts) });
    const { token } = await createShare(ownerActor, { kind: "research", runId });

    await expectError(revokeShare(otherActor, token), "not_found");
    expect(await getSharedSnapshot(token, { countView: false })).not.toBeNull();

    await revokeShare(ownerActor, token);
    expect(await getSharedSnapshot(token)).toBeNull();
    await revokeShare(ownerActor, token); // already off: nothing changes
    expect((await listShares(ownerActor)).find((s) => s.token === token)).toMatchObject({ revoked: true });
    expect((await shareRow(token))?.view_count).toBe(0);
    await expectError(revokeShare(ownerActor, "bad token"), "not_found");

    // Sharing again after revoking makes a new link; the old one stays dead.
    const again = await createShare(ownerActor, { kind: "research", runId });
    expect(again.token).not.toBe(token);
    expect(await getSharedSnapshot(token)).toBeNull();

    // The limit counts active links only.
    const limited = await createUser("limited");
    const limitedActor = actorFor(limited);
    const rows = Array.from({ length: MAX_ACTIVE_SHARES }, (_, i) => ({
      token: `it${suffix}limit${String(i).padStart(3, "0")}xxxxxxxxxx`,
      user_id: limited.id,
      kind: "research",
      title: "Filler",
      snapshot: json({}),
    }));
    const filled = await svc().from("shares").insert(rows);
    if (filled.error) throw new Error(filled.error.message);
    const own = await insertResearch(limited, { report: report(libraryPosts) });
    const refused = await expectError(createShare(limitedActor, { kind: "research", runId: own.runId }), "allowance_reached");
    expect(refused.message).toContain("50");
    await revokeShare(limitedActor, rows[0].token);
    const allowed = await createShare(limitedActor, { kind: "research", runId: own.runId });
    expect(await getSharedSnapshot(allowed.token, { countView: false })).not.toBeNull();
  });

  it("deleting the conversation removes its link", async () => {
    const { sessionId, runId } = await insertResearch(owner, { report: report(libraryPosts) });
    const { token } = await createShare(ownerActor, { kind: "research", runId });
    expect(await shareRow(token)).not.toBeNull();
    const deleted = await svc().from("research_sessions").delete().eq("id", sessionId).eq("user_id", owner.id);
    if (deleted.error) throw new Error(deleted.error.message);
    expect(await shareRow(token)).toBeNull();
    expect(await getSharedSnapshot(token)).toBeNull();

    // A deleted draft takes its link with it too.
    const draftId = await insertDraft(owner, [libraryPosts[0]]);
    const draftLink = await createShare(ownerActor, { kind: "draft", draftId });
    await svc().from("content_drafts").delete().eq("id", draftId);
    expect(await getSharedSnapshot(draftLink.token)).toBeNull();
  });

  it("a post set aside after sharing disappears from the public evidence", async () => {
    const gamma = await insertCreator("ga");
    const posts = [await insertPost(gamma), await insertPost(beta)];
    const { runId } = await insertResearch(owner, { report: report(posts) });
    const { token } = await createShare(ownerActor, { kind: "research", runId });

    expect(await quarantinePost(posts[1].id, "integrity check")).toBe(true);
    const view = await getSharedSnapshot(token);
    if (!view || view.snapshot.kind !== "research") throw new Error("expected a research snapshot");
    expect(view.withdrawn).toBe(1);
    expect(view.snapshot.report.evidence.map((e) => e.post_id)).toEqual([posts[0].id]);
    expect(view.snapshot.report.answer).toBe("Numbered launch threads did best [P1]. A second creator saw the same.");
    expect(view.snapshot.report.key_findings[1]).toEqual({ title: "Second creator", detail: "Only this post showed it.", evidence: [] });
    expect(JSON.stringify(view)).not.toContain(posts[1].platformPostId);
    // The stored snapshot itself stays frozen.
    expect(JSON.stringify((await shareRow(token))?.snapshot)).toContain(posts[1].platformPostId);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Referral statistics
 * ---------------------------------------------------------------------------------------------- */

describe("referral statistics", () => {
  it("counts visits, sign-ups and confirmed referrals from the customer's own code and names nobody", async () => {
    const referrer = await createUser("referrer");
    const referred = await Promise.all([createUser("ref1"), createUser("ref2"), createUser("ref3")]);
    const profile = await ensureProfileForAccount(referrer.id);
    const otherProfile = await ensureProfileForAccount(other.id);
    referralCodes.push(profile.referral_code, otherProfile.referral_code);

    const db = svc();
    const visits = await db.from("referral_visits").insert([
      { code: profile.referral_code, day: "2026-01-03", visits: 3 },
      { code: profile.referral_code, day: "2026-01-04", visits: 4 },
      { code: otherProfile.referral_code, day: "2026-01-03", visits: 100 },
    ]);
    if (visits.error) throw new Error(visits.error.message);
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    const referrals = await db.from("referrals").insert([
      { referrer_user_id: referrer.id, referred_user_id: referred[0].id, code: profile.referral_code, status: "signed_up", created_at: day(3) },
      { referrer_user_id: referrer.id, referred_user_id: referred[1].id, code: profile.referral_code, status: "verified", created_at: day(2), verified_at: day(1) },
      { referrer_user_id: referrer.id, referred_user_id: referred[2].id, code: profile.referral_code, status: "active", created_at: day(1), verified_at: day(1) },
    ]).select("id");
    if (referrals.error) throw new Error(referrals.error.message);
    const referralRowIds = (referrals.data ?? []).map((r) => r.id);
    expect(referralRowIds).toHaveLength(3);

    const actor = actorFor(referrer);
    const policy = await getPolicy({ fresh: true });
    const stats = await getReferralStats(actor);
    expect(stats).toEqual({
      code: profile.referral_code,
      link: `${env.siteUrl()}/?ref=${profile.referral_code}`,
      visits: 7,
      signups: 3,
      verified: 2,
      bonusResearchPerDay: policy.usage.referralBonusResearch * 2,
      bonusPerReferral: policy.usage.referralBonusResearch,
      cap: REFERRAL_BONUS_CAP,
    });
    expect(referralBonus(REFERRAL_BONUS_CAP + 15, 2)).toBe(2 * REFERRAL_BONUS_CAP);

    const list = await listReferrals(actor);
    expect(list.items).toEqual([
      { joinedAt: day(1).slice(0, 10), status: "active" },
      { joinedAt: day(2).slice(0, 10), status: "verified" },
      { joinedAt: day(3).slice(0, 10), status: "signed_up" },
    ]);
    expect(list.nextCursor).toBeNull();
    const firstPage = await listReferrals(actor, { limit: 2 });
    expect(firstPage.items.map((i) => i.status)).toEqual(["active", "verified"]);
    const secondPage = await listReferrals(actor, { limit: 2, cursor: firstPage.nextCursor });
    expect(secondPage.items.map((i) => i.status)).toEqual(["signed_up"]);
    expect(secondPage.nextCursor).toBeNull();
    // The cursor travels in the page address: it carries no sign-up time (the list shows the day
    // only) and no row id.
    const cursorText = Buffer.from(firstPage.nextCursor ?? "", "base64url").toString("utf8");
    expect(cursorText).not.toMatch(/\d{2}:\d{2}/);
    for (const id of referralRowIds) expect(cursorText).not.toContain(id);
    // A forged cursor starts from the top instead of failing.
    expect((await listReferrals(actor, { limit: 2, cursor: "not-a-cursor" })).items.map((i) => i.status)).toEqual(["active", "verified"]);

    const everything = JSON.stringify({ stats, list, firstPage, secondPage });
    for (const person of referred) {
      expect(everything).not.toContain(person.id);
      expect(everything).not.toContain(person.email);
      expect(everything).not.toContain(person.email.split("@")[0]);
    }

    // Another customer sees only their own code and counts.
    const otherStats = await getReferralStats(otherActor);
    expect(otherStats).toMatchObject({ code: otherProfile.referral_code, visits: 100, signups: 0, verified: 0, bonusResearchPerDay: 0 });
    expect((await listReferrals(otherActor)).items).toEqual([]);

    // Through the customer's own signed-in client, under row-level security and column grants.
    const client = createClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
      db: { schema: "intel" },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const signIn = await client.auth.signInWithPassword({ email: referrer.email, password: PASSWORD });
    if (signIn.error) throw new Error(`could not sign in: ${signIn.error.message}`);
    const sessionActor: Actor = { ...actor, db: client };
    expect(await getReferralStats(sessionActor)).toEqual(stats);
    expect(await listReferrals(sessionActor)).toEqual(list);
    const own = await insertResearch(referrer, { report: report(libraryPosts) });
    const link = await createShare(sessionActor, { kind: "research", runId: own.runId });
    expect((await listShares(sessionActor)).map((s) => s.token)).toEqual([link.token]);
    await revokeShare(sessionActor, link.token);
    expect(await getSharedSnapshot(link.token)).toBeNull();
    await client.auth.signOut();
  });
});

/* ------------------------------------------------------------------------------------------------
 * Removal requests
 * ---------------------------------------------------------------------------------------------- */

describe("removal requests", () => {
  async function submit(input: Parameters<typeof submitRemovalRequest>[0], ip: string): Promise<string> {
    const { id } = await submitRemovalRequest(input, { ip });
    removalIds.add(id);
    return id;
  }

  async function requestRow(id: string) {
    const { data } = await svc().from("removal_requests").select("*").eq("id", id).maybeSingle();
    return data;
  }

  it("validates what the public sends and limits each network to 5 requests a day", async () => {
    const ip = newIp();
    await expectError(submitRemovalRequest({ kind: "post", reference: "https://example.com/a/status/1" }, { ip }), "invalid_input");
    await expectError(submitRemovalRequest({ kind: "post", reference: "https://x.com/name" }, { ip }), "invalid_input");
    await expectError(submitRemovalRequest({ kind: "post", reference: snowflake(-48) }, { ip }), "invalid_input"); // published in the future
    await expectError(submitRemovalRequest({ kind: "creator", reference: "not a handle!" }, { ip }), "invalid_input");
    await expectError(submitRemovalRequest({ kind: "creator", reference: "https://x.com/explore" }, { ip }), "invalid_input");
    await expectError(submitRemovalRequest({ kind: "creator", reference: "@valid_name", email: "nope" }, { ip }), "invalid_input");
    await expectError(submitRemovalRequest({ kind: "creator", reference: "@valid_name", reason: "x".repeat(1001) }, { ip }), "invalid_input");
    await expectError(submitRemovalRequest({ kind: "page" } as unknown as Parameters<typeof submitRemovalRequest>[0], { ip }), "invalid_input");

    // Refused input is not counted: five good requests still go through.
    const ids: string[] = [];
    const postId = snowflake();
    ids.push(
      await submit(
        { kind: "post", reference: `https://twitter.com/Someone/status/${postId}?s=20`, email: `  Person-${suffix}@Example.TEST `, reason: `Please remove\u0007 this‮ post.` },
        ip,
      ),
    );
    for (let i = 0; i < 4; i += 1) ids.push(await submit({ kind: "post", reference: snowflake() }, ip));
    expect(new Set(ids).size).toBe(5);
    await expectError(submitRemovalRequest({ kind: "post", reference: snowflake() }, { ip }), "allowance_reached");

    const stored = await requestRow(ids[0]);
    expect(stored).toMatchObject({
      kind: "post",
      reference: `https://x.com/i/status/${postId}`,
      requester_email: `person-${suffix}@example.test`,
      reason: "Please remove this post.",
      status: "open",
    });

    // The same post asked again (another form of its link, another network) is the same request.
    const again = await submit({ kind: "post", reference: `x.com/someone_else/status/${postId}` }, newIp());
    expect(again).toBe(ids[0]);
    const sameCreatorTwice = [await submit({ kind: "creator", reference: `@${handleOf("zz")}` }, newIp()), await submit({ kind: "creator", reference: `https://X.com/${handleOf("zz").toUpperCase()}/` }, newIp())];
    expect(sameCreatorTwice[0]).toBe(sameCreatorTwice[1]);
    expect((await requestRow(sameCreatorTwice[0]))?.reference).toBe(`@${handleOf("zz")}`);
  });

  it("applies the precaution at once, lets only operators decide, and carries out the decision", async () => {
    const db = svc();
    // A creator with a public page, a ranking entry, posts, and a report a customer shared.
    const delta = await insertCreator("de", { isPublic: true });
    const deltaPosts = [await insertPost(delta), await insertPost(delta)];
    const ranking = await db.from("ranking_entries").insert({ creator_id: delta.id, status: "listed", grade: "B", score: 70 });
    if (ranking.error) throw new Error(ranking.error.message);
    const reportId = await insertCreatorReport(owner, delta, deltaPosts);
    const creatorLink = await createShare(ownerActor, { kind: "creator_report", reportId });
    expect(await getSharedSnapshot(creatorLink.token, { countView: false })).not.toBeNull();
    const onlyDelta = await insertFinding(deltaPosts.map((p) => p.id));
    const mixed = await insertFinding([deltaPosts[0].id, libraryPosts[1].id]);

    // A post with one finding resting only on it and one that also rests on another post.
    const epsilon = await insertCreator("ep");
    const [named, neighbour] = [await insertPost(epsilon), await insertPost(epsilon)];
    const onlyNamed = await insertFinding([named.id]);
    const shared = await insertFinding([named.id, neighbour.id]);
    const sharedRun = await insertResearch(owner, { report: report([named, neighbour]) });
    const researchLink = await createShare(ownerActor, { kind: "research", runId: sharedRun.runId });

    const creatorRequest = await submit({ kind: "creator", reference: `https://x.com/${delta.handle.toUpperCase()}`, email: `it-${suffix}@example.test`, reason: "It is my account." }, newIp());
    const postRequest = await submit({ kind: "post", reference: `https://x.com/${epsilon.handle}/status/${named.platformPostId}` }, newIp());

    // Precaution: no longer publicly promoted, still available to research.
    expect(await creatorRow(delta.id)).toMatchObject({ status: "active", is_public: false });
    expect((await db.from("ranking_entries").select("status").eq("creator_id", delta.id).single()).data?.status).toBe("removed");
    expect(await postStatus(deltaPosts[0].id)).toBe("active");
    expect(await getSharedSnapshot(creatorLink.token, { countView: false })).toBeNull();
    await expectError(createShare(ownerActor, { kind: "creator_report", reportId: await insertCreatorReport(owner, delta, deltaPosts) }), "unavailable");
    expect(await findingStatus(onlyNamed)).toBe("hidden");
    expect(await findingStatus(shared)).toBe("active");
    expect(await postStatus(named.id)).toBe("active");
    expect(await findingStatus(onlyDelta)).toBe("active");

    // Only operators can see or decide requests; for anyone else they do not exist.
    await expectError(listRemovalRequests(ownerActor, { status: "open" }), "not_found");
    await expectError(getRemovalRequest(ownerActor, postRequest), "not_found");
    await expectError(resolveRemovalRequest(ownerActor, postRequest, "remove"), "not_found");
    await expectError(resolveRemovalRequest({ ...adminActor, emailVerified: false }, postRequest, "remove"), "not_found");
    expect((await requestRow(postRequest))?.status).toBe("open");

    // Operators page through open requests, newest first.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 200 && !(seen.includes(creatorRequest) && seen.includes(postRequest)); page += 1) {
      const list = await listRemovalRequests(adminActor, { status: "open", limit: 3, cursor });
      expect(list.items.every((r) => r.status === "open")).toBe(true);
      seen.push(...list.items.map((r) => r.id));
      if (!list.nextCursor) break;
      cursor = list.nextCursor;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.indexOf(postRequest)).toBeGreaterThanOrEqual(0);
    expect(seen.indexOf(postRequest)).toBeLessThan(seen.indexOf(creatorRequest));
    const view = await getRemovalRequest(adminActor, creatorRequest);
    expect(view).toMatchObject({ kind: "creator", reference: `@${delta.handle}`, link: `https://x.com/${delta.handle}`, requesterEmail: `it-${suffix}@example.test`, reason: "It is my account.", status: "open" });

    // Remove the post: set aside everywhere, findings resting only on it hidden (also ones found since).
    const lateFinding = await insertFinding([named.id]);
    const postOutcome = await resolveRemovalRequest(adminActor, postRequest, "remove");
    expect(postOutcome).toMatchObject({ decision: "remove", alreadyDecided: false, inLibrary: true, postsQuarantined: 1, findingsHidden: 1 });
    expect(postOutcome.request).toMatchObject({ status: "done", resolvedBy: admin.id });
    expect(await postStatus(named.id)).toBe("quarantined");
    expect(await findingStatus(lateFinding)).toBe("hidden");
    expect(await findingStatus(shared)).toBe("active");
    const researchView = await getSharedSnapshot(researchLink.token, { countView: false });
    if (!researchView || researchView.snapshot.kind !== "research") throw new Error("expected a research snapshot");
    expect(researchView.snapshot.report.evidence.map((e) => e.post_id)).toEqual([neighbour.id]);
    const audited = await db.from("audit_log").select("actor_user_id, action, detail").eq("target", postRequest).order("id", { ascending: true });
    expect(audited.data).toEqual([
      { actor_user_id: null, action: "removal.submit", detail: { kind: "post" } },
      expect.objectContaining({ actor_user_id: admin.id, action: "removal.resolve", detail: expect.objectContaining({ decision: "remove", postsQuarantined: 1 }) }),
    ]);
    expect(JSON.stringify(audited.data)).not.toContain("@example.test");

    // The same decision again changes nothing; the other decision is refused.
    expect(await resolveRemovalRequest(adminActor, postRequest, "remove")).toMatchObject({ alreadyDecided: true, postsQuarantined: 0 });
    await expectError(resolveRemovalRequest(adminActor, postRequest, "reject"), "invalid_input");

    // Remove the creator: account removed, every post set aside, findings resting only on it hidden.
    const creatorOutcome = await resolveRemovalRequest(adminActor, creatorRequest, "remove");
    expect(creatorOutcome).toMatchObject({ inLibrary: true, creatorRemoved: true, postsQuarantined: 2, findingsHidden: 1 });
    expect(await creatorRow(delta.id)).toMatchObject({ status: "removed", status_reason: "removal_request", is_public: false });
    expect(await Promise.all(deltaPosts.map((p) => postStatus(p.id)))).toEqual(["quarantined", "quarantined"]);
    expect(await findingStatus(onlyDelta)).toBe("hidden");
    expect(await findingStatus(mixed)).toBe("active");
    expect(await getSharedSnapshot(creatorLink.token)).toBeNull();
  });

  it("judges a finding on all of its evidence, past the 1,000 rows one read returns", async () => {
    // A creator with more posts than one read returns, a finding resting only on them and one that
    // also rests on another creator's post. Every link must be read before deciding.
    const many = await insertCreator("mx");
    const base = (BigInt(Date.now() - 40 * 3_600_000) - X_EPOCH_MS) << 22n;
    const count = 1_050;
    const rows = Array.from({ length: count }, (_, i) => {
      const platformPostId = (base + BigInt(i)).toString();
      return {
        platform: "x",
        platform_post_id: platformPostId,
        creator_id: many.id,
        url: `https://x.com/${many.handle}/status/${platformPostId}`,
        text: `Bulk post ${suffix} ${i}`,
        posted_at: new Date(Date.now() - 40 * 3_600_000).toISOString(),
        post_type: "original",
        media_type: "none",
        status: "active",
      };
    });
    const inserted = await svc().from("posts").insert(rows).select("id");
    if (inserted.error) throw new Error(inserted.error.message);
    const ids = (inserted.data ?? []).map((r) => r.id);
    expect(ids).toHaveLength(count);
    // The other creator's post gets an id that sorts after every other one and is linked last, so
    // in any order the database returns the links in, a read cut off at 1,000 rows misses it.
    const lastId = `ffffffff-ffff-4fff-bfff-${Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}`;
    const outsider = await svc()
      .from("posts")
      .insert({ ...rows[0], id: lastId, platform_post_id: snowflake(), creator_id: beta.id, url: `https://x.com/${beta.handle}/status/1`, text: `Outsider ${suffix}` })
      .select("id")
      .single();
    if (outsider.error) throw new Error(outsider.error.message);
    const onlyMany = await insertFinding(ids.slice(0, 5));
    const mixedMany = await insertFinding([...ids, lastId]);

    const request = await submit({ kind: "creator", reference: `@${many.handle}` }, newIp());
    const outcome = await resolveRemovalRequest(adminActor, request, "remove");
    expect(outcome).toMatchObject({ creatorRemoved: true, postsQuarantined: count, findingsHidden: 1 });
    expect(await findingStatus(onlyMany)).toBe("hidden");
    expect(await findingStatus(mixedMany)).toBe("active");
  }, LONG);

  it("rejecting leaves the content in place, and removing an unknown account keeps it out", async () => {
    const zeta = await insertCreator("ze", { isPublic: true });
    const post = await insertPost(zeta);
    const finding = await insertFinding([post.id]);
    const request = await submit({ kind: "creator", reference: zeta.handle }, newIp());
    expect(await creatorRow(zeta.id)).toMatchObject({ is_public: false });

    const outcome = await resolveRemovalRequest(adminActor, request, "reject");
    expect(outcome).toMatchObject({ decision: "reject", postsQuarantined: 0, creatorRemoved: false });
    expect(outcome.request.status).toBe("rejected");
    expect(await creatorRow(zeta.id)).toMatchObject({ status: "active", is_public: false });
    expect(await postStatus(post.id)).toBe("active");
    expect(await findingStatus(finding)).toBe("active");
    const rejected = await listRemovalRequests(adminActor, { status: "rejected", limit: 100 });
    expect(rejected.items.every((r) => r.status === "rejected")).toBe(true);

    const unknown = handleOf("un");
    const unknownRequest = await submit({ kind: "creator", reference: `@${unknown}` }, newIp());
    const removed = await resolveRemovalRequest(adminActor, unknownRequest, "remove");
    expect(removed).toMatchObject({ inLibrary: false, creatorRemoved: true });
    const tombstone = await svc().from("creators").select("status, is_public").eq("handle_lower", unknown).single();
    expect(tombstone.data).toEqual({ status: "removed", is_public: false });

    await expectError(resolveRemovalRequest(adminActor, "00000000-0000-4000-8000-000000000000", "remove"), "not_found");
  });
});
