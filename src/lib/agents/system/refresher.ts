import "server-only";
import { postsNeedingRefresh, uniqueIds, type LibraryPost } from "@/lib/corpus";
import { enqueueMany, type EnqueueItem } from "@/lib/jobs/queue";
import { PRIORITY } from "@/lib/jobs/types";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { REFRESH_BATCH } from "../refresh";
import type { AgentTickContext, AgentTickResult } from "./index";

/**
 * Metrics Refresher: chooses which promising recent posts get a second, later look, and queues
 * the reads (`post.refresh`). The tick itself never calls the provider.
 */

const HOUR_MS = 3_600_000;
const SAVED_WINDOW_MS = 3 * 24 * HOUR_MS;

/** What prioritisation needs to know about one candidate post. */
export type RefreshCandidate = Pick<LibraryPost, "id" | "creatorId" | "postedAt" | "classification" | "score" | "observedAt" | "observationCount">;

export type RefreshSignals = {
  /** Posts a customer saved in the last three days. */
  savedPostIds: ReadonlySet<string>;
  /** Creators on any customer's watchlist. */
  watchedCreatorIds: ReadonlySet<string>;
  /** Posts that already have a refresh queued or running. */
  queuedPostIds?: ReadonlySet<string>;
};

/**
 * Priority tier of one candidate (lower is more urgent), or null when it must not be read:
 *   1 saved by a customer in the last three days
 *   2 Emerging and younger than 48 hours
 *   3 proven (Breakout / High performer), younger than 72 hours, observed only once
 *   4 by a creator on a watchlist
 *   5 everything else
 * Low reach and unclassified posts are never read. Pure.
 */
export function refreshTier(post: RefreshCandidate, signals: RefreshSignals, now: Date): 1 | 2 | 3 | 4 | 5 | null {
  if (post.classification === null || post.classification === "unqualified") return null;
  if (signals.queuedPostIds?.has(post.id)) return null;
  const ageMs = now.getTime() - post.postedAt.getTime();
  if (signals.savedPostIds.has(post.id)) return 1;
  if (post.classification === "emerging" && ageMs < 48 * HOUR_MS) return 2;
  if ((post.classification === "verified_outlier" || post.classification === "high_performer") && ageMs < 72 * HOUR_MS && post.observationCount <= 1) return 3;
  if (signals.watchedCreatorIds.has(post.creatorId)) return 4;
  return 5;
}

/** Order candidates by tier, then score (highest first), then the longest unobserved, and keep `limit`. Pure. */
export function prioritiseRefresh<T extends RefreshCandidate>(candidates: readonly T[], signals: RefreshSignals, now: Date, limit: number): T[] {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  const seen = new Set<string>();
  const ranked: { post: T; tier: number }[] = [];
  for (const post of candidates) {
    if (seen.has(post.id)) continue;
    seen.add(post.id);
    const tier = refreshTier(post, signals, now);
    if (tier !== null) ranked.push({ post, tier });
  }
  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const scoreA = a.post.score ?? Number.NEGATIVE_INFINITY;
    const scoreB = b.post.score ?? Number.NEGATIVE_INFINITY;
    if (scoreA !== scoreB) return scoreB - scoreA;
    const seenA = a.post.observedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
    const seenB = b.post.observedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
    if (seenA !== seenB) return seenA - seenB;
    return a.post.id.localeCompare(b.post.id);
  });
  return ranked.slice(0, max).map((r) => r.post);
}

/** Split post ids into refresh jobs of at most one provider request each. Pure. */
export function refreshChunks(postIds: readonly string[], size: number = REFRESH_BATCH): string[][] {
  const step = Math.max(1, Math.floor(size));
  const out: string[][] = [];
  for (let i = 0; i < postIds.length; i += step) out.push(postIds.slice(i, i + step));
  return out;
}

/** The dedupe key of one refresh job: `refresh:<first id>:<count>:<UTC hour>`. Pure. */
export function refreshJobKey(postIds: readonly string[], now: Date): string {
  return `refresh:${postIds[0] ?? "none"}:${postIds.length}:${now.toISOString().slice(0, 13)}`;
}

async function recentlySaved(postIds: readonly string[], now: Date): Promise<Set<string>> {
  const out = new Set<string>();
  const since = new Date(now.getTime() - SAVED_WINDOW_MS).toISOString();
  for (let i = 0; i < postIds.length; i += 100) {
    const rows = unwrapRows(
      await svc().from("saved_items").select("post_id").eq("kind", "post").in("post_id", postIds.slice(i, i + 100)).gte("created_at", since).limit(1000),
      "load recently saved posts",
    );
    for (const row of rows) if (row.post_id) out.add(row.post_id);
  }
  return out;
}

async function watchedCreators(creatorIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < creatorIds.length; i += 100) {
    const rows = unwrapRows(
      await svc().from("watchlist_items").select("creator_id").eq("kind", "creator").in("creator_id", creatorIds.slice(i, i + 100)).limit(1000),
      "load watched creators",
    );
    for (const row of rows) if (row.creator_id) out.add(row.creator_id);
  }
  return out;
}

/** Posts that already have a refresh queued or being worked on. */
async function queuedRefreshes(): Promise<Set<string>> {
  const rows = unwrapRows(await svc().from("jobs").select("payload").eq("kind", "post.refresh").in("status", ["queued", "running"]).limit(1000), "load queued refreshes");
  const out = new Set<string>();
  for (const row of rows) {
    const payload = row.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    const ids = (payload as Record<string, unknown>)["postIds"];
    if (Array.isArray(ids)) for (const id of uniqueIds(ids)) out.add(id);
  }
  return out;
}

/** Tests: restrict the tick to these posts. */
export type RefresherScope = { postIds?: readonly string[] };

/** The posts this cycle should read again, most urgent first. */
export async function selectRefreshPosts(ctx: Pick<AgentTickContext, "policy" | "now">, scope: RefresherScope = {}): Promise<LibraryPost[]> {
  const { policy, now } = ctx;
  const perCycle = policy.metrics.refreshPostsPerCycle;
  if (perCycle <= 0) return [];
  const only = scope.postIds ? new Set(uniqueIds(scope.postIds)) : null;
  const found = await postsNeedingRefresh(
    {
      maxAgeDays: policy.metrics.refreshMaxAgeDays,
      minIntervalMinutes: policy.metrics.refreshMinIntervalMinutes,
      // A scoped call looks through everything that is due, so the scope is found wherever it sorts.
      limit: only ? 5000 : 4 * perCycle,
    },
    now,
  );
  const candidates = only ? found.filter((post) => only.has(post.id)) : found;
  if (candidates.length === 0) return [];
  const [savedPostIds, watchedCreatorIds, queuedPostIds] = await Promise.all([
    recentlySaved(candidates.map((post) => post.id), now),
    watchedCreators([...new Set(candidates.map((post) => post.creatorId))]),
    queuedRefreshes(),
  ]);
  return prioritiseRefresh(candidates, { savedPostIds, watchedCreatorIds, queuedPostIds }, now, perCycle);
}

/** Queue refresh jobs for these posts; returns how many jobs were queued (existing ones are reused). */
export async function enqueueRefreshJobs(postIds: readonly string[], now: Date): Promise<number> {
  const chunks = refreshChunks(uniqueIds(postIds));
  const items: EnqueueItem[] = chunks.map((chunk) => ({
    kind: "post.refresh",
    payload: { postIds: chunk },
    opts: {
      dedupeKey: refreshJobKey(chunk, now),
      lens: "refresher",
      background: true,
      paid: true,
      priority: PRIORITY.background,
      maxAttempts: 2,
    },
  }));
  await enqueueMany(items);
  return items.length;
}

export async function tick(ctx: AgentTickContext, scope: RefresherScope = {}): Promise<AgentTickResult> {
  if (ctx.policy.metrics.refreshPostsPerCycle <= 0) return { status: "skipped", summary: { note: "refresh is switched off (0 posts per cycle)" } };
  const chosen = await selectRefreshPosts(ctx, scope);
  if (chosen.length === 0) return { status: "empty", summary: { posts: 0, jobs: 0 } };
  ctx.signal.throwIfAborted();
  const jobs = await enqueueRefreshJobs(
    chosen.map((post) => post.id),
    ctx.now,
  );
  return { status: "ok", summary: { posts: chosen.length, jobs } };
}
