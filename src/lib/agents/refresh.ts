import "server-only";
import { assessPosts, getPosts, ingestOutcome, isUuid, touchCreatorCounters, uniqueIds, type LibraryPost } from "@/lib/corpus";
import { FatalError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { isValidPostId, normalizeHandle, parsePostUrl } from "@/lib/intel/snowflake";
import type { RawPostCandidate } from "@/lib/intel/validate";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { fetchPosts, recordCallOutcome, type SearchOutcome } from "@/lib/xai";

/**
 * Re-observing specific library posts (job `post.refresh`): a second, later look at a promising
 * post's numbers. It is the only way the product may ever say that a post is still gaining, or
 * that its numbers were confirmed on a second check.
 *
 * What a new reading means (consistent, regressed, corroborating) is decided by the library's
 * ingestion gate; classifying the post again is done by the one qualification engine
 * (`assessPosts`). This module only decides which posts to read, asks for them, and makes sure
 * nothing the provider did not return is touched: absence proves nothing.
 */

/** Posts read in one provider request. The live validation re-read posts in batches of four. */
export const REFRESH_BATCH = 4;
/** Most posts one refresh job accepts (a job is one request; this leaves room for old payloads). */
export const MAX_REFRESH_JOB_POSTS = 20;

export type RefreshContext = {
  policy: Policy;
  now: Date;
  jobId?: string | null;
  signal?: AbortSignal;
};

export type RefreshResult = {
  /** Distinct well-formed ids asked for. */
  requested: number;
  /** Posts the provider returned and the library accepted a reading for. */
  observed: number;
  /** Posts whose evidence went from "reported once" to "confirmed on a second check". */
  upgraded: number;
  /** Posts read again by another job within the minimum interval (not fetched). */
  skippedRecent: number;
  /** Unknown, unavailable or Low reach posts (not fetched). */
  skippedIneligible: number;
  /** Posts asked for that did not come back (left exactly as they were). */
  notReturned: number;
  /** Returned posts whose author did not match the stored author (not stored). */
  authorMismatch: number;
  /** Posts classified again by the qualification engine. */
  reassessed: number;
  costUsd: number;
};

function emptyResult(requested: number): RefreshResult {
  return { requested, observed: 0, upgraded: 0, skippedRecent: 0, skippedIneligible: 0, notReturned: 0, authorMismatch: 0, reassessed: 0, costUsd: 0 };
}

/** The post id and author a provider candidate claims, from its fields or its URL. Pure. */
export function candidateIdentity(candidate: RawPostCandidate): { id: string | null; handle: string | null } {
  const parsed = typeof candidate.url === "string" ? parsePostUrl(candidate.url) : null;
  const rawId = typeof candidate.id === "string" ? candidate.id.trim() : typeof candidate.id === "number" ? String(candidate.id) : null;
  const id = rawId && isValidPostId(rawId) ? rawId : (parsed?.id ?? null);
  const handle = normalizeHandle(candidate.handle) ?? parsed?.handle ?? null;
  return { id, handle };
}

/**
 * Keep only the candidates that are one of the requested posts, by the author the library has
 * on record. A thread read can bring parents and replies along, and a reading that names a
 * different author is not a reading of our post — neither may be written to the library. Pure.
 */
export function keepRequestedCandidates(
  candidates: readonly RawPostCandidate[],
  expected: ReadonlyMap<string, string>,
): { kept: RawPostCandidate[]; mismatched: number; foreign: number } {
  const kept: RawPostCandidate[] = [];
  let mismatched = 0;
  let foreign = 0;
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const { id, handle } = candidateIdentity(candidate);
    const author = id ? expected.get(id) : undefined;
    if (!id || author === undefined || seen.has(id)) {
      foreign++;
      continue;
    }
    if (handle !== null && handle.toLowerCase() !== author.toLowerCase()) {
      mismatched++;
      continue;
    }
    seen.add(id);
    kept.push(candidate);
  }
  return { kept, mismatched, foreign };
}

/** The topic each post is judged in: its post-topic link with the highest relevance (null when it has none). */
async function mainTopics(postIds: readonly string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const id of postIds) out.set(id, null);
  const best = new Map<string, { topicId: string; relevance: number }>();
  for (let i = 0; i < postIds.length; i += 100) {
    const part = postIds.slice(i, i + 100);
    const rows = unwrapRows(await svc().from("post_topics").select("post_id, topic_id, relevance").in("post_id", part).limit(5000), "load post topics");
    for (const row of rows) {
      const relevance = Number(row.relevance);
      const current = best.get(row.post_id);
      if (
        !current ||
        relevance > current.relevance ||
        (relevance === current.relevance && row.topic_id.localeCompare(current.topicId) < 0)
      ) {
        best.set(row.post_id, { topicId: row.topic_id, relevance: Number.isFinite(relevance) ? relevance : 0 });
      }
    }
  }
  for (const [postId, link] of best) out.set(postId, link.topicId);
  return out;
}

/** Classify posts again, each under its main topic. Returns how many were classified. */
export async function reassessUnderMainTopic(postIds: readonly string[], policy: Policy, now: Date): Promise<number> {
  const ids = uniqueIds(postIds);
  if (ids.length === 0) return 0;
  const topics = await mainTopics(ids);
  const groups = new Map<string | null, string[]>();
  for (const id of ids) {
    const topicId = topics.get(id) ?? null;
    const list = groups.get(topicId) ?? [];
    list.push(id);
    groups.set(topicId, list);
  }
  let assessed = 0;
  for (const [topicId, group] of groups) {
    const result = await assessPosts(group, { topicId, policy, now });
    assessed += result.size;
  }
  return assessed;
}

function isEligible(post: LibraryPost): boolean {
  // Low reach and never-classified posts are not worth a paid look; quarantined and removed posts
  // are never returned by getPosts at all.
  return post.classification !== null && post.classification !== "unqualified";
}

function dueForRefresh(post: LibraryPost, now: Date, minIntervalMinutes: number): boolean {
  if (!post.observedAt) return true;
  return now.getTime() - post.observedAt.getTime() >= minIntervalMinutes * 60_000;
}

function assessmentStale(post: LibraryPost): boolean {
  if (!post.assessedAt) return true;
  return post.observedAt !== null && post.assessedAt.getTime() < post.observedAt.getTime();
}

/**
 * Read the given posts again and let the library record what came back. Idempotent: a post read
 * by another job within the minimum interval is not read again, and a post whose last reading
 * was never classified (an earlier attempt stopped half-way) is classified now.
 */
export async function refreshPosts(postIds: readonly string[], ctx: RefreshContext): Promise<RefreshResult> {
  const ids = uniqueIds(postIds);
  if (ids.length > MAX_REFRESH_JOB_POSTS) throw new FatalError(`A refresh job can read at most ${MAX_REFRESH_JOB_POSTS} posts`, { code: "too_many_posts" });
  const result = emptyResult(ids.length);
  if (ids.length === 0) return result;
  const { policy, now } = ctx;

  const before = await getPosts(ids);
  const byId = new Map(before.map((post) => [post.id, post]));
  result.skippedIneligible = ids.length - before.length;

  const toFetch: LibraryPost[] = [];
  const repair: string[] = [];
  for (const post of before) {
    if (!isEligible(post)) {
      result.skippedIneligible++;
      continue;
    }
    if (!dueForRefresh(post, now, policy.metrics.refreshMinIntervalMinutes)) {
      result.skippedRecent++;
      if (assessmentStale(post)) repair.push(post.id);
      continue;
    }
    toFetch.push(post);
  }

  const observedIds: string[] = [];
  if (toFetch.length > 0) {
    ctx.signal?.throwIfAborted();
    const expected = new Map(toFetch.map((post) => [post.platformPostId, post.handle]));
    const response = await fetchPosts(
      { origin: "agent", lens: "refresher", jobId: ctx.jobId ?? null, signal: ctx.signal },
      {
        model: policy.models.search,
        today: now.toISOString().slice(0, 10),
        // No handle: the post is fetched by its id alone, so a wrong author cannot be echoed back.
        posts: toFetch.map((post) => ({ id: post.platformPostId, url: post.url, handle: null })),
        maxTurns: 3,
      },
    );
    result.costUsd = response.costUsd;

    const { kept, mismatched } = keepRequestedCandidates(response.data.candidates, expected);
    result.authorMismatch = mismatched;
    if (mismatched > 0) {
      await logEvent("warn", "agents.refresher", "A re-read returned posts under a different author; those readings were not stored", { mismatched, callId: response.callId }, "refresh_author_mismatch");
    }
    const outcome: SearchOutcome = { ...response.data, candidates: kept };
    const ingested = await ingestOutcome({
      outcome,
      callId: response.callId,
      source: "thread",
      discoveredVia: "refresh",
      policy,
      now,
      recordOutcome: recordCallOutcome,
    });
    const wanted = new Set(toFetch.map((post) => post.id));
    for (const post of ingested.posts) if (wanted.has(post.id) && !observedIds.includes(post.id)) observedIds.push(post.id);
    result.observed = observedIds.length;
    result.notReturned = toFetch.length - observedIds.length;
  }

  const reassess = [...observedIds, ...repair];
  if (reassess.length > 0) {
    result.reassessed = await reassessUnderMainTopic(reassess, policy, now);
    const after = await getPosts(observedIds);
    for (const post of after) {
      if (byId.get(post.id)?.evidence === "provider_reported" && post.evidence === "corroborated") result.upgraded++;
    }
    await touchCreatorCounters([...new Set(reassess.map((id) => byId.get(id)?.creatorId).filter((id): id is string => isUuid(id)))]);
  }
  return result;
}
