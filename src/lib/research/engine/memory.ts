/**
 * The research engine's working memory, built from what is stored — never kept anywhere else, so
 * every builder here gives the same answer however often a step runs.
 *
 *   - per-round yield (proven examples and on-topic posts added by each round) for the sufficiency check;
 *   - what each search angle achieved, for the strategist that plans the next round;
 *   - which posts to read again for missing numbers, which creators to compare with their usual
 *     results, whose follower counts to look up, and which featured posts to confirm on a second read.
 *
 * Pure: no I/O.
 */
import type { Classification, Metrics } from "@/lib/intel/types";
import type { Angle } from "@/lib/research/types";
import type { AngleMemory, SearchLeads } from "@/lib/xai/types";

/* ------------------------------------------------------------------------------------------------
 * Why a post was set aside (run_posts.reject_reason), and markers kept on evidence rows
 * ---------------------------------------------------------------------------------------------- */

export const REASON = {
  /** The post has no text to judge. */
  noText: "no_text",
  /** Judged off-topic; stored as "off_topic" or "off_topic:<kind>". */
  offTopic: "off_topic",
  /** The judge never returned a verdict for it, twice. */
  notJudged: "not_judged",
  /** Classed "unqualified" (negligible reach). */
  lowReach: "low_reach",
  /** The post is no longer available in the library (removed or set aside). */
  unavailable: "unavailable",
  /** Kept as an example because the customer asked about this very post. */
  askedAbout: "asked_about",
  /** Marker on a kept post: a second read by its id agreed (same author, same text or numbers). */
  confirmed: "confirmed",
  /** Marker on a kept post: the second read did not return it. */
  notReturned: "confirm_not_returned",
  /** Set aside: the second read disagreed about who wrote it or what it says. */
  mismatch: "confirm_mismatch",
} as const;

/** Reasons that mean "not usable for this question at all" (never re-judged, never re-assessed). */
const FINAL_REJECTIONS: ReadonlySet<string> = new Set([REASON.noText, REASON.notJudged, REASON.unavailable, REASON.mismatch]);

export function offTopicReason(kind: string | null | undefined): string {
  const label = typeof kind === "string" ? kind.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 60) : "";
  return label ? `${REASON.offTopic}:${label}` : REASON.offTopic;
}

export function isOffTopicReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && (reason === REASON.offTopic || reason.startsWith(`${REASON.offTopic}:`));
}

/** The judge's off-topic label kept in a reject reason, or "unrelated" when none was given. */
export function offTopicKind(reason: string | null | undefined): string | null {
  if (!isOffTopicReason(reason)) return null;
  const kind = (reason as string).slice(REASON.offTopic.length + 1);
  return kind || "unrelated";
}

export function isFinalRejection(reason: string | null | undefined): boolean {
  return typeof reason === "string" && FINAL_REJECTIONS.has(reason);
}

/** A confirmation marker that must survive re-assessment of a kept post. */
export function isConfirmMarker(reason: string | null | undefined): boolean {
  return reason === REASON.confirmed || reason === REASON.notReturned;
}

/* ------------------------------------------------------------------------------------------------
 * Per-round yield
 * ---------------------------------------------------------------------------------------------- */

/**
 * Proven examples and on-topic posts by the round that added them, oldest first, one entry per round
 * from 1 to `rounds`. Posts recalled from the library (round 0) count toward round 1.
 */
export function perRoundYield(items: readonly { round: number; proven: boolean }[], rounds: number): { provenByRound: number[]; relevantByRound: number[] } {
  const count = Math.max(Math.floor(rounds), 0);
  const provenByRound = new Array<number>(count).fill(0);
  const relevantByRound = new Array<number>(count).fill(0);
  for (const item of items) {
    const index = Math.max(Math.floor(item.round), 1) - 1;
    if (index >= count) continue;
    relevantByRound[index] += 1;
    if (item.proven) provenByRound[index] += 1;
  }
  return { provenByRound, relevantByRound };
}

/* ------------------------------------------------------------------------------------------------
 * Angle memory for the strategist
 * ---------------------------------------------------------------------------------------------- */

/** Share of an angle's posts one account must supply to count as dominating it. */
export const DOMINANT_SHARE = 0.4;
/** Below this many posts an angle is too small to say anyone dominated it. */
export const DOMINANT_MIN_POSTS = 5;

/** Accounts that supplied at least 40% of the posts (only when there are at least 5), most first. */
export function dominantHandles(handles: readonly string[]): string[] {
  if (handles.length < DOMINANT_MIN_POSTS) return [];
  const counts = new Map<string, number>();
  for (const handle of handles) {
    const key = handle.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, n]) => n / handles.length >= DOMINANT_SHARE)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([handle]) => handle);
}

export type MemorySearch = {
  id: string;
  round: number;
  angle: Pick<Angle, "key" | "purpose" | "intent" | "queries">;
  status: "queued" | "running" | "done" | "failed" | "reused" | "skipped";
  leads: SearchLeads | null;
  notes: string | null;
};

export type MemoryPost = {
  searchId: string | null;
  handle: string;
  relevance: number | null;
  role: "example" | "discussion" | "rejected" | null;
  rejectReason: string | null;
  classification: Classification | null;
  /** May be presented as proof of what works (isProvenExample). */
  proven: boolean;
};

const EMPTY_LEADS: SearchLeads = { next_queries: [], related_topics: [], creators: [] };

function isOnTopic(post: MemoryPost, minRelevance: number): boolean {
  if (post.relevance === null || post.relevance < minRelevance) return false;
  return !isOffTopicReason(post.rejectReason) && !isFinalRejection(post.rejectReason);
}

/** What each settled angle of the run achieved, oldest first. Angles still queued or running are left out. */
export function buildAngleMemory(searches: readonly MemorySearch[], posts: readonly MemoryPost[], opts: { minRelevance: number }): AngleMemory[] {
  const bySearch = new Map<string, MemoryPost[]>();
  for (const post of posts) {
    if (!post.searchId) continue;
    const list = bySearch.get(post.searchId) ?? [];
    list.push(post);
    bySearch.set(post.searchId, list);
  }
  const out: AngleMemory[] = [];
  for (const search of [...searches].sort((a, b) => a.round - b.round)) {
    if (search.status === "queued" || search.status === "running") continue;
    const found = bySearch.get(search.id) ?? [];
    const kept = found.filter((p) => p.role !== "rejected");
    const kinds = new Map<string, number>();
    for (const post of found) {
      const kind = offTopicKind(post.rejectReason);
      if (kind) kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    out.push({
      key: search.angle.key,
      round: search.round,
      purpose: search.angle.purpose,
      intent: search.angle.intent,
      queries: [...search.angle.queries],
      status: search.status === "done" ? "done" : search.status === "reused" ? "reused" : "failed",
      found: found.length,
      onTopic: found.filter((p) => isOnTopic(p, opts.minRelevance)).length,
      proven: kept.filter((p) => p.proven).length,
      emerging: kept.filter((p) => p.classification === "emerging").length,
      offTopicReasons: [...kinds.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([kind]) => kind),
      dominantHandles: dominantHandles(found.map((p) => p.handle)),
      leads: search.leads ?? EMPTY_LEADS,
      notes: (search.notes ?? "").slice(0, 600),
    });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Reading posts again for numbers the search did not show
 * ---------------------------------------------------------------------------------------------- */

export type MeasureCandidate = {
  postId: string;
  /** Likes + replies + reposts + quotes that are known; null when none is. */
  interactions: number | null;
  relevance: number;
  postedAt: Date;
};

/** Known interactions first (more first), then higher relevance, then newer. */
export function orderMeasureCandidates<T extends MeasureCandidate>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const ak = a.interactions !== null;
    const bk = b.interactions !== null;
    if (ak !== bk) return ak ? -1 : 1;
    if (ak && bk && a.interactions !== b.interactions) return (b.interactions as number) - (a.interactions as number);
    if (a.relevance !== b.relevance) return b.relevance - a.relevance;
    if (a.postedAt.getTime() !== b.postedAt.getTime()) return b.postedAt.getTime() - a.postedAt.getTime();
    return a.postId.localeCompare(b.postId);
  });
}

/** The sum of the interaction counts that are known, or null when none is. */
export function knownInteractions(metrics: Metrics): number | null {
  const parts = [metrics.likes, metrics.replies, metrics.reposts, metrics.quotes].filter((n): n is number => typeof n === "number");
  return parts.length > 0 ? parts.reduce((sum, n) => sum + n, 0) : null;
}

/* ------------------------------------------------------------------------------------------------
 * Creators to compare with their usual results
 * ---------------------------------------------------------------------------------------------- */

export type VerifyCandidate = { creatorId: string; score: number; needsBaseline: boolean };

/**
 * Distinct creators of promising posts that lack a reliable history, best post first, leaving out
 * creators already checked by this run, at most `limit`.
 */
export function chooseVerifyCreators(items: readonly VerifyCandidate[], opts: { exclude: ReadonlySet<string>; limit: number }): string[] {
  const limit = Math.max(Math.floor(opts.limit), 0);
  const out: string[] = [];
  const sorted = items.filter((i) => i.needsBaseline).sort((a, b) => b.score - a.score || a.creatorId.localeCompare(b.creatorId));
  for (const item of sorted) {
    if (out.length >= limit) break;
    if (opts.exclude.has(item.creatorId) || out.includes(item.creatorId)) continue;
    out.push(item.creatorId);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Follower counts of featured creators
 * ---------------------------------------------------------------------------------------------- */

export type FollowerCandidate = { creatorId: string; weight: number; followersKnown: boolean };

/** Creators of featured posts whose follower count is unknown, strongest post first, at most `limit`. */
export function chooseFollowerLookups(items: readonly FollowerCandidate[], opts: { exclude: ReadonlySet<string>; limit: number }): string[] {
  const limit = Math.max(Math.floor(opts.limit), 0);
  const out: string[] = [];
  const sorted = [...items].sort((a, b) => b.weight - a.weight || a.creatorId.localeCompare(b.creatorId));
  for (const item of sorted) {
    if (out.length >= limit) break;
    if (item.followersKnown || opts.exclude.has(item.creatorId) || out.includes(item.creatorId)) continue;
    out.push(item.creatorId);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Confirming re-read of featured posts
 * ---------------------------------------------------------------------------------------------- */

export type ConfirmCandidate = {
  postId: string;
  creatorKey: string;
  /** evidenceWeight of the post. */
  weight: number;
  smallAccount: boolean;
};

/**
 * The proven examples a report can feature, in the order to confirm them: the strongest `limit`
 * (at most `maxPerCreator` per creator, the way the report picks them), then small-account examples
 * the report may swap in to keep big accounts from dominating (up to a third of `limit`).
 * `first` (the post the customer asked about) always leads when it is a candidate.
 */
export function chooseConfirmations(items: readonly ConfirmCandidate[], opts: { limit: number; maxPerCreator: number; first?: string | null }): string[] {
  const limit = Math.max(Math.floor(opts.limit), 0);
  if (limit === 0) return [];
  const sorted = [...items].sort((a, b) => b.weight - a.weight || a.postId.localeCompare(b.postId));
  const out: string[] = [];
  const perCreator = new Map<string, number>();
  const take = (item: ConfirmCandidate) => {
    out.push(item.postId);
    perCreator.set(item.creatorKey, (perCreator.get(item.creatorKey) ?? 0) + 1);
  };
  const lead = opts.first ? sorted.find((i) => i.postId === opts.first) : undefined;
  if (lead) take(lead);
  for (const item of sorted) {
    if (out.length >= limit) break;
    if (out.includes(item.postId) || (perCreator.get(item.creatorKey) ?? 0) >= opts.maxPerCreator) continue;
    take(item);
  }
  const reserve = Math.max(Math.floor(limit / 3), 1);
  let added = 0;
  for (const item of sorted) {
    if (added >= reserve) break;
    if (!item.smallAccount || out.includes(item.postId) || (perCreator.get(item.creatorKey) ?? 0) >= opts.maxPerCreator) continue;
    take(item);
    added += 1;
  }
  return out;
}

function normalisedText(text: string): string {
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .slice(0, 60);
}

/** Two readings of a post's text agree: one begins like the other (links and punctuation ignored). */
export function sameText(a: string, b: string): boolean {
  const x = normalisedText(a);
  const y = normalisedText(b);
  return x.length > 0 && y.length > 0 && (x.startsWith(y.slice(0, 40)) || y.startsWith(x.slice(0, 40)));
}

/**
 * Two readings of a post's numbers agree: likes within max(5, 10%) and views within max(200, 15%)
 * (views are not compared when either reading lacks them). Unknown likes cannot agree.
 */
export function sameNumbers(a: Pick<Metrics, "likes" | "views">, b: Pick<Metrics, "likes" | "views">): boolean {
  if (a.likes === null || b.likes === null) return false;
  const likesClose = Math.abs(a.likes - b.likes) <= Math.max(5, 0.1 * Math.max(a.likes, b.likes));
  const viewsClose = a.views === null || b.views === null || Math.abs(a.views - b.views) <= Math.max(200, 0.15 * Math.max(a.views, b.views));
  return likesClose && viewsClose;
}

export type Reading = { handle: string; text: string; metrics: Pick<Metrics, "likes" | "views"> };
export type ConfirmVerdict = "confirmed" | "author_mismatch" | "content_mismatch" | "not_returned";

/**
 * Compare the stored post with a second read by its id. The author must match, and the text OR the
 * numbers must agree: a post carrying an X article comes back with the article's text, so text
 * alone cannot decide.
 */
export function confirmVerdict(stored: Reading, again: Reading | null): ConfirmVerdict {
  if (!again) return "not_returned";
  if (again.handle.toLowerCase() !== stored.handle.toLowerCase()) return "author_mismatch";
  if (!sameText(again.text, stored.text) && !sameNumbers(again.metrics, stored.metrics)) return "content_mismatch";
  return "confirmed";
}
