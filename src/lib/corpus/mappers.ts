/**
 * Database rows → the shapes the shared library hands to the rest of the application.
 *
 * Pure: no I/O and no clock. The rules encoded here:
 *   - a number that was not observed stays null — it is never turned into zero;
 *   - Postgres bigint / numeric values may arrive as numbers or as strings and are normalised;
 *   - JSON columns (assessment, guidance, cohort, baseline sample) are checked before use,
 *     because a stored document may predate the current code. A document that does not fit
 *     is treated as absent, never patched up with guesses.
 */
import { z } from "zod";
import type {
  Assessment,
  Baseline,
  BaselineReliability,
  BaselineSamplePost,
  Classification,
  Cohort,
  MediaType,
  Metrics,
  Observation,
  PostFacts,
  PostType,
} from "@/lib/intel/types";
import type { Json, Tables } from "@/lib/supabase/database.types";
import type { LibraryCreator, LibraryPost, LibraryTopic, PostAnalysis, StoredBaseline, TopicGuidanceStored } from "./types";

/* ------------------------------------------------------------------------------------------------
 * Column lists. Every reader selects exactly what its mapper needs, nothing more.
 * ---------------------------------------------------------------------------------------------- */

export const CREATOR_COLUMNS =
  "id, handle, display_name, bio, followers, following, verified_type, followers_observed_at, post_count, qualified_post_count, outlier_post_count, latest_baseline_id, baseline_checked_at, is_public, first_seen_at, last_seen_at" as const;

export const POST_COLUMNS =
  "id, platform_post_id, url, creator_id, text, lang, posted_at, post_type, media_type, views, likes, replies, reposts, quotes, bookmarks, author_followers, metrics_observed_at, observation_count, evidence, classification, assessment, assessed_at, performance_score, first_seen_at" as const;

/** The author fields a post is always read with. `status` lets readers hide posts of unavailable accounts. */
export const POST_AUTHOR_COLUMNS = "id, handle, display_name, followers, status" as const;

/** A post together with its author (inner join: a post is never returned without one). */
export const POST_WITH_AUTHOR = `${POST_COLUMNS}, creators!inner(${POST_AUTHOR_COLUMNS})` as const;

export const OBSERVATION_COLUMNS = "observed_at, views, likes, replies, reposts, quotes, bookmarks, author_followers, flags" as const;

export const TOPIC_COLUMNS =
  "id, slug, name, description, status, origin, aliases, guidance, demand_score, follower_count, research_count, post_count, qualified_post_count, is_public, created_at, merged_into" as const;

export const BASELINE_COLUMNS =
  "id, creator_id, computed_at, window_days, reliability, sample_size, median_views, p25_views, p75_views, mad_log_views, median_likes, median_engagement, median_engagement_rate, posts_per_week, sample" as const;

export const ANALYSIS_COLUMNS =
  "post_id, hook, hook_type, format, angle, emotion, narrative, content_type, audience_signal, controversy, is_promotional, summary" as const;

export type CreatorRow = Pick<
  Tables<"creators">,
  | "id"
  | "handle"
  | "display_name"
  | "bio"
  | "followers"
  | "following"
  | "verified_type"
  | "followers_observed_at"
  | "post_count"
  | "qualified_post_count"
  | "outlier_post_count"
  | "latest_baseline_id"
  | "baseline_checked_at"
  | "is_public"
  | "first_seen_at"
  | "last_seen_at"
>;

export type PostRow = Pick<
  Tables<"posts">,
  | "id"
  | "platform_post_id"
  | "url"
  | "creator_id"
  | "text"
  | "lang"
  | "posted_at"
  | "post_type"
  | "media_type"
  | "views"
  | "likes"
  | "replies"
  | "reposts"
  | "quotes"
  | "bookmarks"
  | "author_followers"
  | "metrics_observed_at"
  | "observation_count"
  | "evidence"
  | "classification"
  | "assessment"
  | "assessed_at"
  | "performance_score"
  | "first_seen_at"
>;

export type PostAuthorRow = Pick<Tables<"creators">, "id" | "handle" | "display_name" | "followers">;

export type PostWithAuthorRow = PostRow & { creators: PostAuthorRow };

export type ObservationRow = Pick<
  Tables<"post_observations">,
  "observed_at" | "views" | "likes" | "replies" | "reposts" | "quotes" | "bookmarks" | "author_followers" | "flags"
>;

export type TopicRow = Pick<
  Tables<"topics">,
  | "id"
  | "slug"
  | "name"
  | "description"
  | "status"
  | "origin"
  | "aliases"
  | "guidance"
  | "demand_score"
  | "follower_count"
  | "research_count"
  | "post_count"
  | "qualified_post_count"
  | "is_public"
  | "created_at"
>;

export type BaselineRow = Pick<
  Tables<"creator_baselines">,
  | "id"
  | "creator_id"
  | "computed_at"
  | "window_days"
  | "reliability"
  | "sample_size"
  | "median_views"
  | "p25_views"
  | "p75_views"
  | "mad_log_views"
  | "median_likes"
  | "median_engagement"
  | "median_engagement_rate"
  | "posts_per_week"
  | "sample"
>;

export type AnalysisRow = Pick<
  Tables<"post_analysis">,
  | "post_id"
  | "hook"
  | "hook_type"
  | "format"
  | "angle"
  | "emotion"
  | "narrative"
  | "content_type"
  | "audience_signal"
  | "controversy"
  | "is_promotional"
  | "summary"
>;

/* ------------------------------------------------------------------------------------------------
 * Small shared helpers
 * ---------------------------------------------------------------------------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a well-formed uuid. An id that is not one is treated exactly like an id that does not exist. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** Distinct, well-formed ids in their original order. */
export function uniqueIds(ids: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!isUuid(id)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/** Split a list into parts of at most `size` (keeps request sizes and upsert batches bounded). */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const step = Math.max(1, Math.floor(size));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += step) out.push(items.slice(i, i + step));
  return out;
}

/**
 * Run `fn` over a list in bounded parts and join the results. Used for `IN (...)` reads so that
 * no request grows with the size of the list, and for bulk writes of at most `size` rows.
 */
export async function mapChunks<T, R>(items: readonly T[], size: number, fn: (part: T[]) => Promise<R[]>): Promise<R[]> {
  const parts = chunk(items, size);
  const out: R[] = [];
  const PARALLEL = 6;
  for (let i = 0; i < parts.length; i += PARALLEL) {
    const results = await Promise.all(parts.slice(i, i + PARALLEL).map(fn));
    for (const r of results) out.push(...r);
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Any finite number, whether it arrived as a number or as a numeric string. */
export function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** A stored count. Missing, negative or unreadable values are unknown (null) — never zero. */
export function toCount(value: unknown): number | null {
  const n = toNumber(value);
  return n !== null && n >= 0 ? n : null;
}

export function toDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== "string" || value === "") return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t) : null;
}

/** For NOT NULL timestamp columns: a row without one is corrupt and must not be papered over. */
function requireDate(value: unknown, what: string): Date {
  const d = toDate(value);
  if (!d) throw new Error(`Unreadable ${what}`);
  return d;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

const POST_TYPES: ReadonlySet<string> = new Set(["original", "reply", "quote", "repost", "unknown"]);
const MEDIA_TYPES: ReadonlySet<string> = new Set(["none", "image", "video", "link", "poll", "unknown"]);
const CLASSIFICATIONS: readonly Classification[] = ["verified_outlier", "high_performer", "emerging", "discussion", "unqualified"];
const TOPIC_STATUSES: ReadonlySet<string> = new Set(["active", "candidate", "paused", "merged"]);
const TOPIC_ORIGINS: ReadonlySet<string> = new Set(["user_demand", "onboarding", "discovered", "admin"]);

export function toPostType(value: unknown): PostType {
  return typeof value === "string" && POST_TYPES.has(value) ? (value as PostType) : "unknown";
}

export function toMediaType(value: unknown): MediaType {
  return typeof value === "string" && MEDIA_TYPES.has(value) ? (value as MediaType) : "unknown";
}

export function toClassification(value: unknown): Classification | null {
  return typeof value === "string" && (CLASSIFICATIONS as readonly string[]).includes(value) ? (value as Classification) : null;
}

/**
 * "Qualified" is the complement of the "Low reach" class: a post the qualification engine
 * found worth keeping as evidence of something (a breakout, a high performer, an early
 * signal, or genuine on-topic discussion). Counters named qualified_post_count use this.
 */
export const QUALIFIED_CLASSES: readonly Classification[] = ["verified_outlier", "high_performer", "emerging", "discussion"];

export function isQualifiedClass(value: unknown): boolean {
  const c = toClassification(value);
  return c !== null && c !== "unqualified";
}

/* ------------------------------------------------------------------------------------------------
 * Assessment (stored as JSON on the post)
 * ---------------------------------------------------------------------------------------------- */

const maybeNumber = z.number().nullable();

const AssessmentSchema = z.object({
  version: z.number(),
  classification: z.enum(["verified_outlier", "high_performer", "emerging", "discussion", "unqualified"]),
  score: z.number(),
  facts: z.object({
    ageHours: maybeNumber,
    engagement: maybeNumber,
    engagementRate: maybeNumber,
    followerReach: maybeNumber,
    baselineMedianViews: maybeNumber,
    baselineSample: maybeNumber,
    baselineReliability: z.enum(["reliable", "limited", "insufficient"]).nullable(),
    outlierRatio: maybeNumber,
    outlierZ: maybeNumber,
    averageVelocity: maybeNumber,
    observedVelocity: maybeNumber,
    acceleration: maybeNumber,
    nichePercentile: maybeNumber,
    reachFloor: z.number(),
    nicheSource: z.enum(["topic", "blended", "prior"]),
  }),
  flags: z.object({
    viewsUnavailable: z.boolean(),
    typicalForAccount: z.boolean(),
    largeAccountUnverified: z.boolean(),
    stillGrowing: z.boolean(),
    exceptional: z.boolean(),
    smallAccount: z.boolean(),
    belowAccountUsual: z.boolean(),
    weakEngagement: z.boolean(),
    needsBaseline: z.boolean(),
  }),
  reasons: z.array(z.string()),
  summary: z.string(),
});

/** A stored assessment, or null when the document is missing or does not have the current shape. */
export function parseAssessment(value: unknown): Assessment | null {
  const parsed = AssessmentSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/* ------------------------------------------------------------------------------------------------
 * Creators
 * ---------------------------------------------------------------------------------------------- */

export function mapCreator(row: CreatorRow): LibraryCreator {
  return {
    id: row.id,
    handle: row.handle,
    displayName: nullableText(row.display_name),
    bio: nullableText(row.bio),
    followers: toCount(row.followers),
    following: toCount(row.following),
    verifiedType: nullableText(row.verified_type),
    followersObservedAt: toDate(row.followers_observed_at),
    postCount: toCount(row.post_count) ?? 0,
    qualifiedPostCount: toCount(row.qualified_post_count) ?? 0,
    outlierPostCount: toCount(row.outlier_post_count) ?? 0,
    latestBaselineId: nullableText(row.latest_baseline_id),
    baselineCheckedAt: toDate(row.baseline_checked_at),
    isPublic: row.is_public === true,
    firstSeenAt: requireDate(row.first_seen_at, "creator first_seen_at"),
    lastSeenAt: requireDate(row.last_seen_at, "creator last_seen_at"),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Posts
 * ---------------------------------------------------------------------------------------------- */

export function mapMetrics(row: Pick<PostRow, "views" | "likes" | "replies" | "reposts" | "quotes" | "bookmarks">): Metrics {
  return {
    views: toCount(row.views),
    likes: toCount(row.likes),
    replies: toCount(row.replies),
    reposts: toCount(row.reposts),
    quotes: toCount(row.quotes),
    bookmarks: toCount(row.bookmarks),
  };
}

/**
 * A stored post with its author.
 * `followers` is the creator's follower count as last observed anywhere; the count seen
 * alongside this post is used only when the creator row has none.
 */
export function mapPost(row: PostRow, author: PostAuthorRow): LibraryPost {
  const assessment = parseAssessment(row.assessment);
  return {
    id: row.id,
    platform: "x",
    platformPostId: row.platform_post_id,
    url: row.url,
    creatorId: row.creator_id,
    handle: author.handle,
    displayName: nullableText(author.display_name),
    followers: toCount(author.followers) ?? toCount(row.author_followers),
    text: row.text ?? "",
    lang: nullableText(row.lang),
    postedAt: requireDate(row.posted_at, "post posted_at"),
    postType: toPostType(row.post_type),
    mediaType: toMediaType(row.media_type),
    metrics: mapMetrics(row),
    observedAt: toDate(row.metrics_observed_at),
    observationCount: toCount(row.observation_count) ?? 0,
    evidence: row.evidence === "corroborated" ? "corroborated" : "provider_reported",
    classification: toClassification(row.classification),
    assessment,
    assessedAt: toDate(row.assessed_at),
    score: toNumber(row.performance_score),
    firstSeenAt: requireDate(row.first_seen_at, "post first_seen_at"),
  };
}

export function mapPostWithAuthor(row: PostWithAuthorRow): LibraryPost {
  return mapPost(row, row.creators);
}

/** One timestamped look at a post, or null when its time cannot be read. */
export function mapObservation(row: ObservationRow): Observation | null {
  const observedAt = toDate(row.observed_at);
  if (!observedAt) return null;
  return { observedAt, ...mapMetrics(row), authorFollowers: toCount(row.author_followers) };
}

/** Flag on an observation that must never be used: not for current numbers, not for velocity. */
export const FLAG_REJECTED = "rejected";
/** Flag on an observation whose view count is clearly lower than an earlier look at the same post. */
export const FLAG_VIEWS_REGRESSED = "views_regressed";

/**
 * Everything the qualification engine needs to know about one stored post.
 *
 * `rows` are the post's recent looks. The rules:
 *   - rejected looks are ignored altogether;
 *   - the view count on the post came from the newest accepted look that carried one, so THAT
 *     look's time is the observation time of the views (a later look may have shown likes only);
 *   - `observations` holds only earlier looks, and never one flagged as a view regression,
 *     so velocity is only ever measured between readings that agree with each other.
 * `authorFollowers` is the count seen alongside the post, falling back to the creator's latest.
 */
export function toPostFacts(post: LibraryPost, authorFollowers: number | null, rows: readonly ObservationRow[]): PostFacts {
  const looks: Array<{ observation: Observation; regressed: boolean }> = [];
  for (const row of rows) {
    const flags = Array.isArray(row.flags) ? row.flags : [];
    if (flags.includes(FLAG_REJECTED)) continue;
    const observation = mapObservation(row);
    if (observation) looks.push({ observation, regressed: flags.includes(FLAG_VIEWS_REGRESSED) });
  }
  looks.sort((a, b) => b.observation.observedAt.getTime() - a.observation.observedAt.getTime());

  let observedAt = post.observedAt;
  if (post.metrics.views !== null) {
    const source = looks.find((l) => l.observation.views !== null);
    if (source && source.observation.views === post.metrics.views) observedAt = source.observation.observedAt;
  }

  const cutoff = observedAt ? observedAt.getTime() : Number.POSITIVE_INFINITY;
  const earlier = looks.filter((l) => !l.regressed && l.observation.observedAt.getTime() < cutoff).map((l) => l.observation);

  return {
    platformPostId: post.platformPostId,
    postedAt: post.postedAt,
    observedAt,
    metrics: post.metrics,
    postType: post.postType,
    mediaType: post.mediaType,
    authorFollowers: authorFollowers ?? post.followers,
    observations: earlier,
  };
}

const AUDIENCE_SIGNALS: ReadonlySet<string> = new Set(["complaint", "question", "desire", "objection", "none"]);

export function mapAnalysis(row: AnalysisRow): PostAnalysis {
  const controversy = toNumber(row.controversy);
  return {
    postId: row.post_id,
    hook: nullableText(row.hook),
    hookType: nullableText(row.hook_type),
    format: nullableText(row.format),
    angle: nullableText(row.angle),
    emotion: nullableText(row.emotion),
    narrative: nullableText(row.narrative),
    contentType: nullableText(row.content_type),
    audienceSignal: typeof row.audience_signal === "string" && AUDIENCE_SIGNALS.has(row.audience_signal) ? row.audience_signal : null,
    controversy: controversy !== null && controversy >= 0 && controversy <= 1 ? controversy : null,
    isPromotional: typeof row.is_promotional === "boolean" ? row.is_promotional : null,
    summary: nullableText(row.summary),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Topics
 * ---------------------------------------------------------------------------------------------- */

function stringList(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
  return out.slice(0, max);
}

/** The stored guidance document, reduced to the fields and types the application understands. */
export function parseGuidance(value: unknown): TopicGuidanceStored {
  if (!isRecord(value)) return {};
  const out: TopicGuidanceStored = {};
  if (typeof value.scope === "string" && value.scope.trim() !== "") out.scope = value.scope.trim();
  const include = stringList(value.include, 24);
  if (include && include.length > 0) out.include = include;
  const exclude = stringList(value.exclude, 24);
  if (exclude && exclude.length > 0) out.exclude = exclude;
  const queries = stringList(value.queries, 24);
  if (queries && queries.length > 0) out.queries = queries;
  return out;
}

export function mapTopic(row: TopicRow): LibraryTopic {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: nullableText(row.description),
    status: TOPIC_STATUSES.has(row.status) ? (row.status as LibraryTopic["status"]) : "candidate",
    origin: TOPIC_ORIGINS.has(row.origin) ? (row.origin as LibraryTopic["origin"]) : "user_demand",
    aliases: Array.isArray(row.aliases) ? row.aliases.filter((a): a is string => typeof a === "string") : [],
    guidance: parseGuidance(row.guidance),
    demandScore: toNumber(row.demand_score) ?? 0,
    followerCount: toCount(row.follower_count) ?? 0,
    researchCount: toCount(row.research_count) ?? 0,
    postCount: toCount(row.post_count) ?? 0,
    qualifiedPostCount: toCount(row.qualified_post_count) ?? 0,
    isPublic: row.is_public === true,
    createdAt: requireDate(row.created_at, "topic created_at"),
  };
}

function quantiles<K extends string>(value: unknown, keys: readonly K[]): Record<K, number> | null {
  if (!isRecord(value)) return null;
  const out = {} as Record<K, number>;
  for (const key of keys) {
    const n = toCount(value[key]);
    if (n === null) return null;
    out[key] = n;
  }
  return out;
}

/**
 * The reach distribution stored on a topic, or null when there is no usable sample
 * (nothing measured yet, or the document cannot be read). The engine then falls back to its prior.
 */
export function parseCohort(value: unknown): Cohort | null {
  if (!isRecord(value)) return null;
  const n = toCount(value.n);
  const views = quantiles(value.views, ["p25", "p50", "p75", "p90"] as const);
  if (n === null || n < 1 || !views) return null;
  const velocity = quantiles(value.velocity, ["p50", "p75", "p90"] as const);
  return { n: Math.floor(n), views, velocity };
}

/* ------------------------------------------------------------------------------------------------
 * Baselines
 * ---------------------------------------------------------------------------------------------- */

const RELIABILITIES: ReadonlySet<string> = new Set(["reliable", "limited", "insufficient"]);

/** Baseline sample as stored: [{ id, views, likes, engagement, posted_at, post_type }]. */
export function sampleToJson(sample: readonly BaselineSamplePost[]): Json[] {
  return sample.map((s) => ({
    id: s.id,
    views: s.views,
    likes: s.likes,
    engagement: s.engagement,
    posted_at: s.postedAt,
    post_type: s.postType,
  }));
}

/** Read a stored baseline sample. Entries without a post id or a readable publish time are dropped. */
export function parseSample(value: unknown): BaselineSamplePost[] {
  if (!Array.isArray(value)) return [];
  const out: BaselineSamplePost[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id : null;
    const postedAt = toDate(item.posted_at ?? item.postedAt);
    if (!id || !postedAt) continue;
    out.push({
      id,
      views: toCount(item.views),
      likes: toCount(item.likes),
      engagement: toCount(item.engagement),
      postedAt: postedAt.toISOString(),
      postType: toPostType(item.post_type ?? item.postType),
    });
  }
  return out;
}

export function mapBaseline(row: BaselineRow): StoredBaseline {
  const baseline: Baseline = {
    computedAt: requireDate(row.computed_at, "baseline computed_at"),
    windowDays: toCount(row.window_days) ?? 0,
    reliability: RELIABILITIES.has(row.reliability) ? (row.reliability as BaselineReliability) : "insufficient",
    sampleSize: toCount(row.sample_size) ?? 0,
    medianViews: toCount(row.median_views),
    p25Views: toCount(row.p25_views),
    p75Views: toCount(row.p75_views),
    madLogViews: toCount(row.mad_log_views),
    medianLikes: toCount(row.median_likes),
    medianEngagement: toCount(row.median_engagement),
    medianEngagementRate: toCount(row.median_engagement_rate),
    postsPerWeek: toCount(row.posts_per_week),
    sample: parseSample(row.sample),
  };
  return { id: row.id, creatorId: row.creator_id, baseline };
}
