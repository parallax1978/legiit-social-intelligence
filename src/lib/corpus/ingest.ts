import "server-only";
import { FatalError, describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { canonicalPostUrl, normalizeHandle } from "@/lib/intel/snowflake";
import { cleanCount, cleanText, responseTrust, validateCandidates, type Rejection, type ValidatedPost } from "@/lib/intel/validate";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrap } from "@/lib/supabase/service";
import type { CallOutcome, ProfileCandidate, SearchOutcome } from "@/lib/xai/types";
import { FLAG_REJECTED, FLAG_VIEWS_REGRESSED, isUuid, mapChunks, toCount, toDate } from "./mappers";
import type { IngestResult } from "./types";

/**
 * The ingestion gate: the only way provider output enters the shared library.
 *
 * Everything in a provider response is untrusted data. It is validated by the integrity core
 * (`src/lib/intel/validate.ts`) and stored as facts with the time they were observed; nothing
 * in it is ever interpreted, and nothing that was not observed is filled in.
 */

export type IngestSource = "search" | "timeline" | "thread" | "profile";

export type IngestInput = {
  outcome: SearchOutcome;
  /**
   * provider_calls.id of the request that produced the outcome; null when there is no ledger row.
   * Anything that is not a well-formed id is treated as null, so a missing ledger row can never
   * stop an ingestion half-way.
   */
  callId: string | null;
  source: IngestSource;
  /** How the library came to know new creators and posts, e.g. "research", "sweep", "baseline". */
  discoveredVia: string;
  policy: Policy;
  now: Date;
  /** Posts published before this moment are outside the requested window and are not stored. */
  notBefore?: Date | null;
  /** Timelines and profiles: keep only posts by this account, and accept a profile only for it. */
  onlyHandle?: string | null;
  /**
   * The subject this retrieval was made for. Recorded with operator events only: whether a post
   * is about a topic is judged later on its content (setTopicRelevance), never assumed here.
   */
  topicId?: string | null;
  /** Writes the outcome counts back to the provider ledger row. Injected by the caller. */
  recordOutcome?: (callId: string, o: CallOutcome) => Promise<void>;
};

/** Lists longer than this are read in parts, so no request grows with the size of a response. */
const IN_CHUNK = 100;
const WRITE_CHUNK = 200;
/** Largest value the integer columns can hold. No real count comes close; a bigger one is a misreading. */
const INT_MAX = 2_147_483_647;
const CLOCK_SKEW_MS = 5 * 60_000;
/** Records removed on request or set aside by integrity checks are never written to again. */
const BLOCKED_STATUSES: ReadonlySet<string> = new Set(["removed", "quarantined"]);

/** A later look may read this much lower than an earlier one before the two are said to disagree. */
export const VIEW_TOLERANCE = 0.1;
/** A follower count equal to the latest snapshot is not recorded again within this many hours. */
export const SNAPSHOT_MIN_INTERVAL_HOURS = 6;

/* ------------------------------------------------------------------------------------------------
 * Pure rules (unit-tested)
 * ---------------------------------------------------------------------------------------------- */

/** True when `value` is clearly lower than `reference`: by more than the tolerance and by more than 2. */
export function clearlyBelow(value: number, reference: number): boolean {
  return reference - value > Math.max(reference * VIEW_TOLERANCE, 2);
}

/** What the library held for a post before a new look at it. */
export type PriorReading = {
  views: number | null;
  likes: number | null;
  /** When the stored numbers were observed; null when the post has no accepted reading yet. */
  observedAt: Date | null;
  evidence: "provider_reported" | "corroborated";
  /** Views of the most recent look that was rejected as a regression after `observedAt`, if any. */
  rejectedViews?: number | null;
};

export type NewReading = { views: number | null; likes: number | null; observedAt: Date; cited: boolean };

export type ObservationVerdict = {
  /** Integrity flags stored with the observation, in addition to the validator's own. */
  flags: string[];
  /** What the post's evidence level becomes; null leaves it as it is. */
  evidence: "provider_reported" | "corroborated" | null;
};

/**
 * How a new look at a post relates to what the library already holds for it.
 *
 * View counts on X only go up, so two looks at the same post should agree: the later one shows
 * at least as many views as the earlier one. The numbers are transcribed by a model, though,
 * and a single reading can be wrong. The cases:
 *
 *   consistent       The later look is not clearly lower than the earlier one (see clearlyBelow).
 *                    Two independent retrievals agree, so the post's evidence becomes
 *                    "corroborated" — provided the new look is in the provider's own citations.
 *
 *   views_regressed  The new look shows clearly fewer views than the earlier one. One of the two
 *                    readings is wrong and we cannot tell which.
 *                      - Stored numbers never confirmed: the new look becomes the current reading
 *                        (the later, lower number cannot overstate), the post is not promoted,
 *                        and no velocity is measured from the pair.
 *                      - Stored numbers already confirmed by two looks: the new look is ALSO
 *                        marked "rejected". It stays on record but does not replace the confirmed
 *                        numbers.
 *                      - The look before this one was rejected for the same reason and this one
 *                        agrees with it: two later looks now contradict the confirmed numbers, so
 *                        the new look is accepted as current and the post returns to
 *                        "provider_reported".
 *
 *   out_of_order     An older look that arrives after a newer one was stored. Kept (and counted
 *                    as confirmation) when it agrees with the newer one; marked "rejected" when
 *                    it clearly disagrees, because it would otherwise sit inside the series that
 *                    velocity is measured from.
 *
 * "rejected" therefore means exactly one thing: a look that contradicts numbers we have better
 * reason to trust. The database ignores rejected rows when it recomputes a post's current numbers
 * (intel.refresh_post_metrics), and getPostFacts leaves them out of the observation series, so
 * they are never used for velocity. Likes can legitimately fall a little, so a drop in likes
 * alone is only flagged ("likes_regressed") and withholds confirmation.
 */
export function judgeObservation(prior: PriorReading | null, next: NewReading): ObservationVerdict {
  if (!prior || !prior.observedAt) return { flags: [], evidence: null };

  const confirmed: ObservationVerdict["evidence"] = next.cited && prior.evidence !== "corroborated" ? "corroborated" : null;
  const bothViews = prior.views !== null && next.views !== null;
  const bothLikes = prior.likes !== null && next.likes !== null;

  if (next.observedAt.getTime() <= prior.observedAt.getTime()) {
    // The stored reading is the newer one; the incoming look describes an earlier moment.
    if (bothViews) {
      return clearlyBelow(prior.views as number, next.views as number)
        ? { flags: ["out_of_order", FLAG_REJECTED], evidence: null }
        : { flags: ["out_of_order"], evidence: confirmed };
    }
    const agrees = bothLikes && !clearlyBelow(prior.likes as number, next.likes as number);
    return { flags: ["out_of_order"], evidence: agrees ? confirmed : null };
  }

  if (bothViews) {
    if (clearlyBelow(next.views as number, prior.views as number)) {
      if (prior.evidence !== "corroborated") return { flags: [FLAG_VIEWS_REGRESSED], evidence: null };
      const earlierRejected = prior.rejectedViews ?? null;
      if (earlierRejected !== null && !clearlyBelow(next.views as number, earlierRejected)) {
        return { flags: [FLAG_VIEWS_REGRESSED], evidence: "provider_reported" };
      }
      return { flags: [FLAG_VIEWS_REGRESSED, FLAG_REJECTED], evidence: null };
    }
    if (bothLikes && clearlyBelow(next.likes as number, prior.likes as number)) return { flags: ["likes_regressed"], evidence: null };
    return { flags: [], evidence: confirmed };
  }

  if (bothLikes) {
    return clearlyBelow(next.likes as number, prior.likes as number) ? { flags: ["likes_regressed"], evidence: null } : { flags: [], evidence: confirmed };
  }
  // Nothing comparable was observed both times: the new look neither confirms nor contradicts.
  return { flags: [], evidence: null };
}

export type CleanProfile = {
  handle: string;
  displayName: string | null;
  bio: string | null;
  followers: number | null;
  following: number | null;
  verifiedType: string | null;
  platformUserId: string | null;
};

function intCount(value: unknown): number | null {
  const n = cleanCount(value);
  return n !== null && n <= INT_MAX ? n : null;
}

/**
 * Check a transcribed profile before any of it is stored.
 * It must name a valid handle — the requested one, when the caller asked for a specific account.
 * Counts must be sane; a follower or following count of zero is how "not shown" usually comes
 * back, so zero is treated as unknown rather than stored as a fact.
 */
export function validateProfile(raw: ProfileCandidate | null | undefined, onlyHandle: string | null): CleanProfile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const handle = normalizeHandle(raw.handle);
  if (!handle) return null;
  if (onlyHandle && handle.toLowerCase() !== onlyHandle.toLowerCase()) return null;

  const followers = intCount(raw.followers);
  const following = intCount(raw.following);
  const verified = cleanText(raw.verifiedType, 40).toLowerCase();
  const userId = typeof raw.userId === "string" ? raw.userId.trim() : "";

  return {
    handle,
    displayName: cleanText(raw.displayName, 100) || null,
    bio: cleanText(raw.bio, 1000) || null,
    followers: followers === 0 ? null : followers,
    following: following === 0 ? null : following,
    verifiedType: /^[a-z][a-z0-9_ -]{0,39}$/.test(verified) ? verified : null,
    platformUserId: /^[0-9]{1,25}$/.test(userId) ? userId : null,
  };
}

export type SnapshotRow = { observedAt: Date; followers: number | null; providerCallId: string | null };

/**
 * Should this follower count be added to the creator's history?
 * `recent` holds the creator's snapshots from six hours before the observation onwards.
 * A snapshot is written when the latest one is older than that, or shows a different count —
 * and never twice for the same provider response.
 */
export function needsSnapshot(recent: readonly SnapshotRow[], next: { observedAt: Date; followers: number; callId: string | null }): boolean {
  const at = next.observedAt.getTime();
  for (const row of recent) {
    if (next.callId && row.providerCallId === next.callId) return false;
    if (row.observedAt.getTime() === at && row.followers === next.followers) return false;
  }
  let latest: SnapshotRow | null = null;
  for (const row of recent) {
    if (!latest || row.observedAt.getTime() > latest.observedAt.getTime()) latest = row;
  }
  return !latest || latest.followers !== next.followers;
}

/* ------------------------------------------------------------------------------------------------
 * Ingestion
 * ---------------------------------------------------------------------------------------------- */

type Counts = { candidates: number; rejected: number; duplicates: number; rejections: Record<string, number> };

function bump(map: Record<string, number>, key: string, by = 1): void {
  if (by > 0) map[key] = (map[key] ?? 0) + by;
}

function countReasons(rejected: readonly Rejection[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rejected) bump(out, r.reason);
  return out;
}

function nothingStored(reason: string, counts: Counts): IngestResult {
  return {
    stored: false,
    discardReason: reason,
    postIds: [],
    newPostIds: [],
    creatorIds: [],
    newCreatorIds: [],
    candidates: counts.candidates,
    accepted: 0,
    rejected: counts.rejected,
    duplicates: counts.duplicates,
    rejections: counts.rejections,
    posts: [],
  };
}

async function report(input: IngestInput, callId: string | null, result: IngestResult): Promise<void> {
  if (!input.recordOutcome || !callId) return;
  const newPosts = result.newPostIds.length;
  try {
    await input.recordOutcome(callId, {
      candidates: result.candidates,
      newPosts,
      duplicatePosts: result.accepted - newPosts + result.duplicates,
      newCreators: result.newCreatorIds.length,
      rejectedItems: result.rejected,
    });
  } catch (err) {
    // Accounting must not undo an ingestion that already succeeded.
    await logEvent("warn", "corpus.ingest", "Could not write outcome counts to the provider ledger", { callId, error: describeError(err) }, "ledger_outcome_failed");
  }
}

type ExistingCreator = { id: string; handle: string; handle_lower: string | null; status: string; followers_observed_at: string | null; profile_observed_at: string | null };
type ExistingPost = {
  id: string;
  platform_post_id: string;
  creator_id: string;
  status: string;
  views: number | null;
  likes: number | null;
  metrics_observed_at: string | null;
  observation_count: number;
  evidence: string;
};

/**
 * Validate one provider response and store what survives.
 *
 * Order: unusable responses are dropped → candidates are validated (ids, publish time from the
 * id, citations, metric sanity) → a response that looks mostly invented is dropped as a whole →
 * creators, posts and one timestamped observation per post are written with set-based calls →
 * outcome counts go back to the provider ledger.
 *
 * Safe to run twice for the same response: creators and posts are upserts, and a post never gets
 * a second observation for the same provider call. A post counts as new for this response when
 * nothing had observed it before, so a repeated run reports the same new posts (creators are
 * reported as new only by the run that inserted them).
 */
export async function ingestOutcome(input: IngestInput): Promise<IngestResult> {
  const { outcome, policy, now } = input;
  const callId = isUuid(input.callId) ? input.callId.toLowerCase() : null;
  const rawCandidates = Array.isArray(outcome.candidates) ? outcome.candidates : [];

  // 1. A response that ended early, searched nothing or fetched nothing is not evidence of anything.
  if (!outcome.usable) {
    const rejections: Record<string, number> = {};
    bump(rejections, "unusable_response", rawCandidates.length);
    const result = nothingStored(outcome.unusableReason ?? "unusable", { candidates: rawCandidates.length, rejected: rawCandidates.length, duplicates: 0, rejections });
    await report(input, callId, result);
    return result;
  }

  let only: string | null = null;
  if (input.onlyHandle !== undefined && input.onlyHandle !== null) {
    only = normalizeHandle(input.onlyHandle);
    if (!only) throw new FatalError("Cannot ingest for an invalid account handle", { code: "invalid_handle" });
  }

  // Every number in the response was observed when the response completed. A post cannot have been
  // retrieved before it was published, so plausibility is judged against that moment as well.
  const completedAt = outcome.observedAt instanceof Date && Number.isFinite(outcome.observedAt.getTime()) ? outcome.observedAt : null;
  const observedAt = completedAt && completedAt.getTime() <= now.getTime() + CLOCK_SKEW_MS ? completedAt : now;
  const observedIso = observedAt.toISOString();

  // 2. Integrity checks on every candidate.
  const validation = validateCandidates(rawCandidates, {
    citations: Array.isArray(outcome.citations) ? outcome.citations : [],
    requireCitations: policy.sources.requireCitations,
    now: observedAt,
    notBefore: input.notBefore ?? null,
  });
  const rejections = countReasons(validation.rejected);

  // 3. A response whose candidates mostly fail hard checks is not partially trusted.
  const trust = responseTrust(validation);
  if (trust.suspicious) {
    bump(rejections, "discarded_with_response", validation.accepted.length);
    const result = nothingStored("mostly_invalid", {
      candidates: rawCandidates.length,
      rejected: validation.rejected.length + validation.accepted.length,
      duplicates: validation.duplicates,
      rejections,
    });
    await logEvent(
      "warn",
      "corpus.ingest",
      "Discarded a provider response that failed integrity checks",
      {
        callId,
        source: input.source,
        topicId: input.topicId ?? null,
        candidates: rawCandidates.length,
        passed: validation.accepted.length,
        failed: validation.rejected.length,
        acceptedShare: Math.round(trust.acceptedShare * 100) / 100,
        reasons: countReasons(validation.rejected),
      },
      "response_discarded",
    );
    await report(input, callId, result);
    return result;
  }

  // A timeline is about one account: posts by others (quoted or replied-to posts) are out of scope.
  let accepted: ValidatedPost[] = validation.accepted;
  if (only) {
    const key = only.toLowerCase();
    const mine = accepted.filter((p) => p.handle.toLowerCase() === key);
    bump(rejections, "other_handle", accepted.length - mine.length);
    accepted = mine;
  }

  let profile = validateProfile(outcome.profile, only);

  const db = svc();

  // What the library already holds for these accounts and posts.
  const handleKeys = [...new Set([...accepted.map((p) => p.handle.toLowerCase()), ...(profile ? [profile.handle.toLowerCase()] : [])])];
  const [creatorRows, postRows, removedRows] = await Promise.all([
    mapChunks(handleKeys, IN_CHUNK, async (part): Promise<ExistingCreator[]> =>
      unwrap(
        await db.from("creators").select("id, handle, handle_lower, status, followers_observed_at, profile_observed_at").eq("platform", "x").in("handle_lower", part),
        "load creators",
      ) ?? [],
    ),
    mapChunks(
      accepted.map((p) => p.platformPostId),
      IN_CHUNK,
      async (part): Promise<ExistingPost[]> =>
        unwrap(
          await db
            .from("posts")
            .select("id, platform_post_id, creator_id, status, views, likes, metrics_observed_at, observation_count, evidence")
            .eq("platform", "x")
            .in("platform_post_id", part),
          "load posts",
        ) ?? [],
    ),
    // Posts taken down on request before they were ever stored: the request holds the canonical address.
    mapChunks(
      accepted.map((p) => canonicalPostUrl(null, p.platformPostId)),
      IN_CHUNK,
      async (part): Promise<Array<{ reference: string }>> =>
        unwrap(await db.from("removal_requests").select("reference").eq("kind", "post").eq("status", "done").in("reference", part), "load removed posts") ?? [],
    ),
  ]);
  const removedOnRequest = new Set(removedRows.map((r) => r.reference));
  const knownCreators = new Map<string, ExistingCreator>();
  for (const row of creatorRows) knownCreators.set(row.handle_lower ?? row.handle.toLowerCase(), row);
  const knownPosts = new Map<string, ExistingPost>();
  for (const row of postRows) knownPosts.set(row.platform_post_id, row);

  // Removed and quarantined records stay untouched: no new text, no new numbers, no way back in.
  const beforeBlocks = accepted.length;
  accepted = accepted.filter((p) => !BLOCKED_STATUSES.has(knownCreators.get(p.handle.toLowerCase())?.status ?? ""));
  bump(rejections, "blocked_creator", beforeBlocks - accepted.length);
  const beforePostBlocks = accepted.length;
  accepted = accepted.filter((p) => !BLOCKED_STATUSES.has(knownPosts.get(p.platformPostId)?.status ?? "") && !removedOnRequest.has(canonicalPostUrl(null, p.platformPostId)));
  bump(rejections, "blocked_post", beforePostBlocks - accepted.length);
  if (profile && BLOCKED_STATUSES.has(knownCreators.get(profile.handle.toLowerCase())?.status ?? "")) profile = null;

  // 4a. Creators — one row per account, with the follower count seen in this response when there was one.
  type CreatorItem = {
    handle: string;
    display_name: string | null;
    followers: number | null;
    observed_at: string;
    discovered_via: string;
    bio?: string | null;
    following?: number | null;
    verified_type?: string | null;
    platform_user_id?: string | null;
    profile_observed?: boolean;
  };
  const discoveredVia = cleanText(input.discoveredVia, 40) || "research";
  const creatorItems = new Map<string, CreatorItem>();
  /** Follower counts observed in this response, by lower-cased handle (for the follower history). */
  const followersSeen = new Map<string, { followers: number; following: number | null }>();

  for (const post of accepted) {
    const key = post.handle.toLowerCase();
    const followers = post.authorFollowers !== null && post.authorFollowers <= INT_MAX ? post.authorFollowers : null;
    const item = creatorItems.get(key);
    if (!item) {
      creatorItems.set(key, { handle: post.handle, display_name: post.displayName, followers, observed_at: observedIso, discovered_via: discoveredVia });
    } else {
      if (item.display_name === null) item.display_name = post.displayName;
      if (followers !== null && (item.followers === null || followers > item.followers)) item.followers = followers;
    }
  }
  if (profile) {
    const key = profile.handle.toLowerCase();
    const item = creatorItems.get(key) ?? { handle: profile.handle, display_name: null, followers: null, observed_at: observedIso, discovered_via: discoveredVia };
    const known = knownCreators.get(key);
    const knownProfileAt = toDate(known?.profile_observed_at ?? null);
    // The profile itself is the better source for the follower count than a post card.
    if (profile.followers !== null) item.followers = profile.followers;
    if (!knownProfileAt || knownProfileAt.getTime() <= observedAt.getTime()) {
      item.display_name = profile.displayName ?? item.display_name;
      item.bio = profile.bio;
      item.following = profile.following;
      item.verified_type = profile.verifiedType;
      item.platform_user_id = profile.platformUserId;
      item.profile_observed = true;
    }
    creatorItems.set(key, item);
  }
  for (const [key, item] of creatorItems) {
    if (item.followers === null) continue;
    followersSeen.set(key, { followers: item.followers, following: item.following ?? null });
    // An older response must not overwrite a follower count that was observed more recently.
    const knownAt = toDate(knownCreators.get(key)?.followers_observed_at ?? null);
    if (knownAt && knownAt.getTime() > observedAt.getTime()) item.followers = null;
  }

  const creatorIdByHandle = new Map<string, string>();
  const newCreatorIds: string[] = [];
  if (creatorItems.size > 0) {
    const upserted = await mapChunks([...creatorItems.values()], WRITE_CHUNK, async (part) => unwrap(await db.rpc("upsert_creators", { p_items: part }), "store creators") ?? []);
    for (const row of upserted) {
      creatorIdByHandle.set(row.handle_lower, row.id);
      if (row.is_new) newCreatorIds.push(row.id);
    }
  }

  // 4b. Posts. The publish time comes from the post id; an existing post keeps its author and its numbers.
  const storable = accepted.filter((p) => creatorIdByHandle.has(p.handle.toLowerCase()));
  bump(rejections, "creator_not_stored", accepted.length - storable.length);

  const postIdByPlatformId = new Map<string, string>();
  const insertedNow = new Set<string>();
  if (storable.length > 0) {
    const items = storable.map((p) => ({
      platform_post_id: p.platformPostId,
      creator_id: creatorIdByHandle.get(p.handle.toLowerCase()) as string,
      url: p.url,
      text: p.text,
      lang: p.language,
      posted_at: p.postedAt.toISOString(),
      post_type: p.postType,
      media_type: p.mediaType,
      discovered_via: discoveredVia,
    }));
    const upserted = await mapChunks(items, WRITE_CHUNK, async (part) => unwrap(await db.rpc("upsert_posts", { p_items: part }), "store posts") ?? []);
    for (const row of upserted) {
      postIdByPlatformId.set(row.platform_post_id, row.id);
      if (row.is_new) insertedNow.add(row.id);
    }
  }
  const stored = storable.filter((p) => postIdByPlatformId.has(p.platformPostId));
  bump(rejections, "post_not_stored", storable.length - stored.length);

  // 4c. Observations. Posts that existed before may already carry this response's observation.
  const existingIds = stored
    .map((p) => knownPosts.get(p.platformPostId)?.id)
    .filter((id): id is string => typeof id === "string");
  const alreadyObserved = new Set<string>();
  if (existingIds.length > 0) {
    const rows = await mapChunks(existingIds, IN_CHUNK, async (part) => {
      const query = db.from("post_observations").select("post_id").in("post_id", part);
      const scoped = callId ? query.eq("provider_call_id", callId) : query.is("provider_call_id", null).eq("observed_at", observedIso).eq("source", input.source);
      return unwrap(await scoped, "load observations of this response") ?? [];
    });
    for (const row of rows) alreadyObserved.add(row.post_id);
  }

  // Looks that fall clearly below numbers two earlier looks agreed on need a second opinion:
  // was the look before this one rejected for the same reason?
  const contested = stored.filter((p) => {
    const known = knownPosts.get(p.platformPostId);
    if (!known || alreadyObserved.has(known.id) || known.evidence !== "corroborated") return false;
    const priorViews = toCount(known.views);
    return priorViews !== null && p.metrics.views !== null && clearlyBelow(p.metrics.views, priorViews);
  });
  const rejectedViews = new Map<string, { views: number; at: number }>();
  if (contested.length > 0) {
    const ids = contested.map((p) => (knownPosts.get(p.platformPostId) as ExistingPost).id);
    const rows = await mapChunks(ids, IN_CHUNK, async (part) =>
      unwrap(
        await db
          .from("post_observations")
          .select("post_id, views, observed_at")
          .in("post_id", part)
          .contains("flags", [FLAG_REJECTED, FLAG_VIEWS_REGRESSED])
          .not("views", "is", null)
          .order("observed_at", { ascending: false })
          .limit(1000),
        "load rejected observations",
      ) ?? [],
    );
    for (const row of rows) {
      const at = toDate(row.observed_at)?.getTime();
      const views = toCount(row.views);
      if (at === undefined || views === null) continue;
      const seen = rejectedViews.get(row.post_id);
      if (!seen || at > seen.at) rejectedViews.set(row.post_id, { views, at });
    }
  }

  const observationItems: Array<Record<string, string | number | boolean | string[] | null>> = [];
  const promote: string[] = [];
  const demote: string[] = [];
  const reactivate: string[] = [];
  const firstSeenNow = new Set<string>();
  const authorOf = new Map<string, string>();

  for (const post of stored) {
    const id = postIdByPlatformId.get(post.platformPostId) as string;
    const known = knownPosts.get(post.platformPostId) ?? null;
    const claimedCreator = creatorIdByHandle.get(post.handle.toLowerCase()) as string;
    authorOf.set(id, known ? known.creator_id : claimedCreator);

    // New for this response = nothing had observed the post before this provider call did.
    const replay = alreadyObserved.has(id);
    if (insertedNow.has(id) || (known && known.observation_count === 0) || (replay && known && known.observation_count === 1)) firstSeenNow.add(id);
    if (replay) continue;

    const flags = [...post.flags];
    // A reading that names a different author than the stored post is not about that post: keep it on
    // record for review, but never let it change the post's numbers, corroborate it or revive it.
    const mismatched = known !== null && known.creator_id !== claimedCreator;
    if (mismatched) flags.push("author_mismatch", FLAG_REJECTED);

    let verdict: ObservationVerdict = { flags: [], evidence: null };
    if (known && !mismatched) {
      const priorAt = toDate(known.metrics_observed_at);
      const rejected = rejectedViews.get(known.id);
      verdict = judgeObservation(
        {
          views: toCount(known.views),
          likes: toCount(known.likes),
          observedAt: priorAt,
          evidence: known.evidence === "corroborated" ? "corroborated" : "provider_reported",
          rejectedViews: rejected && priorAt && rejected.at > priorAt.getTime() ? rejected.views : null,
        },
        { views: post.metrics.views, likes: post.metrics.likes, observedAt, cited: post.cited },
      );
      if (verdict.evidence === "corroborated") promote.push(id);
      else if (verdict.evidence === "provider_reported" && known.evidence === "corroborated") demote.push(id);
      if (known.status === "unavailable") reactivate.push(id);
    }
    for (const flag of verdict.flags) if (!flags.includes(flag)) flags.push(flag);

    const fit = (value: number | null, name: string): number | null => {
      if (value !== null && value > INT_MAX) {
        flags.push(`bad_${name}`);
        return null;
      }
      return value;
    };
    observationItems.push({
      post_id: id,
      observed_at: observedIso,
      views: post.metrics.views,
      likes: fit(post.metrics.likes, "likes"),
      replies: fit(post.metrics.replies, "replies"),
      reposts: fit(post.metrics.reposts, "reposts"),
      quotes: fit(post.metrics.quotes, "quotes"),
      bookmarks: fit(post.metrics.bookmarks, "bookmarks"),
      author_followers: fit(post.authorFollowers, "author_followers"),
      source: input.source,
      provider_call_id: callId,
      cited: post.cited,
      flags,
    });
  }

  // record_observations also refreshes the current numbers of every post it touches.
  await mapChunks(observationItems, WRITE_CHUNK, async (part) => {
    unwrap(await db.rpc("record_observations", { p_items: part }), "record observations");
    return [];
  });
  // Posts whose observation was already on record from an earlier run of this response: make sure
  // their current numbers reflect it (cheap, and it repairs a run that stopped half-way).
  const replayed = stored.map((p) => postIdByPlatformId.get(p.platformPostId) as string).filter((id) => alreadyObserved.has(id));
  await mapChunks(replayed, WRITE_CHUNK, async (part) => {
    unwrap(await db.rpc("refresh_post_metrics", { p_post_ids: part }), "refresh post metrics");
    return [];
  });

  // Evidence level and availability follow from what was just recorded.
  await mapChunks(promote, IN_CHUNK, async (part) => {
    unwrap(await db.from("posts").update({ evidence: "corroborated" }).in("id", part), "mark posts corroborated");
    return [];
  });
  await mapChunks(demote, IN_CHUNK, async (part) => {
    unwrap(await db.from("posts").update({ evidence: "provider_reported" }).in("id", part), "mark posts unconfirmed");
    return [];
  });
  await mapChunks(reactivate, IN_CHUNK, async (part) => {
    unwrap(await db.from("posts").update({ status: "active", status_reason: null }).in("id", part).eq("status", "unavailable"), "restore posts");
    return [];
  });
  const returningCreators = [...creatorIdByHandle.entries()].filter(([key]) => knownCreators.get(key)?.status === "unavailable").map(([, id]) => id);
  await mapChunks(returningCreators, IN_CHUNK, async (part) => {
    unwrap(await db.from("creators").update({ status: "active", status_reason: null }).in("id", part).eq("status", "unavailable"), "restore creators");
    return [];
  });

  // 4d. Follower history: one snapshot per creator when the count is new information.
  const snapshotCandidates = [...followersSeen.entries()]
    .map(([key, seen]) => ({ creatorId: creatorIdByHandle.get(key), ...seen }))
    .filter((s): s is { creatorId: string; followers: number; following: number | null } => typeof s.creatorId === "string");
  if (snapshotCandidates.length > 0) {
    const since = new Date(observedAt.getTime() - SNAPSHOT_MIN_INTERVAL_HOURS * 3_600_000).toISOString();
    const recent = await mapChunks(
      snapshotCandidates.map((s) => s.creatorId),
      IN_CHUNK,
      async (part) =>
        unwrap(
          await db
            .from("creator_snapshots")
            .select("creator_id, observed_at, followers, provider_call_id")
            .in("creator_id", part)
            .gte("observed_at", since)
            .order("observed_at", { ascending: false })
            .limit(1000),
          "load follower snapshots",
        ) ?? [],
    );
    const recentByCreator = new Map<string, SnapshotRow[]>();
    for (const row of recent) {
      const at = toDate(row.observed_at);
      if (!at) continue;
      const list = recentByCreator.get(row.creator_id) ?? [];
      list.push({ observedAt: at, followers: toCount(row.followers), providerCallId: row.provider_call_id });
      recentByCreator.set(row.creator_id, list);
    }
    const snapshots = snapshotCandidates
      .filter((s) => needsSnapshot(recentByCreator.get(s.creatorId) ?? [], { observedAt, followers: s.followers, callId }))
      .map((s) => ({ creator_id: s.creatorId, observed_at: observedIso, followers: s.followers, following: s.following, source: input.source, provider_call_id: callId }));
    await mapChunks(snapshots, WRITE_CHUNK, async (part) => {
      unwrap(await db.from("creator_snapshots").insert(part), "record follower snapshots");
      return [];
    });
  }

  // A post that was already stored under another account keeps that account; report it truthfully.
  const handleOfCreator = new Map<string, string>();
  for (const [key, id] of creatorIdByHandle) handleOfCreator.set(id, creatorItems.get(key)?.handle ?? key);
  const otherAuthors = [...new Set([...authorOf.values()].filter((id) => !handleOfCreator.has(id)))];
  if (otherAuthors.length > 0) {
    const rows = await mapChunks(otherAuthors, IN_CHUNK, async (part) => unwrap(await db.from("creators").select("id, handle").in("id", part), "load post authors") ?? []);
    for (const row of rows) handleOfCreator.set(row.id, row.handle);
  }

  const posts = stored.map((p) => {
    const id = postIdByPlatformId.get(p.platformPostId) as string;
    const creatorId = authorOf.get(id) as string;
    return { id, platformPostId: p.platformPostId, creatorId, handle: handleOfCreator.get(creatorId) ?? p.handle, isNew: firstSeenNow.has(id) };
  });
  const creatorIds = [...new Set([...posts.map((p) => p.creatorId), ...(profile ? [creatorIdByHandle.get(profile.handle.toLowerCase())] : [])])].filter(
    (id): id is string => typeof id === "string",
  );

  const rejected = Object.values(rejections).reduce((a, b) => a + b, 0);
  const result: IngestResult = {
    stored: true,
    discardReason: null,
    postIds: posts.map((p) => p.id),
    newPostIds: posts.filter((p) => p.isNew).map((p) => p.id),
    creatorIds,
    newCreatorIds: newCreatorIds.filter((id) => creatorIds.includes(id)),
    candidates: rawCandidates.length,
    accepted: posts.length,
    rejected,
    duplicates: validation.duplicates,
    rejections,
    posts,
  };

  // 5. Outcome counts back to the provider ledger.
  await report(input, callId, result);
  return result;
}
