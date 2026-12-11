import "server-only";
import { getTopicBySlug, isUuid, uniqueIds } from "@/lib/corpus";
import { buildEvidenceItems, loadTopicEvidence, pickEvidence } from "@/lib/research/evidence";
import { ResearchError } from "@/lib/research/errors";
import type { EvidenceItem } from "@/lib/research/types";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { listFindings } from "./store";
import { standoutIsHomepageWorthy } from "./substance";
import { arrangeGroups, loadGroupCandidates, type FindingGroups } from "./today";
import type { Finding } from "./types";

/**
 * Public, signed-out surfaces fed by the library: homepage examples, public topic pages and the
 * topic directory. No Actor, nothing private: only shared findings, topics and posts, and only
 * where a page has real substance behind it (src/lib/feed/substance.ts). Nothing is padded or
 * invented — when nothing is good enough, the answer is empty and the page hides the section.
 */

const DAY_MS = 86_400_000;
const CHUNK = 100;
const PAGE = 1000;

export const HOMEPAGE_MAX_EXAMPLES = 6;
export const HOMEPAGE_PER_CREATOR = 1;
export const HOMEPAGE_PER_TOPIC = 2;
/** Recent public standouts considered for the homepage. */
const HOMEPAGE_POOL = 60;

export const PUBLIC_EXAMPLES_MAX = 12;
export const PUBLIC_EXAMPLES_DAYS = 30;
export const PUBLIC_EXAMPLES_PER_CREATOR = 2;
/** Stored posts considered for a topic page's examples (strongest first). */
const EXAMPLE_POOL = 200;
export const RELATED_TOPICS_MAX = 8;
/** Creators are counted exactly up to this many measured posts; beyond it the count is not given. */
const CREATOR_COUNT_MAX_POSTS = 20_000;

export const PUBLIC_TOPICS_PAGE_DEFAULT = 50;
export const PUBLIC_TOPICS_PAGE_MAX = 100;
const SHORT_DESCRIPTION = 200;

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** A whole number within [min, max]; `fallback` when the value is not a finite number. Pure. */
function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = value !== undefined && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(n, min), max);
}

function time(value: string | null | undefined): number {
  if (!value) return 0;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

/** The latest of these timestamps (as given), or null when none is readable. Pure. */
export function latestTime(values: readonly (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const value of values) {
    if (value && time(value) > 0 && (best === null || time(value) > time(best))) best = value;
  }
  return best;
}

/** A finding as a public page may show it: per-customer fields never travel. Pure. */
export function publicFinding(finding: Finding): Finding {
  const { seen, saved, ...shared } = finding;
  void seen;
  void saved;
  return shared;
}

/* ------------------------------------------------------------------------------------------------
 * Homepage examples
 * ---------------------------------------------------------------------------------------------- */

/** A standout good enough for the homepage: a proven example from a public-safe post. Pure. */
export function homepageWorthy(finding: Finding): boolean {
  if (finding.body.kind !== "standout_post") return false;
  const post = finding.body.evidence[0];
  if (!post || post.role !== "example") return false;
  return standoutIsHomepageWorthy({
    classification: post.classification,
    views: post.metrics.views,
    evidenceLevel: finding.evidenceLevel,
    textLength: post.text.trim().length,
  });
}

function evidencePosted(finding: Finding): number {
  return time(finding.body.evidence[0]?.posted_at);
}

function creatorOf(finding: Finding): string {
  const handle = finding.body.evidence[0]?.handle ?? "";
  return handle.replace(/^@/, "").toLowerCase();
}

/**
 * The homepage selection from candidate standouts: only homepage-worthy ones, newest post first
 * (then the stronger), at most one per creator and two per topic, at most `limit`. Pure.
 */
export function selectHomepageExamples(candidates: readonly Finding[], limit: number = HOMEPAGE_MAX_EXAMPLES): Finding[] {
  const max = boundedInt(limit, HOMEPAGE_MAX_EXAMPLES, 0, HOMEPAGE_MAX_EXAMPLES);
  if (max === 0) return [];
  const ordered = candidates
    .filter(homepageWorthy)
    .sort((a, b) => evidencePosted(b) - evidencePosted(a) || b.score - a.score || time(b.lastConfirmedAt) - time(a.lastConfirmedAt) || a.id.localeCompare(b.id));
  const byCreator = new Map<string, number>();
  const byTopic = new Map<string, number>();
  const posts = new Set<string>();
  const out: Finding[] = [];
  for (const finding of ordered) {
    if (out.length >= max) break;
    const creator = creatorOf(finding);
    const topic = finding.topic?.id ?? "";
    const post = finding.body.evidence[0]?.platform_post_id ?? finding.id;
    if (posts.has(post)) continue;
    if ((byCreator.get(creator) ?? 0) >= HOMEPAGE_PER_CREATOR) continue;
    if ((byTopic.get(topic) ?? 0) >= HOMEPAGE_PER_TOPIC) continue;
    byCreator.set(creator, (byCreator.get(creator) ?? 0) + 1);
    byTopic.set(topic, (byTopic.get(topic) ?? 0) + 1);
    posts.add(post);
    out.push(finding);
  }
  return out;
}

/** Library ids of posts that are still active and whose creator is still active. */
async function activePosts(postIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const part of chunks(uniqueIds(postIds), CHUNK)) {
    const rows = unwrapRows(
      await svc().from("posts").select("id, creators!inner(status)").in("id", part).eq("status", "active").eq("creators.status", "active"),
      "check public posts",
    );
    for (const row of rows) out.add(row.id);
  }
  return out;
}

/** Leave out findings resting on a post that has since been removed, quarantined or withdrawn. */
async function withActiveEvidence(findings: readonly Finding[]): Promise<Finding[]> {
  const ids = findings.flatMap((f) => f.body.evidence.map((e) => e.post_id)).filter(isUuid);
  const active = await activePosts(ids);
  return findings.filter((f) => f.body.evidence.every((e) => isUuid(e.post_id) && active.has(e.post_id)));
}

/**
 * Recent standout findings from public topics that are good enough to show signed-out visitors:
 * real posts with their measured numbers. [] when nothing qualifies — never padded.
 */
export async function getHomepageExamples(opts: { now?: Date; limit?: number } = {}): Promise<Finding[]> {
  const now = opts.now ?? new Date();
  const limit = boundedInt(opts.limit, HOMEPAGE_MAX_EXAMPLES, 0, HOMEPAGE_MAX_EXAMPLES);
  if (limit === 0) return [];
  const pool = await listFindings({ kinds: ["standout_post"], publicTopicsOnly: true, order: "recent", limit: HOMEPAGE_POOL }, now);
  const worthy = await withActiveEvidence(pool.filter(homepageWorthy));
  return selectHomepageExamples(worthy, limit).map(publicFinding);
}

/* ------------------------------------------------------------------------------------------------
 * Public topic pages
 * ---------------------------------------------------------------------------------------------- */

export type PublicTopicRef = { id: string; slug: string; name: string; description: string | null };

export type PublicTopicStats = {
  /** On-topic posts in the library whose numbers we measured. */
  postsMeasured: number;
  /** Different creators behind those posts; null when there are too many to count exactly here. */
  creators: number | null;
  /** When the newest finding was confirmed or the newest example measured; null when neither. */
  updatedAt: string | null;
};

export type PublicTopicPage = {
  topic: PublicTopicRef;
  findings: FindingGroups;
  /** Proven examples (breakouts and qualifying high performers) of the last 30 days, at most 2 per creator. */
  examples: EvidenceItem[];
  related: PublicTopicRef[];
  stats: PublicTopicStats;
};

/** Public topics linked to this one, strongest links first. */
async function relatedPublicTopics(topicId: string): Promise<PublicTopicRef[]> {
  const relations = unwrapRows(
    await svc()
      .from("topic_relations")
      .select("topic_id, related_topic_id, evidence_count")
      .or(`topic_id.eq.${topicId},related_topic_id.eq.${topicId}`)
      .order("evidence_count", { ascending: false })
      .limit(100),
    "load related topics",
  );
  const strength = new Map<string, number>();
  for (const r of relations) {
    const other = r.topic_id === topicId ? r.related_topic_id : r.topic_id;
    if (other === topicId) continue;
    strength.set(other, (strength.get(other) ?? 0) + r.evidence_count);
  }
  const ordered = [...strength.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id);
  if (ordered.length === 0) return [];
  const rows = unwrapRows(
    await svc().from("topics").select("id, slug, name, description").in("id", ordered.slice(0, CHUNK)).eq("is_public", true).eq("status", "active"),
    "load related public topics",
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: PublicTopicRef[] = [];
  for (const id of ordered) {
    const row = byId.get(id);
    if (row) out.push({ id: row.id, slug: row.slug, name: row.name, description: row.description });
    if (out.length >= RELATED_TOPICS_MAX) break;
  }
  return out;
}

/** Measured counts behind a topic page: on-topic posts with observed numbers, and their creators. */
async function measuredCounts(topicId: string, minRelevance: number): Promise<{ postsMeasured: number; creators: number | null }> {
  const measured = () =>
    svc()
      .from("post_topics")
      .select("post_id, posts!inner(creator_id)")
      .eq("topic_id", topicId)
      .gte("relevance", minRelevance)
      .eq("posts.status", "active")
      .not("posts.metrics_observed_at", "is", null);

  const counted = await svc()
    .from("post_topics")
    .select("post_id, posts!inner(id)", { count: "exact", head: true })
    .eq("topic_id", topicId)
    .gte("relevance", minRelevance)
    .eq("posts.status", "active")
    .not("posts.metrics_observed_at", "is", null);
  unwrap(counted, "count measured posts");
  const postsMeasured = counted.count ?? 0;
  if (postsMeasured === 0) return { postsMeasured, creators: 0 };
  if (postsMeasured > CREATOR_COUNT_MAX_POSTS) return { postsMeasured, creators: null };

  const creators = new Set<string>();
  for (let from = 0; from < CREATOR_COUNT_MAX_POSTS; from += PAGE) {
    const rows = unwrapRows(await measured().order("post_id", { ascending: true }).range(from, from + PAGE - 1), "count creators");
    for (const row of rows) {
      const post: { creator_id: string } | { creator_id: string }[] | null = row.posts;
      const list = Array.isArray(post) ? post : post ? [post] : [];
      for (const p of list) creators.add(p.creator_id);
    }
    if (rows.length < PAGE) break;
  }
  return { postsMeasured, creators: creators.size };
}

/**
 * A public topic page, or null unless the topic exists, is active and has a public page.
 * A merged topic answers for the topic it was merged into (the page can redirect to its slug).
 */
export async function getPublicTopic(slug: string, opts: { now?: Date } = {}): Promise<PublicTopicPage | null> {
  const now = opts.now ?? new Date();
  const topic = await getTopicBySlug(slug);
  if (!topic || topic.status !== "active" || !topic.isPublic) return null;
  const policy = await getPolicy();

  const [candidates, evidence, related, counts] = await Promise.all([
    loadGroupCandidates({ topicIds: [topic.id], orders: ["score"] }, now),
    loadTopicEvidence(topic.id, {
      since: new Date(now.getTime() - PUBLIC_EXAMPLES_DAYS * DAY_MS),
      minRelevance: policy.sources.minRelevance,
      limit: EXAMPLE_POOL,
      classes: ["verified_outlier", "high_performer"],
      policy,
      now,
    }),
    relatedPublicTopics(topic.id),
    measuredCounts(topic.id, policy.sources.minRelevance),
  ]);

  const findings = arrangeGroups((await withActiveEvidence(candidates)).map(publicFinding), now);
  const picked = pickEvidence(evidence, { examples: PUBLIC_EXAMPLES_MAX, emerging: 0, context: 0, maxPerCreator: PUBLIC_EXAMPLES_PER_CREATOR });
  const examples = (await buildEvidenceItems(picked)).filter((e) => e.role === "example");

  const updatedAt = latestTime([...Object.values(findings).flatMap((group) => group.map((f) => f.lastConfirmedAt)), ...examples.map((e) => e.observed_at)]);

  return {
    topic: { id: topic.id, slug: topic.slug, name: topic.name, description: topic.description },
    findings,
    examples,
    related,
    stats: { postsMeasured: counts.postsMeasured, creators: counts.creators, updatedAt },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Topic directory and sitemap
 * ---------------------------------------------------------------------------------------------- */

export type PublicTopicListItem = {
  id: string;
  slug: string;
  name: string;
  /** At most 200 characters. */
  description: string | null;
  /** Current findings on the topic. */
  findings: number;
  /** When its newest finding was confirmed; null when it has none current. */
  updatedAt: string | null;
};

export type PublicTopicList = { items: PublicTopicListItem[]; nextCursor: string | null };

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Opaque cursor of the topic directory (topics are listed by slug). Pure. */
export function encodeTopicCursor(slug: string): string {
  return Buffer.from(JSON.stringify({ v: 1, s: slug }), "utf8").toString("base64url");
}

/** The slug a directory cursor continues after, or null when the cursor is not one of ours. Pure. */
export function decodeTopicCursor(cursor: string): string | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    return record.v === 1 && typeof record.s === "string" && SLUG_RE.test(record.s) ? record.s : null;
  } catch {
    return null;
  }
}

/** A description cut to a short one at a word boundary. Pure. */
export function shortDescription(text: string | null, max: number = SHORT_DESCRIPTION): string | null {
  if (!text) return null;
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean || null;
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** Current finding counts and newest confirmation per topic. */
async function findingSummary(topicIds: readonly string[], now: Date): Promise<Map<string, { count: number; latest: string | null }>> {
  const out = new Map<string, { count: number; latest: string | null }>();
  if (topicIds.length === 0) return out;
  for (let from = 0; from < 50 * PAGE; from += PAGE) {
    const rows = unwrapRows(
      await svc()
        .from("findings")
        .select("id, topic_id, last_confirmed_at")
        .in("topic_id", [...topicIds])
        .eq("status", "active")
        .or(`valid_until.is.null,valid_until.gt.${now.toISOString()}`)
        .order("id", { ascending: true })
        .range(from, from + PAGE - 1),
      "summarise topic findings",
    );
    for (const row of rows) {
      if (!row.topic_id) continue;
      const current = out.get(row.topic_id) ?? { count: 0, latest: null };
      current.count++;
      if (time(row.last_confirmed_at) > time(current.latest)) current.latest = row.last_confirmed_at;
      out.set(row.topic_id, current);
    }
    if (rows.length < PAGE) break;
  }
  return out;
}

/**
 * Topics with a public page, for the topic directory and the sitemap: by slug, with keyset
 * pagination (`nextCursor` continues after the last item). Throws ResearchError("invalid_input")
 * for a cursor that is not one of ours.
 */
export async function listPublicTopics(opts: { limit?: number; cursor?: string | null; now?: Date } = {}): Promise<PublicTopicList> {
  const now = opts.now ?? new Date();
  const limit = boundedInt(opts.limit, PUBLIC_TOPICS_PAGE_DEFAULT, 1, PUBLIC_TOPICS_PAGE_MAX);
  let after: string | null = null;
  if (opts.cursor) {
    after = decodeTopicCursor(opts.cursor);
    if (after === null) throw new ResearchError("invalid_input", "That page link is no longer valid. Start again from the first page.");
  }
  let query = svc().from("topics").select("id, slug, name, description").eq("is_public", true).eq("status", "active");
  if (after) query = query.gt("slug", after);
  const rows = unwrapRows(await query.order("slug", { ascending: true }).limit(limit + 1), "list public topics");
  const page = rows.slice(0, limit);
  const summary = await findingSummary(
    page.map((r) => r.id),
    now,
  );
  return {
    items: page.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: shortDescription(r.description),
      findings: summary.get(r.id)?.count ?? 0,
      updatedAt: summary.get(r.id)?.latest ?? null,
    })),
    nextCursor: rows.length > limit && page.length > 0 ? encodeTopicCursor(page[page.length - 1].slug) : null,
  };
}
