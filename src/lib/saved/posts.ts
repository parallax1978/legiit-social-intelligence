import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { assessPosts, getPosts, ingestOutcome, mapChunks, touchCreatorCounters, uniqueIds, type LibraryPost } from "@/lib/corpus";
import { env } from "@/lib/env";
import { ProviderError, describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { isProvenExample } from "@/lib/intel/qualify";
import { canonicalPostUrl, isValidPostId, normalizeHandle, parsePostUrl } from "@/lib/intel/snowflake";
import { CLASSIFICATION_LABEL } from "@/lib/intel/types";
import type { RawPostCandidate } from "@/lib/intel/validate";
import { buckets, takeLimit } from "@/lib/limits";
import { ResearchError } from "@/lib/research/errors";
import { buildEvidenceItems, toEvidenceItems, type AssessedPost, type EvidenceRow } from "@/lib/research/evidence";
import type { EvidenceItem } from "@/lib/research/types";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { fetchPosts, recordCallOutcome, type CallContext, type CallOrigin } from "@/lib/xai";
import { SAVED_LIMITS, SAVED_MESSAGES, type SaveSource, type SavedPostView } from "./types";

/**
 * Saved posts: finding the post a customer wants to save, reading a post the library has never
 * seen (one paid read, rate-limited per customer), and turning saved posts back into something
 * that can be shown.
 *
 * The customer never supplies numbers or text: a post the library does not hold is read by the
 * server itself, validated by the ingestion gate and classed by the shared qualification engine.
 */

const IN_CHUNK = 100;
/** Search turns for reading one post again by its id (the same budget the research engine uses). */
const READ_TURNS = 3;
const DAY_SECONDS = 86_400;
/** Records removed on request or set aside by integrity checks are never read again. */
const BLOCKED: ReadonlySet<string> = new Set(["removed", "quarantined"]);

/** The per-customer daily counter of posts read for saving. */
export function saveReadBucket(userId: string): string {
  return buckets.saveRead(userId);
}

/** Who caused a provider call, by where the save came from. */
export function originForSource(source: SaveSource): CallOrigin {
  return source === "app" ? "user" : source;
}

/** Is there a provider to read posts with on this deployment? */
export function providerConfigured(): boolean {
  return env.fakeProvider() || env.xaiApiKey() !== null;
}

/* ------------------------------------------------------------------------------------------------
 * Finding the post
 * ---------------------------------------------------------------------------------------------- */

export type PostLookup =
  | { found: "library"; post: LibraryPost }
  /** Removed on request or set aside by an integrity check (the post or its author): never read again. */
  | { found: "blocked" }
  | { found: "none" };

/**
 * True when `handle` names an account that was removed on request or set aside. Its posts are
 * never stored (the ingestion gate drops them), so reading one would be money spent for nothing.
 */
async function isBlockedHandle(handle: string | null): Promise<boolean> {
  const clean = normalizeHandle(handle);
  if (!clean) return false;
  const rows = unwrapRows(
    await svc().from("creators").select("status").eq("platform", "x").eq("handle_lower", clean.toLowerCase()).limit(1),
    "look up post author for saving",
  );
  return rows[0] !== undefined && BLOCKED.has(rows[0].status);
}

/**
 * What the library holds for an X post id. `linkHandle` is the account named in the link the
 * customer gave (untrusted: used only to refuse, never to attribute the post).
 */
export async function lookupPost(platformPostId: string, linkHandle: string | null = null): Promise<PostLookup> {
  if (!isValidPostId(platformPostId)) return { found: "none" };
  const rows = unwrapRows(
    await svc().from("posts").select("id, status, creators!inner(status)").eq("platform", "x").eq("platform_post_id", platformPostId).limit(1),
    "look up post for saving",
  );
  const row = rows[0];
  // Not in the library: a link to an account that was removed or set aside is refused without a read.
  if (!row) return (await isBlockedHandle(linkHandle)) ? { found: "blocked" } : { found: "none" };
  if (BLOCKED.has(row.status) || BLOCKED.has(row.creators.status)) return { found: "blocked" };
  if (row.status === "active" && row.creators.status === "active") {
    const [post] = await getPosts([row.id]);
    if (post) return { found: "library", post };
  }
  // Stored but currently unavailable (for example deleted on X when we last looked): worth a fresh read.
  return { found: "none" };
}

/** An active library post by its library id, or null. */
export async function libraryPost(postId: string): Promise<LibraryPost | null> {
  const [post] = await getPosts([postId]);
  return post ?? null;
}

/** Class an active library post that was never classed (no provider call). */
export async function ensureAssessed(post: LibraryPost, policy: Policy, now: Date): Promise<void> {
  if (post.classification !== null && post.assessment !== null) return;
  await assessPosts([post.id], { topicId: null, policy, now });
}

/* ------------------------------------------------------------------------------------------------
 * Reading a post the library has never seen
 * ---------------------------------------------------------------------------------------------- */

/**
 * The post id of a candidate, read the way the ingestion gate reads it (validateCandidates): the
 * link first, then an id given as text. An id given as a number is ignored — 19-digit ids lose
 * precision as numbers, so it could name another post.
 */
function candidateId(candidate: RawPostCandidate): string | null {
  const fromUrl = typeof candidate.url === "string" ? (parsePostUrl(candidate.url)?.id ?? null) : null;
  if (fromUrl) return fromUrl;
  const raw = typeof candidate.id === "string" ? candidate.id.trim() : null;
  return raw && isValidPostId(raw) ? raw : null;
}

/**
 * Keep only the post that was asked for. Reading a post can bring its thread along (the post it
 * replies to, replies under it); none of those were asked for and none may be stored on this read.
 * Pure.
 */
export function keepRequestedPost(candidates: readonly RawPostCandidate[], platformPostId: string): RawPostCandidate[] {
  for (const candidate of candidates) {
    if (typeof candidate === "object" && candidate !== null && candidateId(candidate) === platformPostId) return [candidate];
  }
  return [];
}

export type ReadPostOptions = {
  source: SaveSource;
  policy: Policy;
  now: Date;
  call?: Partial<CallContext>;
};

function unavailable(): ResearchError {
  return new ResearchError("unavailable", SAVED_MESSAGES.readUnavailable);
}

/**
 * Read one X post the library does not hold, store it through the ingestion gate and class it.
 * The caller has already checked the customer (confirmed email, room for another saved item).
 *
 * Order: the provider is configured → the operator has not paused customer-started reads → the
 * customer's daily read limit (40) → ONE read of the post by its id alone (so a wrong author
 * cannot be echoed back) → only the requested post is kept → ingestion (validation, citations,
 * publish time from the id) → classification.
 * Nothing is stored when the provider cannot return the post; nothing is ever made up.
 * Returns the library id of the stored post.
 */
export async function readUnknownPost(actor: Actor, platformPostId: string, opts: ReadPostOptions): Promise<string> {
  if (!providerConfigured()) throw unavailable();
  // The same switch that holds new research and creator reports holds every paid read a customer starts.
  if (opts.policy.pauses.userResearch) throw new ResearchError("paused", SAVED_MESSAGES.readsPaused);

  const limit = await takeLimit(saveReadBucket(actor.userId), { limit: SAVED_LIMITS.newPostReadsPerDay, windowSeconds: DAY_SECONDS });
  if (!limit.allowed) {
    throw new ResearchError(
      "allowance_reached",
      `You can save up to ${SAVED_LIMITS.newPostReadsPerDay} posts we haven't measured yet each day, and you've reached that for today. Posts we already measure can still be saved. Try again tomorrow.`,
    );
  }

  const ctx: CallContext = {
    ...opts.call,
    origin: opts.call?.origin ?? originForSource(opts.source),
    userId: actor.userId,
  };
  let response;
  try {
    response = await fetchPosts(ctx, {
      model: opts.policy.models.search,
      today: opts.now.toISOString().slice(0, 10),
      posts: [{ id: platformPostId, url: canonicalPostUrl(null, platformPostId), handle: null }],
      maxTurns: READ_TURNS,
    });
  } catch (err) {
    if (err instanceof ProviderError) {
      if (err.isBilling) {
        await logEvent("error", "saved.posts", "A post could not be read for a customer's save: the provider reports a billing problem", { kind: err.kind }, "provider_billing");
      }
      throw unavailable();
    }
    throw err;
  }

  if (!response.data.usable) throw unavailable();
  const kept = keepRequestedPost(response.data.candidates, platformPostId);
  if (kept.length === 0) throw unavailable();

  const ingested = await ingestOutcome({
    outcome: { ...response.data, candidates: kept },
    callId: response.callId,
    source: "thread",
    discoveredVia: "saved",
    policy: opts.policy,
    now: opts.now,
    recordOutcome: recordCallOutcome,
  });
  const stored = ingested.posts.find((p) => p.platformPostId === platformPostId);
  if (!ingested.stored || !stored) {
    // Its author (or the post) was removed on request or set aside: no later read can store it, so
    // the customer is not told to try again.
    if ((ingested.rejections.blocked_creator ?? 0) > 0 || (ingested.rejections.blocked_post ?? 0) > 0) {
      throw new ResearchError("unavailable", SAVED_MESSAGES.blockedPost);
    }
    throw unavailable();
  }

  await assessPosts([stored.id], { topicId: null, policy: opts.policy, now: opts.now });
  try {
    await touchCreatorCounters([stored.creatorId]);
  } catch (err) {
    // Counters are bookkeeping that housekeeping repairs; the customer's save must not fail on them.
    await logEvent("warn", "saved.posts", "Creator counters could not be updated after a saved post was read", { error: describeError(err) }, "counters_failed");
  }
  return stored.id;
}

/* ------------------------------------------------------------------------------------------------
 * Showing saved posts
 * ---------------------------------------------------------------------------------------------- */

function isAssessed(post: LibraryPost): post is AssessedPost {
  return post.assessment !== null && post.classification !== null;
}

/** Every class may be shown for a post the customer saved, Low reach included — always labelled as what it is. */
function savedEvidenceRow(post: AssessedPost): EvidenceRow {
  return { id: post.id, creatorKey: post.creatorId, assessment: post.assessment, relevance: null, post, judged: null };
}

async function evidenceFor(rows: readonly EvidenceRow[]): Promise<Map<string, EvidenceItem>> {
  const out = new Map<string, EvidenceItem>();
  if (rows.length === 0) return out;
  try {
    const items = await buildEvidenceItems(rows);
    rows.forEach((row, i) => out.set(row.post.id, items[i]));
    return out;
  } catch (err) {
    // One unreadable post must not hide the others: build them one by one and leave out the bad one.
    await logEvent("warn", "saved.posts", "A saved post could not be turned into evidence", { error: describeError(err) }, "saved_evidence_failed");
    rows.forEach((row, i) => {
      try {
        const [item] = toEvidenceItems([row], { firstAlias: i + 1 });
        out.set(row.post.id, item);
      } catch {
        // Shown as unavailable by the caller.
      }
    });
    return out;
  }
}

/**
 * Saved posts as they can be shown now, by library id (two batched reads for any number of posts).
 * Posts that were removed, deleted or set aside since — or whose author was — are "unavailable"
 * and carry nothing of their content.
 */
export async function resolveSavedPosts(postIds: readonly string[]): Promise<Map<string, SavedPostView>> {
  const out = new Map<string, SavedPostView>();
  const ids = uniqueIds(postIds);
  if (ids.length === 0) return out;
  const posts = await getPosts(ids);
  const rows: EvidenceRow[] = [];
  for (const post of posts) {
    if (isAssessed(post)) rows.push(savedEvidenceRow(post));
    else
      out.set(post.id, {
        state: "measuring",
        postId: post.id,
        url: post.url,
        handle: post.handle,
        displayName: post.displayName,
        text: post.text,
        postedAt: post.postedAt.toISOString(),
        message: SAVED_MESSAGES.postMeasuring,
      });
  }
  const evidence = await evidenceFor(rows);
  for (const row of rows) {
    const item = evidence.get(row.post.id);
    if (!item) continue;
    out.set(row.post.id, {
      state: "available",
      postId: row.post.id,
      url: row.post.url,
      evidence: item,
      classLabel: CLASSIFICATION_LABEL[row.assessment.classification],
      proven: isProvenExample(row.assessment),
      observedAt: item.observed_at,
    });
  }
  for (const id of ids) if (!out.has(id)) out.set(id, { state: "unavailable", postId: id, message: SAVED_MESSAGES.postUnavailable });
  return out;
}

/**
 * What a search can match on each saved post: its text and its author's handle and name. Only
 * active posts by active authors: nothing of a post that is no longer available can be found.
 */
export async function postSearchTexts(postIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const ids = uniqueIds(postIds);
  if (ids.length === 0) return out;
  const db = svc();
  const rows = await mapChunks(ids, IN_CHUNK, async (part) =>
    unwrapRows(
      await db.from("posts").select("id, text, creators!inner(handle, display_name, status)").in("id", part).eq("status", "active").eq("creators.status", "active"),
      "load saved post text",
    ),
  );
  for (const row of rows) {
    const handle = normalizeHandle(row.creators.handle);
    out.set(row.id, [row.text ?? "", handle ? `@${handle}` : "", row.creators.display_name ?? ""]);
  }
  return out;
}
