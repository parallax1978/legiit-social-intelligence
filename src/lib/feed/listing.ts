import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { getTopic, isUuid, listUserTopics } from "@/lib/corpus";
import { ResearchError } from "@/lib/research/errors";
import type { Database } from "@/lib/supabase/database.types";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { applyState, currentDismissedIds, loadFindingState } from "./state";
import { getFinding, rowToFinding } from "./store";
import { FindingKindSchema, type Finding, type FindingKind } from "./types";

/**
 * Findings as data, for the REST API (`GET /feed`, `GET /findings/{id}`) and the MCP server
 * (`get_feed`). The same findings, the same per-customer state and the same visibility rule as the
 * dashboard: a customer sees findings on the topics they follow, and on topics with a public page.
 * A topic or finding outside that behaves exactly as one that does not exist.
 */

export const FEED_PAGE_DEFAULT = 20;
export const FEED_PAGE_MAX = 100;
/** Dismissed findings passed to the database to leave out (more are filtered after loading). */
const MAX_EXCLUDED_IN_QUERY = 150;

const MESSAGES = {
  topicNotFound: "That topic could not be found.",
  badCursor: "That page link is no longer valid. Start again from the first page.",
  badKind: "Unknown kind of finding.",
  badSince: "The start date is not a valid date.",
} as const;

export type FeedFilter = {
  /** One topic: it must be followed by the customer or have a public page. Omit for every followed topic. */
  topicId?: string;
  kinds?: FindingKind[];
  /** Only findings confirmed at or after this time. */
  since?: Date;
  limit?: number;
  cursor?: string | null;
};

export type FeedPage = {
  /** Newest confirmation first; among equally new, the strongest. With `seen` and `saved`. */
  items: Finding[];
  nextCursor: string | null;
};

/* ------------------------------------------------------------------------------------------------
 * Cursors (pure)
 * ---------------------------------------------------------------------------------------------- */

/** Position after the last item of a page: its confirmation time (as stored), score and id. */
export type FeedCursor = { t: string; s: number; i: string };

const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;

export function encodeFeedCursor(cursor: FeedCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, t: cursor.t, s: cursor.s, i: cursor.i }), "utf8").toString("base64url");
}

/** The position a cursor stands for, or null when it is not one of ours. */
export function decodeFeedCursor(cursor: string): FeedCursor | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const r = value as Record<string, unknown>;
    if (r.v !== 1 || typeof r.t !== "string" || typeof r.s !== "number" || typeof r.i !== "string") return null;
    if (!TIMESTAMP_RE.test(r.t) || !Number.isFinite(Date.parse(r.t)) || !Number.isFinite(r.s) || !isUuid(r.i)) return null;
    return { t: r.t, s: r.s, i: r.i };
  } catch {
    return null;
  }
}

/**
 * The PostgREST condition "after this cursor" for the order
 * last_confirmed_at desc, score desc, id asc. Values are validated by decodeFeedCursor. Pure.
 */
export function afterCursorFilter(cursor: FeedCursor): string {
  const t = `"${cursor.t}"`;
  const s = String(cursor.s);
  return [
    `last_confirmed_at.lt.${t}`,
    `and(last_confirmed_at.eq.${t},score.lt.${s})`,
    `and(last_confirmed_at.eq.${t},score.eq.${s},id.gt.${cursor.i})`,
  ].join(",");
}

/* ------------------------------------------------------------------------------------------------
 * Visibility
 * ---------------------------------------------------------------------------------------------- */

/**
 * The topic as this customer may read it: followed by them, or active with a public page.
 * Null otherwise (and for anything that does not exist). A merged topic stands for the topic it
 * was merged into.
 */
async function visibleTopic(actor: Actor, topicId: string): Promise<{ id: string } | null> {
  if (!isUuid(topicId)) return null;
  const topic = await getTopic(topicId);
  if (!topic) return null;
  if (topic.isPublic && topic.status === "active") return { id: topic.id };
  const followed = await listUserTopics(actor.userId);
  return followed.some((t) => t.id === topic.id) ? { id: topic.id } : null;
}

/* ------------------------------------------------------------------------------------------------
 * Reading
 * ---------------------------------------------------------------------------------------------- */

type FindingRow = Database["intel"]["Tables"]["findings"]["Row"];
type TopicRef = { id: string; slug: string; name: string };

function validKinds(kinds: readonly unknown[] | undefined): FindingKind[] | null {
  if (kinds === undefined || kinds.length === 0) return null;
  const out: FindingKind[] = [];
  for (const kind of kinds) {
    const parsed = FindingKindSchema.safeParse(kind);
    if (!parsed.success) throw new ResearchError("invalid_input", MESSAGES.badKind);
    if (!out.includes(parsed.data)) out.push(parsed.data);
  }
  return out;
}

/**
 * Current findings for the customer's topics (or one visible topic), newest confirmation first,
 * with keyset pagination, minus the ones the customer dismissed, with `seen` and `saved`.
 * Throws ResearchError: "not_found" for a topic the customer may not read, "invalid_input" for a
 * bad cursor, kind or date.
 */
export async function listFeed(actor: Actor, filter: FeedFilter = {}, opts: { now?: Date } = {}): Promise<FeedPage> {
  const now = opts.now ?? new Date();
  // A limit that is not a number (NaN from a query string) falls back to the default page size.
  const asked = filter.limit !== undefined && Number.isFinite(filter.limit) ? Math.floor(filter.limit) : FEED_PAGE_DEFAULT;
  const limit = Math.min(Math.max(asked, 1), FEED_PAGE_MAX);
  let cursor: FeedCursor | null = null;
  if (filter.cursor) {
    cursor = decodeFeedCursor(filter.cursor);
    if (!cursor) throw new ResearchError("invalid_input", MESSAGES.badCursor);
  }
  const kinds = validKinds(filter.kinds);
  if (filter.since !== undefined && !(filter.since instanceof Date && Number.isFinite(filter.since.getTime()))) {
    throw new ResearchError("invalid_input", MESSAGES.badSince);
  }

  let topicIds: string[];
  if (filter.topicId !== undefined) {
    const topic = await visibleTopic(actor, filter.topicId);
    if (!topic) throw new ResearchError("not_found", MESSAGES.topicNotFound);
    topicIds = [topic.id];
  } else {
    topicIds = (await listUserTopics(actor.userId)).map((t) => t.id);
  }
  if (topicIds.length === 0) return { items: [], nextCursor: null };

  const dismissed = await currentDismissedIds(actor, now, { topicIds });
  let query = svc()
    .from("findings")
    .select("*, topics(id, slug, name)")
    .eq("status", "active")
    .or(`valid_until.is.null,valid_until.gt.${now.toISOString()}`)
    .in("topic_id", topicIds);
  if (kinds) query = query.in("kind", kinds);
  if (filter.since) query = query.gte("last_confirmed_at", filter.since.toISOString());
  if (dismissed.length > 0) query = query.not("id", "in", `(${dismissed.slice(0, MAX_EXCLUDED_IN_QUERY).join(",")})`);
  if (cursor) query = query.or(afterCursorFilter(cursor));
  const rows = unwrapRows(
    await query.order("last_confirmed_at", { ascending: false }).order("score", { ascending: false }).order("id", { ascending: true }).limit(limit + 1),
    "list feed",
  ) as (FindingRow & { topics: TopicRef | null })[];

  const page = rows.slice(0, limit);
  const excluded = new Set(dismissed);
  const findings: Finding[] = [];
  for (const row of page) {
    if (excluded.has(row.id)) continue;
    const { topics, ...finding } = row;
    const mapped = rowToFinding(finding, topics);
    if (mapped) findings.push(mapped);
  }
  const states = await loadFindingState(
    actor,
    findings.map((f) => f.id),
  );
  const last = page[page.length - 1];
  return {
    items: applyState(findings, states, now, { dropDismissed: true }),
    nextCursor: rows.length > limit && last ? encodeFeedCursor({ t: last.last_confirmed_at, s: Number(last.score), i: last.id }) : null,
  };
}

/**
 * One finding with its evidence and the customer's state on it, under the same visibility rule as
 * listFeed: null unless its topic is followed by the customer or has a public page. Expired
 * findings are still returned by id (their evidence is frozen); hidden ones never are.
 */
export async function getFeedItem(actor: Actor, findingId: string, opts: { now?: Date } = {}): Promise<Finding | null> {
  const now = opts.now ?? new Date();
  if (!isUuid(findingId)) return null;
  const finding = await getFinding(findingId);
  if (!finding?.topic) return null;
  if (!(await visibleTopic(actor, finding.topic.id))) return null;
  const states = await loadFindingState(actor, [finding.id]);
  return applyState([finding], states, now, { dropDismissed: false })[0] ?? null;
}
