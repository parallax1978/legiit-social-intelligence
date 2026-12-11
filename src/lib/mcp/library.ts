import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { POST_WITH_AUTHOR, getTopic, getTopicBySlug, isUuid, listUserTopics, mapPostWithAuthor, type LibraryTopic } from "@/lib/corpus";
import type { Classification } from "@/lib/intel/types";
import { ResearchError } from "@/lib/research/errors";
import { buildEvidenceItems, toEvidenceRow, type EvidenceRow } from "@/lib/research/evidence";
import type { EvidenceItem } from "@/lib/research/types";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap } from "@/lib/supabase/service";

/**
 * Searching the library of measured posts for the MCP tool `search_library`: by words in the post
 * text, a topic, class and how recent. Results are strongest first and come back as the same
 * evidence snapshots reports use (the stored class and numbers, frozen as observed).
 *
 * Only active posts by active accounts that the shared qualification engine has classed are
 * returned, and never Low reach posts. A topic must be one the customer follows or one with a
 * public page; any other topic behaves as one that does not exist.
 *
 * The posts themselves are public; the actor decides only which topics may be named.
 */

export const LIBRARY_PAGE_MAX = 25;

const MESSAGES = {
  topicNotFound: "That topic could not be found. Use a topic you follow or one with a public page.",
  badCursor: "That page link is no longer valid. Start again from the first page.",
} as const;

export type LibrarySearch = {
  /** Words to look for (web-search syntax: quotes for a phrase, -word to leave one out). */
  query?: string;
  /** A topic id or slug. */
  topic?: string;
  /** Classes to include; default every class that may be shown (never "unqualified"). */
  classes?: readonly Exclude<Classification, "unqualified">[];
  /** Only posts published at or after this time. */
  since?: Date;
  limit?: number;
  cursor?: string | null;
};

export type LibraryPage = { items: EvidenceItem[]; nextCursor: string | null };

/* ------------------------------------------------------------------------------------------------
 * Cursors
 * ---------------------------------------------------------------------------------------------- */

type LibraryCursor = { s: number; i: string };

export function encodeLibraryCursor(cursor: LibraryCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, s: cursor.s, i: cursor.i }), "utf8").toString("base64url");
}

export function decodeLibraryCursor(raw: string): LibraryCursor | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const r = value as Record<string, unknown>;
    if (r.v !== 1 || typeof r.s !== "number" || !Number.isFinite(r.s) || !isUuid(r.i)) return null;
    return { s: r.s, i: r.i.toLowerCase() };
  } catch {
    return null;
  }
}

/** PostgREST condition "after this cursor" for the order performance_score desc, id asc. */
function afterCursor(cursor: LibraryCursor): string {
  const s = String(cursor.s);
  return `performance_score.lt.${s},and(performance_score.eq.${s},id.gt.${cursor.i})`;
}

/* ------------------------------------------------------------------------------------------------
 * Topics
 * ---------------------------------------------------------------------------------------------- */

/** The topic as this customer may search it: followed by them, or active with a public page. */
async function visibleTopic(actor: Actor, ref: string): Promise<LibraryTopic | null> {
  const clean = ref.trim();
  const topic = isUuid(clean) ? await getTopic(clean.toLowerCase()) : await getTopicBySlug(clean);
  if (!topic) return null;
  if (topic.isPublic && topic.status === "active") return topic;
  const followed = await listUserTopics(actor.userId);
  return followed.some((t) => t.id === topic.id) ? topic : null;
}

/* ------------------------------------------------------------------------------------------------
 * Search
 * ---------------------------------------------------------------------------------------------- */

const SHOWN_CLASSES: readonly Exclude<Classification, "unqualified">[] = ["verified_outlier", "high_performer", "emerging", "discussion"];
const POST_WITH_TOPIC = `${POST_WITH_AUTHOR}, post_topics!inner(topic_id, relevance)` as const;

function toNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * One page of measured posts, strongest first. Throws ResearchError "not_found" for a topic the
 * customer may not search and "invalid_input" for a cursor that is not one of ours.
 */
export async function searchLibrary(actor: Actor, search: LibrarySearch): Promise<LibraryPage> {
  const limit = Math.min(Math.max(Math.floor(search.limit ?? 10), 1), LIBRARY_PAGE_MAX);
  const classes = search.classes && search.classes.length > 0 ? SHOWN_CLASSES.filter((c) => search.classes?.includes(c)) : SHOWN_CLASSES;
  let cursor: LibraryCursor | null = null;
  if (search.cursor) {
    cursor = decodeLibraryCursor(search.cursor);
    if (!cursor) throw new ResearchError("invalid_input", MESSAGES.badCursor);
  }
  const query = search.query?.trim() ?? "";

  let topic: LibraryTopic | null = null;
  if (search.topic !== undefined && search.topic.trim() !== "") {
    topic = await visibleTopic(actor, search.topic);
    if (!topic) throw new ResearchError("not_found", MESSAGES.topicNotFound);
  }

  const db = svc();
  type Found = { row: Parameters<typeof mapPostWithAuthor>[0]; relevance: number | null };
  let found: Found[];

  if (topic) {
    const policy = await getPolicy();
    let q = db
      .from("posts")
      .select(POST_WITH_TOPIC)
      .eq("post_topics.topic_id", topic.id)
      .gte("post_topics.relevance", policy.sources.minRelevance)
      .eq("status", "active")
      .eq("creators.status", "active")
      .in("classification", [...classes])
      .not("assessment", "is", null)
      .not("performance_score", "is", null);
    if (query) q = q.textSearch("tsv", query, { type: "websearch", config: "english" });
    if (search.since) q = q.gte("posted_at", search.since.toISOString());
    if (cursor) q = q.or(afterCursor(cursor));
    const rows = unwrap(await q.order("performance_score", { ascending: false }).order("id", { ascending: true }).limit(limit + 1), "search library") ?? [];
    found = rows.map((row) => ({ row, relevance: toNumber(row.post_topics.find((t) => t.topic_id === topic?.id)?.relevance) }));
  } else {
    let q = db
      .from("posts")
      .select(POST_WITH_AUTHOR)
      .eq("status", "active")
      .eq("creators.status", "active")
      .in("classification", [...classes])
      .not("assessment", "is", null)
      .not("performance_score", "is", null);
    if (query) q = q.textSearch("tsv", query, { type: "websearch", config: "english" });
    if (search.since) q = q.gte("posted_at", search.since.toISOString());
    if (cursor) q = q.or(afterCursor(cursor));
    const rows = unwrap(await q.order("performance_score", { ascending: false }).order("id", { ascending: true }).limit(limit + 1), "search library") ?? [];
    found = rows.map((row) => ({ row, relevance: null }));
  }

  const hasMore = found.length > limit;
  const page = found.slice(0, limit);
  const evidenceRows: EvidenceRow[] = [];
  for (const { row, relevance } of page) {
    const evidenceRow = toEvidenceRow(mapPostWithAuthor(row), relevance);
    if (evidenceRow) evidenceRows.push(evidenceRow);
  }
  const items = await buildEvidenceItems(evidenceRows);

  const last = page[page.length - 1];
  const lastScore = last ? toNumber(last.row.performance_score) : null;
  const nextCursor = hasMore && last && lastScore !== null ? encodeLibraryCursor({ s: lastScore, i: last.row.id }) : null;
  return { items, nextCursor };
}
