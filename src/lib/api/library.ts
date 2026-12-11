import "server-only";
import type { Actor } from "@/lib/auth/actor";
import {
  POST_WITH_AUTHOR,
  getAnalyses,
  getPostByPlatformId,
  getTopic,
  getTopicBySlug,
  isUuid,
  listUserTopics,
  mapPostWithAuthor,
  toEvidenceItem,
  type LibraryPost,
  type LibraryTopic,
  type PostAnalysis,
  type PostWithAuthorRow,
} from "@/lib/corpus";
import { FLAG_REJECTED } from "@/lib/corpus/mappers";
import { isProvenExample } from "@/lib/intel/qualify";
import { isValidPostId } from "@/lib/intel/snowflake";
import type { Classification } from "@/lib/intel/types";
import { cleanText } from "@/lib/intel/validate";
import { evidenceRole } from "@/lib/research/evidence";
import { ResearchError } from "@/lib/research/errors";
import { ensureAssessed, libraryPost } from "@/lib/saved/posts";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { decodeLibraryCursor, encodeLibraryCursor } from "./cursor";
import { isoTime } from "./mappers";
import { CLASS_LABEL_BY_CLASS, type ApiLibraryPost, type ApiLibraryPostDetail } from "./schemas";

/**
 * The library of measured posts, as the REST API (and the MCP server) can read it.
 *
 * Posts are shared library data (public posts), so no account owns them; what an account may
 * narrow a search by is limited the same way as the feed: a topic it follows or a topic with a
 * public page. Every post handed out was classed by the one qualification engine:
 *  - a search lists only Breakouts, High performers, Emerging posts and Discussions — a post with
 *    low reach is never listed, and a post never classed is not listed;
 *  - a single post asked for by id is classed first if it never was (no paid read), and is shown
 *    with its class name, Low reach included, never as an example of anything.
 */

const MESSAGES = {
  topicNotFound: "That topic could not be found.",
  postNotFound: "We couldn't find that post.",
  badCursor: "That page link is no longer valid. Start again from the first page.",
} as const;

/** The classes a search may list. Low reach ("unqualified") is never one of them. */
export const SEARCHABLE_CLASSES: readonly Classification[] = ["verified_outlier", "high_performer", "emerging", "discussion"];

const POST_WITH_TOPIC = `${POST_WITH_AUTHOR}, post_topics!inner(topic_id, relevance)` as const;

/** Looks at one post returned with it (the most recent ones). */
const OBSERVATIONS_SHOWN = 20;

/** Longest search text used (characters). */
const QUERY_MAX = 200;

/* ------------------------------------------------------------------------------------------------
 * Topics
 * ---------------------------------------------------------------------------------------------- */

/**
 * A topic named by id or slug that this account may narrow a search by: one it follows, or an
 * active topic with a public page. Anything else is "not found", exactly like a topic that does not exist.
 */
export async function visibleTopic(actor: Actor, ref: string): Promise<LibraryTopic> {
  const clean = ref.trim();
  const topic = isUuid(clean) ? await getTopic(clean.toLowerCase()) : await getTopicBySlug(clean);
  if (!topic) throw new ResearchError("not_found", MESSAGES.topicNotFound);
  if (topic.isPublic && topic.status === "active") return topic;
  const followed = await listUserTopics(actor.userId);
  if (followed.some((t) => t.id === topic.id)) return topic;
  throw new ResearchError("not_found", MESSAGES.topicNotFound);
}

/* ------------------------------------------------------------------------------------------------
 * Turning posts into API objects
 * ---------------------------------------------------------------------------------------------- */

type AssessedPost = LibraryPost & { assessment: NonNullable<LibraryPost["assessment"]>; classification: Classification };

function isAssessed(post: LibraryPost): post is AssessedPost {
  return post.assessment !== null && post.classification !== null;
}

function libraryItem(post: AssessedPost, index: number, relevance: number | null, analysis: PostAnalysis | null): ApiLibraryPost {
  return {
    id: post.id,
    class_label: CLASS_LABEL_BY_CLASS[post.assessment.classification],
    proven: isProvenExample(post.assessment),
    post: toEvidenceItem(post, { alias: `P${(index % 999) + 1}`, relevance, role: evidenceRole(post.assessment), analysis }),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Search
 * ---------------------------------------------------------------------------------------------- */

export type LibrarySearch = {
  /** Words to look for in the posts' text. */
  q?: string;
  /** Topic id or slug. */
  topic?: string;
  /** Classes to list; any class outside SEARCHABLE_CLASSES is ignored. Defaults to all of them. */
  classes?: readonly Classification[];
  /** Only posts published at or after this time. */
  since?: Date;
  limit: number;
  cursor?: string;
};

export type LibraryPage = { items: ApiLibraryPost[]; nextCursor: string | null };

/**
 * Measured posts, strongest first (score, then id), with keyset pagination.
 * Throws ResearchError: "not_found" for a topic the account may not narrow by, "invalid_input"
 * for a cursor that is not ours.
 */
export async function searchLibrary(actor: Actor, search: LibrarySearch, ctx: { policy: Policy }): Promise<LibraryPage> {
  const limit = Math.min(Math.max(Math.floor(search.limit), 1), 50);
  const cursor = search.cursor ? decodeLibraryCursor(search.cursor) : null;
  if (search.cursor && !cursor) throw new ResearchError("invalid_input", MESSAGES.badCursor);
  const wanted = search.classes && search.classes.length > 0 ? search.classes : SEARCHABLE_CLASSES;
  const classes = SEARCHABLE_CLASSES.filter((c) => wanted.includes(c));
  if (classes.length === 0) return { items: [], nextCursor: null };
  const words = search.q ? cleanText(search.q, QUERY_MAX * 2).slice(0, QUERY_MAX).trim() : "";
  const topic = search.topic ? await visibleTopic(actor, search.topic) : null;
  const after = cursor ? `performance_score.lt.${cursor.score},and(performance_score.eq.${cursor.score},id.gt.${cursor.id})` : null;

  const db = svc();
  let rows: (PostWithAuthorRow & { post_topics?: { topic_id: string; relevance: number }[] })[];
  if (topic) {
    let query = db
      .from("posts")
      .select(POST_WITH_TOPIC)
      .eq("post_topics.topic_id", topic.id)
      .gte("post_topics.relevance", ctx.policy.sources.minRelevance)
      .eq("status", "active")
      .eq("creators.status", "active")
      .in("classification", classes)
      .not("performance_score", "is", null);
    if (words) query = query.textSearch("tsv", words, { type: "websearch", config: "english" });
    if (search.since) query = query.gte("posted_at", search.since.toISOString());
    if (after) query = query.or(after);
    rows = unwrap(await query.order("performance_score", { ascending: false }).order("id", { ascending: true }).limit(limit + 1), "search library posts") ?? [];
  } else {
    let query = db
      .from("posts")
      .select(POST_WITH_AUTHOR)
      .eq("status", "active")
      .eq("creators.status", "active")
      .in("classification", classes)
      .not("performance_score", "is", null);
    if (words) query = query.textSearch("tsv", words, { type: "websearch", config: "english" });
    if (search.since) query = query.gte("posted_at", search.since.toISOString());
    if (after) query = query.or(after);
    rows = unwrap(await query.order("performance_score", { ascending: false }).order("id", { ascending: true }).limit(limit + 1), "search library posts") ?? [];
  }

  const page = rows.slice(0, limit);
  const posts = page.map((row) => ({ post: mapPostWithAuthor(row), relevance: row.post_topics?.[0]?.relevance ?? null }));
  const analyses = posts.length > 0 ? await getAnalyses(posts.map((p) => p.post.id)) : new Map<string, PostAnalysis>();
  const items: ApiLibraryPost[] = [];
  posts.forEach(({ post, relevance }, index) => {
    // The query only lists classed posts; a post whose stored class cannot be read is left out.
    if (!isAssessed(post) || !SEARCHABLE_CLASSES.includes(post.assessment.classification)) return;
    items.push(libraryItem(post, index, toRelevance(relevance), analyses.get(post.id) ?? null));
  });
  const last = page[page.length - 1];
  const lastScore = last ? Number(last.performance_score) : Number.NaN;
  return {
    items,
    nextCursor: rows.length > limit && last && Number.isFinite(lastScore) ? encodeLibraryCursor({ score: lastScore, id: last.id }) : null,
  };
}

function toRelevance(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), 1) : null;
}

/* ------------------------------------------------------------------------------------------------
 * One post
 * ---------------------------------------------------------------------------------------------- */

/** The library post with this id (library id or X post id), or null. */
async function findPost(ref: string): Promise<LibraryPost | null> {
  const clean = ref.trim();
  if (isUuid(clean)) return libraryPost(clean.toLowerCase());
  if (isValidPostId(clean)) return getPostByPlatformId(clean);
  return null;
}

/**
 * One measured post with its class and its most recent accepted observations (up to 20, oldest
 * first). A post never classed is classed now (from stored numbers; nothing is read from X).
 * Null when the library does not hold it (or it was removed or set aside).
 */
export async function getLibraryPost(ref: string, ctx: { policy: Policy; now: Date }): Promise<ApiLibraryPostDetail | null> {
  const found = await findPost(ref);
  if (!found) return null;
  await ensureAssessed(found, ctx.policy, ctx.now);
  // Read again: classing it just now may have changed it.
  const post = await libraryPost(found.id);
  if (!post || !isAssessed(post)) return null;
  const [analyses, looks] = await Promise.all([
    getAnalyses([post.id]),
    // Every accepted look, the one behind the current numbers included (the engine's facts leave
    // that one out: they hold only the looks before it).
    svc()
      .from("post_observations")
      .select("observed_at, views, likes, replies, reposts, quotes, bookmarks")
      .eq("post_id", post.id)
      .not("flags", "cs", `{${FLAG_REJECTED}}`)
      .order("observed_at", { ascending: false })
      .limit(OBSERVATIONS_SHOWN),
  ]);
  const analysis = analyses.get(post.id) ?? null;
  const observations = unwrapRows(looks, "load post observations")
    .reverse()
    .map((o) => ({
      observed_at: isoTime(o.observed_at),
      views: o.views,
      likes: o.likes,
      replies: o.replies,
      reposts: o.reposts,
      quotes: o.quotes,
      bookmarks: o.bookmarks,
    }));
  return {
    ...libraryItem(post, 0, null, analysis),
    assessed_at: post.assessedAt ? post.assessedAt.toISOString() : null,
    observations,
  };
}
