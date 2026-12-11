import "server-only";
import { logEvent } from "@/lib/events";
import { isValidPostId } from "@/lib/intel/snowflake";
import type { Classification, PostFacts } from "@/lib/intel/types";
import { cleanText } from "@/lib/intel/validate";
import type { TablesInsert } from "@/lib/supabase/database.types";
import { svc, unwrap } from "@/lib/supabase/service";
import {
  ANALYSIS_COLUMNS,
  FLAG_REJECTED,
  OBSERVATION_COLUMNS,
  POST_WITH_AUTHOR,
  isUuid,
  mapAnalysis,
  mapChunks,
  mapPostWithAuthor,
  toClassification,
  toCount,
  toDate,
  toNumber,
  toPostFacts,
  uniqueIds,
  type AnalysisRow,
  type ObservationRow,
  type PostWithAuthorRow,
} from "./mappers";
import type { LibraryPost, PostAnalysis } from "./types";

/**
 * Stored posts: reading them back, remembering what they are about, and the interpretation
 * attached to them.
 *
 * Every reader here returns only posts that are active AND whose author is active — a post that
 * was removed, became unavailable or was set aside by an integrity check is never handed out.
 */

/** Ids per `IN (...)` request. */
const IN_CHUNK = 100;
/** Rows per write request. */
const WRITE_CHUNK = 200;
/** Rows per page when a caller asks for more than one request can return. */
const PAGE = 500;
/** No single call returns more than this many posts, whatever limit it is given. */
const MAX_ROWS = 5000;
/** How many of a post's most recent accepted looks are read with it. */
export const MAX_OBSERVATIONS = 20;

const POST_WITH_OBSERVATIONS = `${POST_WITH_AUTHOR}, post_observations(${OBSERVATION_COLUMNS})` as const;
const POST_WITH_TOPIC = `${POST_WITH_AUTHOR}, post_topics!inner(topic_id, relevance)` as const;

function clampLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 0), MAX_ROWS) : 0;
}

/** Read up to `limit` rows through a ranged query, one bounded page at a time. */
async function readPaged<T>(limit: number, page: (from: number, to: number) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  while (out.length < limit) {
    const size = Math.min(PAGE, limit - out.length);
    const rows = await page(out.length, out.length + size - 1);
    out.push(...rows);
    if (rows.length < size) break;
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Reading posts
 * ---------------------------------------------------------------------------------------------- */

/** Active posts by library id, in the order asked for. Unknown and unavailable ids are simply absent. */
export async function getPosts(ids: readonly string[]): Promise<LibraryPost[]> {
  const wanted = uniqueIds(ids);
  if (wanted.length === 0) return [];
  const db = svc();
  const rows = await mapChunks(wanted, IN_CHUNK, async (part): Promise<PostWithAuthorRow[]> =>
    unwrap(await db.from("posts").select(POST_WITH_AUTHOR).in("id", part).eq("status", "active").eq("creators.status", "active"), "load posts") ?? [],
  );
  const byId = new Map<string, LibraryPost>();
  for (const row of rows) byId.set(row.id, mapPostWithAuthor(row));
  return wanted.map((id) => byId.get(id)).filter((p): p is LibraryPost => p !== undefined);
}

/** The active post with this X post id, or null. */
export async function getPostByPlatformId(id: string): Promise<LibraryPost | null> {
  const platformId = typeof id === "string" ? id.trim() : "";
  if (!isValidPostId(platformId)) return null;
  const rows: PostWithAuthorRow[] =
    unwrap(
      await svc()
        .from("posts")
        .select(POST_WITH_AUTHOR)
        .eq("platform", "x")
        .eq("platform_post_id", platformId)
        .eq("status", "active")
        .eq("creators.status", "active")
        .limit(1),
      "load post",
    ) ?? [];
  return rows.length > 0 ? mapPostWithAuthor(rows[0]) : null;
}

/**
 * Posts together with everything the qualification engine needs to judge them: the current
 * numbers, when they were observed, and up to 20 of the most recent accepted looks at each post
 * (looks marked "rejected" are never read — see judgeObservation in ingest.ts).
 */
export async function getPostFacts(ids: readonly string[]): Promise<Map<string, { post: LibraryPost; facts: PostFacts }>> {
  const out = new Map<string, { post: LibraryPost; facts: PostFacts }>();
  const wanted = uniqueIds(ids);
  if (wanted.length === 0) return out;
  const db = svc();
  type Row = PostWithAuthorRow & { post_observations: ObservationRow[] };
  const rows = await mapChunks(wanted, IN_CHUNK, async (part): Promise<Row[]> =>
    unwrap(
      await db
        .from("posts")
        .select(POST_WITH_OBSERVATIONS)
        .in("id", part)
        .eq("status", "active")
        .eq("creators.status", "active")
        .not("post_observations.flags", "cs", `{${FLAG_REJECTED}}`)
        .order("observed_at", { referencedTable: "post_observations", ascending: false })
        .limit(MAX_OBSERVATIONS, { referencedTable: "post_observations" }),
      "load post facts",
    ) ?? [],
  );
  const byId = new Map<string, Row>();
  for (const row of rows) byId.set(row.id, row);
  for (const id of wanted) {
    const row = byId.get(id);
    if (!row) continue;
    const post = mapPostWithAuthor(row);
    out.set(id, { post, facts: toPostFacts(post, toCount(row.author_followers), row.post_observations ?? []) });
  }
  return out;
}

export type RecallOptions = {
  /** Only posts published at or after this moment. */
  since: Date;
  /** Only posts judged at least this relevant to the topic (0–1). */
  minRelevance: number;
  limit: number;
  /** Restrict to these classes. "unqualified" is never returned, whatever is asked for. */
  classes?: Classification[];
};

/**
 * What the library already holds on a topic: active posts whose content was judged on-topic,
 * strongest first (performance score, then newest).
 *
 * Posts classed "unqualified" are never returned. Posts that have not been assessed yet are
 * returned (after all assessed ones) unless `classes` is given, so the caller can assess them;
 * their `classification` is null.
 */
export async function recallTopicPosts(topicId: string, opts: RecallOptions): Promise<LibraryPost[]> {
  if (!isUuid(topicId)) return [];
  const limit = clampLimit(opts.limit);
  const since = toDate(opts.since);
  if (limit === 0 || !since) return [];
  const minRelevance = Number.isFinite(opts.minRelevance) ? Math.min(Math.max(opts.minRelevance, 0), 1) : 1;
  const classes = opts.classes ? [...new Set(opts.classes.map(toClassification))].filter((c): c is Classification => c !== null && c !== "unqualified") : null;
  if (classes && classes.length === 0) return [];

  const db = svc();
  const rows = await readPaged(limit, async (from, to): Promise<PostWithAuthorRow[]> => {
    const base = db
      .from("posts")
      .select(POST_WITH_TOPIC)
      .eq("post_topics.topic_id", topicId)
      .gte("post_topics.relevance", minRelevance)
      .eq("status", "active")
      .eq("creators.status", "active")
      .gte("posted_at", since.toISOString());
    const scoped = classes ? base.in("classification", classes) : base.or("classification.is.null,classification.neq.unqualified");
    return (
      unwrap(
        await scoped
          .order("performance_score", { ascending: false, nullsFirst: false })
          .order("posted_at", { ascending: false })
          .order("id", { ascending: true })
          .range(from, to),
        "recall topic posts",
      ) ?? []
    );
  });
  return rows.map(mapPostWithAuthor);
}

/** A creator's active posts published at or after `since`, newest first. */
export async function listCreatorPosts(creatorId: string, opts: { since: Date; limit: number }): Promise<LibraryPost[]> {
  if (!isUuid(creatorId)) return [];
  const limit = clampLimit(opts.limit);
  const since = toDate(opts.since);
  if (limit === 0 || !since) return [];
  const db = svc();
  const rows = await readPaged(limit, async (from, to): Promise<PostWithAuthorRow[]> =>
    unwrap(
      await db
        .from("posts")
        .select(POST_WITH_AUTHOR)
        .eq("creator_id", creatorId)
        .eq("status", "active")
        .eq("creators.status", "active")
        .gte("posted_at", since.toISOString())
        .order("posted_at", { ascending: false })
        .order("id", { ascending: true })
        .range(from, to),
      "list creator posts",
    ) ?? [],
  );
  return rows.map(mapPostWithAuthor);
}

/**
 * Promising recent posts whose numbers are due for another look, longest-unobserved first:
 *   - every "emerging" post (a signal that only a second observation can confirm or dismiss);
 *   - breakouts, and high performers that are not simply an account's ordinary result.
 * "Recent" means published within `maxAgeDays`; a post is due once its numbers are at least
 * `minIntervalMinutes` old. Posts that never had a readable number are not candidates.
 */
export async function postsNeedingRefresh(opts: { maxAgeDays: number; minIntervalMinutes: number; limit: number }, now: Date = new Date()): Promise<LibraryPost[]> {
  const limit = clampLimit(opts.limit);
  if (limit === 0 || !Number.isFinite(opts.maxAgeDays) || opts.maxAgeDays <= 0) return [];
  const publishedAfter = new Date(now.getTime() - opts.maxAgeDays * 86_400_000).toISOString();
  const observedBefore = new Date(now.getTime() - Math.max(Number.isFinite(opts.minIntervalMinutes) ? opts.minIntervalMinutes : 0, 0) * 60_000).toISOString();
  const db = svc();
  const rows = await readPaged(limit, async (from, to): Promise<PostWithAuthorRow[]> =>
    unwrap(
      await db
        .from("posts")
        .select(POST_WITH_AUTHOR)
        .eq("status", "active")
        .eq("creators.status", "active")
        .gte("posted_at", publishedAfter)
        .lte("metrics_observed_at", observedBefore)
        .or(
          "classification.in.(emerging,verified_outlier)," +
            "and(classification.eq.high_performer,assessment->flags->>typicalForAccount.eq.false,assessment->flags->>belowAccountUsual.eq.false)",
        )
        .order("metrics_observed_at", { ascending: true })
        .order("performance_score", { ascending: false, nullsFirst: false })
        .order("id", { ascending: true })
        .range(from, to),
      "find posts needing a refresh",
    ) ?? [],
  );
  return rows.map(mapPostWithAuthor);
}

/**
 * Set a post aside after an integrity problem. It stays on record but is no longer returned by
 * any reader, and ingestion will not write to it again. Returns false when there was nothing to
 * set aside (unknown id, or a post already removed on request).
 */
export async function quarantinePost(id: string, reason: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const why = cleanText(reason, 300) || "integrity check";
  const rows =
    unwrap(
      await svc().from("posts").update({ status: "quarantined", status_reason: why }).eq("id", id).in("status", ["active", "unavailable", "quarantined"]).select("id"),
      "quarantine post",
    ) ?? [];
  if (rows.length === 0) return false;
  await logEvent("warn", "corpus.posts", "A post was quarantined", { postId: id, reason: why }, "post_quarantined");
  return true;
}

/* ------------------------------------------------------------------------------------------------
 * Topic relevance
 * ---------------------------------------------------------------------------------------------- */

export type TopicRelevanceItem = { postId: string; topicId: string; relevance: number; reason: string | null };

/** How decided a relevance judgement is: 0 for a coin-flip (0.5), 0.5 for a clear yes or a clear no. */
export function relevanceConfidence(relevance: number): number {
  return Math.abs(relevance - 0.5);
}

/**
 * Remember how relevant posts are to topics (judged on the post's content by the caller).
 *
 * One judgement is kept per post and topic. A new judgement replaces the stored one when it is
 * at least as decided (see relevanceConfidence) — so of two equally clear judgements the latest
 * wins, while an unsure re-reading never overwrites a clear earlier one. Items with an
 * unreadable id or relevance are skipped. Returns how many judgements were written.
 */
export async function setTopicRelevance(items: readonly TopicRelevanceItem[], opts: { now?: Date } = {}): Promise<number> {
  const best = new Map<string, { post_id: string; topic_id: string; relevance: number; reason: string | null }>();
  for (const item of items) {
    if (!isUuid(item.postId) || !isUuid(item.topicId)) continue;
    if (typeof item.relevance !== "number" || !Number.isFinite(item.relevance)) continue;
    const relevance = Math.min(Math.max(item.relevance, 0), 1);
    const row = { post_id: item.postId.toLowerCase(), topic_id: item.topicId.toLowerCase(), relevance, reason: cleanText(item.reason, 500) || null };
    const key = `${row.post_id}:${row.topic_id}`;
    const seen = best.get(key);
    if (!seen || relevanceConfidence(relevance) >= relevanceConfidence(seen.relevance)) best.set(key, row);
  }
  if (best.size === 0) return 0;

  const db = svc();
  const topicIds = [...new Set([...best.values()].map((r) => r.topic_id))];
  const postIds = [...new Set([...best.values()].map((r) => r.post_id))];
  const existing = await mapChunks(postIds, IN_CHUNK, async (part) =>
    unwrap(await db.from("post_topics").select("post_id, topic_id, relevance, reason").in("post_id", part).in("topic_id", topicIds), "load topic relevance") ?? [],
  );
  const stored = new Map<string, number>();
  const storedReason = new Map<string, string>();
  for (const row of existing) {
    const relevance = toNumber(row.relevance);
    if (relevance !== null) stored.set(`${row.post_id}:${row.topic_id}`, relevance);
    if (typeof row.reason === "string" && row.reason !== "") storedReason.set(`${row.post_id}:${row.topic_id}`, row.reason);
  }

  const assessedAt = (opts.now ?? new Date()).toISOString();
  const rows = [...best.entries()]
    .filter(([key, row]) => {
      const before = stored.get(key);
      return before === undefined || relevanceConfidence(row.relevance) >= relevanceConfidence(before);
    })
    // A judgement that gives no reason keeps the reason an earlier judgement recorded.
    .map(([key, row]) => ({ ...row, reason: row.reason ?? storedReason.get(key) ?? null, assessed_at: assessedAt }));
  await mapChunks(rows, WRITE_CHUNK, async (part) => {
    unwrap(await db.from("post_topics").upsert(part, { onConflict: "post_id,topic_id" }), "store topic relevance");
    return [];
  });
  return rows.length;
}

/* ------------------------------------------------------------------------------------------------
 * Interpretation of posts (always labelled as interpretation in the product)
 * ---------------------------------------------------------------------------------------------- */

/** Stored interpretations by post id. Posts without one are absent from the map. */
export async function getAnalyses(postIds: readonly string[]): Promise<Map<string, PostAnalysis>> {
  const out = new Map<string, PostAnalysis>();
  const wanted = uniqueIds(postIds);
  if (wanted.length === 0) return out;
  const db = svc();
  const rows = await mapChunks(wanted, IN_CHUNK, async (part): Promise<AnalysisRow[]> =>
    unwrap(await db.from("post_analysis").select(ANALYSIS_COLUMNS).in("post_id", part), "load post analyses") ?? [],
  );
  for (const row of rows) out.set(row.post_id, mapAnalysis(row));
  return out;
}

const AUDIENCE_SIGNALS: ReadonlySet<string> = new Set(["complaint", "question", "desire", "objection", "none"]);

/**
 * Store model-written interpretations of posts, replacing any earlier one for the same post.
 * The text is model output and therefore untrusted: it is cleaned and length-limited, values
 * outside the known vocabulary or range become null, and nothing in it is ever acted on.
 * Returns how many interpretations were written.
 */
export async function saveAnalyses(items: readonly PostAnalysis[], model: string, opts: { now?: Date } = {}): Promise<number> {
  const analyzedAt = (opts.now ?? new Date()).toISOString();
  const usedModel = cleanText(model, 100) || null;
  const text = (value: unknown, max: number): string | null => cleanText(value, max) || null;
  const rows = new Map<string, TablesInsert<"post_analysis">>();
  for (const item of items) {
    if (!isUuid(item.postId)) continue;
    const signal = typeof item.audienceSignal === "string" ? item.audienceSignal.trim().toLowerCase() : "";
    const controversy = typeof item.controversy === "number" && Number.isFinite(item.controversy) && item.controversy >= 0 && item.controversy <= 1 ? item.controversy : null;
    const postId = item.postId.toLowerCase();
    rows.set(postId, {
      post_id: postId,
      hook: text(item.hook, 400),
      hook_type: text(item.hookType, 80),
      format: text(item.format, 80),
      angle: text(item.angle, 400),
      emotion: text(item.emotion, 80),
      narrative: text(item.narrative, 800),
      content_type: text(item.contentType, 80),
      audience_signal: AUDIENCE_SIGNALS.has(signal) ? signal : null,
      controversy,
      is_promotional: typeof item.isPromotional === "boolean" ? item.isPromotional : null,
      summary: text(item.summary, 800),
      model: usedModel,
      analyzed_at: analyzedAt,
    });
  }
  const list = [...rows.values()];
  await mapChunks(list, WRITE_CHUNK, async (part) => {
    unwrap(await svc().from("post_analysis").upsert(part, { onConflict: "post_id" }), "store post analyses");
    return [];
  });
  return list.length;
}
