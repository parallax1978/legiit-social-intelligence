/**
 * Data-integrity gate for everything a provider returns.
 *
 * Nothing reaches the database without passing through here. The rules:
 *   - A post must have a real, plausible X post id. Its publish time is DECODED from the id
 *     (see snowflake.ts), never taken from the model's own claim.
 *   - A post must appear in the provider's citation list when the policy requires it.
 *   - Numbers that are missing, negative, non-finite or impossible become "unknown" (null) — never zero.
 *   - Text is data. It is cleaned of control characters and length-limited; it is never interpreted here.
 */
import type { MediaType, Metrics, PostType } from "./types";
import { canonicalPostUrl, isPlausiblePostId, isValidHandle, isValidPostId, normalizeHandle, parsePostUrl, postIdToDate } from "./snowflake";

export type RawPostCandidate = {
  url?: unknown;
  id?: unknown;
  handle?: unknown;
  displayName?: unknown;
  text?: unknown;
  /** The provider's claim. Used only to flag disagreement with the id-derived time. */
  postedAt?: unknown;
  views?: unknown;
  likes?: unknown;
  replies?: unknown;
  reposts?: unknown;
  quotes?: unknown;
  bookmarks?: unknown;
  authorFollowers?: unknown;
  postType?: unknown;
  mediaType?: unknown;
  language?: unknown;
};

export type ValidatedPost = {
  platformPostId: string;
  handle: string;
  displayName: string | null;
  url: string;
  text: string;
  /** Decoded from the post id. */
  postedAt: Date;
  metrics: Metrics;
  authorFollowers: number | null;
  postType: PostType;
  mediaType: MediaType;
  language: string | null;
  /** Present in the provider's own citation list. */
  cited: boolean;
  /** Integrity notes kept with the observation, e.g. "date_mismatch". */
  flags: string[];
};

export type RejectionReason =
  | "not_an_object"
  | "missing_id"
  | "invalid_id"
  | "id_url_mismatch"
  | "implausible_id"
  | "missing_handle"
  | "handle_mismatch"
  | "empty_text"
  | "not_cited"
  | "too_old";

export type Rejection = { reason: RejectionReason; id: string | null; handle: string | null };

export type ValidationOptions = {
  /** URLs (or bare ids) the provider itself listed as sources for this response. */
  citations: readonly string[];
  requireCitations: boolean;
  now: Date;
  /** Reject posts published before this moment (e.g. outside the requested window). Optional. */
  notBefore?: Date | null;
};

export type ValidationResult = {
  accepted: ValidatedPost[];
  rejected: Rejection[];
  /** Candidates that repeated a post already in this batch. */
  duplicates: number;
};

const MAX_TEXT = 25_000;
const MAX_COUNT = 5_000_000_000;
const DATE_TOLERANCE_MS = 36 * 3_600_000;

/** Post ids found in a provider citation list (URLs or bare ids). */
export function citedPostIds(citations: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const c of citations) {
    if (typeof c !== "string") continue;
    const s = c.trim();
    const parsed = parsePostUrl(s);
    if (parsed) ids.add(parsed.id);
    else if (isValidPostId(s)) ids.add(s);
  }
  return ids;
}

/** Remove control characters (keeps newlines and tabs), collapse runaway whitespace, trim and cap length. */
export function cleanText(input: unknown, max = MAX_TEXT): string {
  if (typeof input !== "string") return "";
  const stripped = input
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤﻿]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
  return stripped.length > max ? stripped.slice(0, max) : stripped;
}

/** A count is usable when it is a finite, non-negative number within sane bounds. Anything else is unknown. */
export function cleanCount(input: unknown): number | null {
  let n: number;
  if (typeof input === "number") n = input;
  else if (typeof input === "string" && /^\s*\d[\d,_]*(\.\d+)?\s*$/.test(input)) n = Number(input.replace(/[,_\s]/g, ""));
  else return null;
  if (!Number.isFinite(n) || n < 0 || n > MAX_COUNT) return null;
  return Math.round(n);
}

const POST_TYPES: Record<string, PostType> = {
  original: "original",
  post: "original",
  tweet: "original",
  thread: "original",
  reply: "reply",
  quote: "quote",
  quote_post: "quote",
  quoted: "quote",
  repost: "repost",
  retweet: "repost",
};

const MEDIA_TYPES: Record<string, MediaType> = {
  none: "none",
  text: "none",
  image: "image",
  images: "image",
  photo: "image",
  gif: "image",
  video: "video",
  link: "link",
  article: "link",
  poll: "poll",
};

export function normalizePostType(input: unknown): PostType {
  return typeof input === "string" ? (POST_TYPES[input.trim().toLowerCase()] ?? "unknown") : "unknown";
}

export function normalizeMediaType(input: unknown): MediaType {
  return typeof input === "string" ? (MEDIA_TYPES[input.trim().toLowerCase()] ?? "unknown") : "unknown";
}

function knownCount(m: Metrics): number {
  return Object.values(m).filter((v) => v !== null).length;
}

/**
 * Clean a set of reported metrics. Impossible combinations make the doubtful number unknown
 * and leave a flag behind; nothing is ever guessed.
 */
export function sanitizeMetrics(raw: Pick<RawPostCandidate, "views" | "likes" | "replies" | "reposts" | "quotes" | "bookmarks">): {
  metrics: Metrics;
  flags: string[];
} {
  const flags: string[] = [];
  const metrics: Metrics = {
    views: cleanCount(raw.views),
    likes: cleanCount(raw.likes),
    replies: cleanCount(raw.replies),
    reposts: cleanCount(raw.reposts),
    quotes: cleanCount(raw.quotes),
    bookmarks: cleanCount(raw.bookmarks),
  };

  for (const key of Object.keys(metrics) as Array<keyof Metrics>) {
    const given = raw[key];
    if (given !== null && given !== undefined && metrics[key] === null) flags.push(`bad_${key}`);
  }

  const interactions = [metrics.likes, metrics.replies, metrics.reposts, metrics.quotes, metrics.bookmarks]
    .filter((v): v is number => v !== null)
    .reduce((a, b) => a + b, 0);

  if (metrics.views === 0) {
    // A post that was retrieved has been seen. Zero views means "not reported", not "nobody saw it".
    metrics.views = null;
    flags.push("views_zero_treated_unknown");
  } else if (metrics.views !== null && metrics.likes !== null && metrics.likes > metrics.views) {
    metrics.views = null;
    flags.push("likes_exceed_views");
  } else if (metrics.views !== null && interactions > metrics.views * 2) {
    metrics.views = null;
    flags.push("interactions_exceed_views");
  }
  return { metrics, flags };
}

function parseClaimedDate(input: unknown): Date | null {
  if (typeof input !== "string" || input.trim() === "") return null;
  const t = Date.parse(input.trim());
  return Number.isFinite(t) ? new Date(t) : null;
}

/** Validate one batch of provider-returned candidates. */
export function validateCandidates(candidates: readonly unknown[], opts: ValidationOptions): ValidationResult {
  const cited = citedPostIds(opts.citations);
  const accepted = new Map<string, ValidatedPost>();
  const rejected: Rejection[] = [];
  let duplicates = 0;

  for (const item of candidates) {
    if (typeof item !== "object" || item === null) {
      rejected.push({ reason: "not_an_object", id: null, handle: null });
      continue;
    }
    const c = item as RawPostCandidate;
    const flags: string[] = [];

    const fromUrl = typeof c.url === "string" ? parsePostUrl(c.url) : null;
    const rawId = typeof c.id === "string" ? c.id.trim() : typeof c.id === "number" ? null : null;
    if (typeof c.id === "number") flags.push("numeric_id_ignored"); // large ids lose precision as numbers

    const id = fromUrl?.id ?? (rawId && isValidPostId(rawId) ? rawId : null);
    const claimedHandle = normalizeHandle(c.handle);
    const handle = claimedHandle ?? (fromUrl?.handle && isValidHandle(fromUrl.handle) ? fromUrl.handle : null);

    if (!id) {
      rejected.push({ reason: fromUrl === null && !rawId ? "missing_id" : "invalid_id", id: rawId ?? null, handle });
      continue;
    }
    if (fromUrl && rawId && isValidPostId(rawId) && rawId !== fromUrl.id) {
      rejected.push({ reason: "id_url_mismatch", id, handle });
      continue;
    }
    if (!isPlausiblePostId(id, opts.now)) {
      rejected.push({ reason: "implausible_id", id, handle });
      continue;
    }
    if (!handle) {
      rejected.push({ reason: "missing_handle", id, handle: null });
      continue;
    }
    if (claimedHandle && fromUrl?.handle && claimedHandle.toLowerCase() !== fromUrl.handle.toLowerCase()) {
      rejected.push({ reason: "handle_mismatch", id, handle });
      continue;
    }

    const isCited = cited.has(id);
    if (!isCited && opts.requireCitations) {
      rejected.push({ reason: "not_cited", id, handle });
      continue;
    }
    if (!isCited) flags.push("not_cited");

    const text = cleanText(c.text);
    if (text.length === 0) {
      rejected.push({ reason: "empty_text", id, handle });
      continue;
    }

    const postedAt = postIdToDate(id) as Date;
    if (opts.notBefore && postedAt.getTime() < opts.notBefore.getTime()) {
      rejected.push({ reason: "too_old", id, handle });
      continue;
    }
    const claimed = parseClaimedDate(c.postedAt);
    if (claimed && Math.abs(claimed.getTime() - postedAt.getTime()) > DATE_TOLERANCE_MS) flags.push("date_mismatch");

    const { metrics, flags: metricFlags } = sanitizeMetrics(c);
    flags.push(...metricFlags);

    let authorFollowers = cleanCount(c.authorFollowers);
    if (authorFollowers === 0) {
      authorFollowers = null;
      flags.push("followers_zero_treated_unknown");
    }

    const displayName = cleanText(c.displayName, 100) || null;
    const language = typeof c.language === "string" && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(c.language.trim()) ? c.language.trim().toLowerCase() : null;

    const post: ValidatedPost = {
      platformPostId: id,
      handle,
      displayName,
      url: canonicalPostUrl(handle, id),
      text,
      postedAt,
      metrics,
      authorFollowers,
      postType: normalizePostType(c.postType),
      mediaType: normalizeMediaType(c.mediaType),
      language,
      cited: isCited,
      flags,
    };

    const existing = accepted.get(id);
    if (existing) {
      duplicates++;
      if (knownCount(post.metrics) > knownCount(existing.metrics)) accepted.set(id, post);
    } else {
      accepted.set(id, post);
    }
  }

  return { accepted: [...accepted.values()], rejected, duplicates };
}

/**
 * How trustworthy one provider response looks as a whole. A response where most
 * candidates fail integrity checks should be discarded rather than partially trusted.
 */
export function responseTrust(result: ValidationResult): { total: number; acceptedShare: number; suspicious: boolean } {
  const total = result.accepted.length + result.rejected.length;
  if (total === 0) return { total: 0, acceptedShare: 0, suspicious: false };
  const hardFailures = result.rejected.filter((r) => r.reason === "implausible_id" || r.reason === "id_url_mismatch" || r.reason === "handle_mismatch" || r.reason === "invalid_id").length;
  const mismatched = result.accepted.filter((p) => p.flags.includes("date_mismatch")).length;
  const acceptedShare = result.accepted.length / total;
  const suspicious = total >= 4 && (hardFailures / total > 0.4 || (result.accepted.length > 0 && mismatched / result.accepted.length > 0.6));
  return { total, acceptedShare, suspicious };
}
