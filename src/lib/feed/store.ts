import "server-only";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import type { Database, Json } from "@/lib/supabase/database.types";
import { FindingBodySchema, FindingKindSchema, type Finding, type FindingBody, type FindingKind } from "./types";

/**
 * Storage of findings — what research has established about a subject.
 *
 * Findings are shared, public-content rows: they never contain anything about a customer.
 * The one rule this module enforces above all: **an idea is stored once**. Finding it again
 * confirms and refreshes the existing row instead of creating a near-copy, which is what keeps the
 * dashboard from repeating itself.
 */

type FindingRow = Database["intel"]["Tables"]["findings"]["Row"];

/** How long a finding stays current after it was last confirmed, in days. */
export const FINDING_VALID_DAYS: Record<FindingKind, number> = {
  standout_post: 7,
  emerging_topic: 5,
  trend: 14,
  pattern: 30,
  audience_voice: 14,
  debate: 7,
  opportunity: 10,
  creator_to_watch: 21,
};

/**
 * Findings about one specific post or moment age with it: however often they are confirmed, they
 * are retired this many days after they were first seen. Themes (trends, patterns) have no cap.
 */
const MAX_LIFE_DAYS: Partial<Record<FindingKind, number>> = {
  standout_post: 21,
  debate: 21,
  opportunity: 30,
};

export type FindingDraft = {
  kind: FindingKind;
  topicId: string;
  title: string;
  summary: string;
  body: FindingBody;
  evidenceLevel: "signal" | "demonstrated";
  independentCreators: number;
  score: number;
  /** Background agent that produced it. */
  lens: string;
  sourceRunId: string | null;
  /**
   * Stable identity of the idea: `post:<library post id>` for a standout, the handle for a creator,
   * `themeKey(name)` for themes. Themes are additionally matched by shared evidence and by name
   * similarity, because a model rarely words the same idea the same way twice.
   */
  noveltyKey: string;
  /** Library ids of the posts the finding rests on. */
  postIds: string[];
};

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "is", "it", "its", "of", "on", "or",
  "that", "the", "their", "this", "to", "vs", "was", "what", "when", "why", "with", "your", "you",
]);

/** The meaningful words of a title: lower-case, no punctuation, no filler words, crude singular. */
export function themeTokens(text: string): string[] {
  const words = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w))
    .map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
  return [...new Set(words)];
}

/** Order-independent identity of a theme name, e.g. "The rise of AI agents" → "theme:agent-ai-rise". */
export function themeKey(name: string): string {
  const tokens = themeTokens(name).sort();
  return `theme:${tokens.join("-").slice(0, 120) || "untitled"}`;
}

/** Share of the smaller word set that also appears in the other (0–1). */
export function titleSimilarity(a: string, b: string): number {
  const ta = new Set(themeTokens(a));
  const tb = new Set(themeTokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / Math.min(ta.size, tb.size);
}

/** Kinds whose identity is exact (a post, a creator) and must never be merged by resemblance. */
const EXACT_KINDS: ReadonlySet<FindingKind> = new Set<FindingKind>(["standout_post", "creator_to_watch"]);
const TITLE_MATCH = 0.75;
const MIN_TITLE_TOKENS = 2;

type Candidate = { id: string; novelty_key: string; title: string; status: string; evidence_level: string; first_seen_at: string; postIds: string[] };

/** Decide which existing finding (if any) a draft is the same idea as. Pure. */
export function matchExisting(
  draft: Pick<FindingDraft, "kind" | "noveltyKey" | "title" | "postIds">,
  candidates: Candidate[],
): Candidate | null {
  const exact = candidates.find((c) => c.novelty_key === draft.noveltyKey);
  if (exact) return exact;
  if (EXACT_KINDS.has(draft.kind)) return null;

  // Same evidence → same idea: at least two shared posts covering half of the smaller set.
  const mine = new Set(draft.postIds);
  let best: { candidate: Candidate; shared: number } | null = null;
  for (const c of candidates) {
    if (c.postIds.length === 0 || mine.size === 0) continue;
    const shared = c.postIds.filter((id) => mine.has(id)).length;
    const smaller = Math.min(c.postIds.length, mine.size);
    if (shared >= 2 && shared / smaller >= 0.5 && (!best || shared > best.shared)) best = { candidate: c, shared };
  }
  if (best) return best.candidate;

  // Same words → same idea.
  if (themeTokens(draft.title).length >= MIN_TITLE_TOKENS) {
    let top: { candidate: Candidate; similarity: number } | null = null;
    for (const c of candidates) {
      if (themeTokens(c.title).length < MIN_TITLE_TOKENS) continue;
      const similarity = titleSimilarity(draft.title, c.title);
      if (similarity >= TITLE_MATCH && (!top || similarity > top.similarity)) top = { candidate: c, similarity };
    }
    if (top) return top.candidate;
  }
  return null;
}

function asJsonObject(value: unknown): NonNullable<Json> {
  return JSON.parse(JSON.stringify(value)) as NonNullable<Json>;
}

function validUntil(kind: FindingKind, now: Date, firstSeenAt: Date): string {
  let until = now.getTime() + FINDING_VALID_DAYS[kind] * 86_400_000;
  const cap = MAX_LIFE_DAYS[kind];
  if (cap !== undefined) until = Math.min(until, firstSeenAt.getTime() + cap * 86_400_000);
  return new Date(until).toISOString();
}

export type UpsertResult = {
  id: string;
  /** True when this is a new idea; false when an existing finding was confirmed and refreshed. */
  created: boolean;
  /** True when the idea exists but an operator hid it; nothing was changed. */
  suppressed: boolean;
};

/**
 * Store a finding, or confirm the existing finding for the same idea.
 * Re-confirmation refreshes title, wording and evidence, moves `last_confirmed_at`, extends its
 * life and never lowers an evidence level that was already earned. Hidden findings stay hidden.
 */
export async function upsertFinding(draft: FindingDraft, now: Date): Promise<UpsertResult> {
  const body = FindingBodySchema.parse(draft.body);
  if (body.kind !== draft.kind) throw new Error(`finding body kind "${body.kind}" does not match "${draft.kind}"`);
  const postIds = [...new Set(draft.postIds)];
  const title = draft.title.trim().slice(0, 160);
  if (!title) throw new Error("a finding needs a title");

  // Candidates: every finding of this kind for the topic that was current recently.
  const since = new Date(now.getTime() - 45 * 86_400_000).toISOString();
  const rows = unwrapRows(
    await svc()
      .from("findings")
      .select("id, novelty_key, title, status, evidence_level, first_seen_at, finding_posts(post_id)")
      .eq("kind", draft.kind)
      .eq("topic_id", draft.topicId)
      .or(`last_confirmed_at.gte.${since},novelty_key.eq.${JSON.stringify(draft.noveltyKey)}`)
      .order("last_confirmed_at", { ascending: false })
      .limit(300),
    "load existing findings",
  );
  const candidates: Candidate[] = rows.map((r) => ({
    id: r.id,
    novelty_key: r.novelty_key,
    title: r.title,
    status: r.status,
    evidence_level: r.evidence_level,
    first_seen_at: r.first_seen_at,
    postIds: (r.finding_posts ?? []).map((p) => p.post_id),
  }));

  const existing = matchExisting({ kind: draft.kind, noveltyKey: draft.noveltyKey, title, postIds }, candidates);
  const shared = {
    title,
    summary: draft.summary.trim().slice(0, 1000),
    body: asJsonObject(body),
    independent_creators: Math.max(0, Math.round(draft.independentCreators)),
    evidence_count: postIds.length,
    score: Number.isFinite(draft.score) ? draft.score : 0,
    lens: draft.lens,
    source_run_id: draft.sourceRunId,
    last_confirmed_at: now.toISOString(),
  };

  if (existing) {
    if (existing.status === "hidden") return { id: existing.id, created: false, suppressed: true };
    const level = existing.evidence_level === "demonstrated" ? "demonstrated" : draft.evidenceLevel;
    unwrap(
      await svc()
        .from("findings")
        .update({
          ...shared,
          evidence_level: level,
          status: "active",
          valid_until: validUntil(draft.kind, now, new Date(existing.first_seen_at)),
        })
        .eq("id", existing.id)
        .neq("status", "hidden")
        .select("id"),
      "confirm finding",
    );
    await replaceFindingPosts(existing.id, postIds);
    return { id: existing.id, created: false, suppressed: false };
  }

  const inserted = await svc()
    .from("findings")
    .insert({
      ...shared,
      kind: draft.kind,
      topic_id: draft.topicId,
      novelty_key: draft.noveltyKey,
      evidence_level: draft.evidenceLevel,
      status: "active",
      first_seen_at: now.toISOString(),
      valid_until: validUntil(draft.kind, now, now),
    })
    .select("id")
    .single();

  // Another job stored the same idea a moment ago: confirm that row instead.
  if (inserted.error?.code === "23505") {
    const row = unwrapOne(
      await svc()
        .from("findings")
        .select("id, status")
        .eq("kind", draft.kind)
        .eq("topic_id", draft.topicId)
        .eq("novelty_key", draft.noveltyKey)
        .single(),
      "load concurrent finding",
    );
    return { id: row.id, created: false, suppressed: row.status === "hidden" };
  }
  const row = unwrapOne(inserted, "store finding");
  await replaceFindingPosts(row.id, postIds);
  return { id: row.id, created: true, suppressed: false };
}

async function replaceFindingPosts(findingId: string, postIds: string[]): Promise<void> {
  unwrap(await svc().from("finding_posts").delete().eq("finding_id", findingId).select("post_id"), "clear finding evidence");
  if (postIds.length === 0) return;
  unwrap(
    await svc()
      .from("finding_posts")
      .upsert(
        postIds.map((postId) => ({ finding_id: findingId, post_id: postId, role: "evidence" })),
        { onConflict: "finding_id,post_id", ignoreDuplicates: true },
      )
      .select("post_id"),
    "store finding evidence",
  );
}

/* ------------------------------------------------------------------------------------------------
 * Reading
 * ---------------------------------------------------------------------------------------------- */

type TopicRef = { id: string; slug: string; name: string; status?: string; is_public?: boolean };

export function rowToFinding(row: FindingRow, topic: TopicRef | null): Finding | null {
  const kind = FindingKindSchema.safeParse(row.kind);
  const body = FindingBodySchema.safeParse(row.body);
  if (!kind.success || !body.success) return null; // unreadable rows are never shown
  return {
    id: row.id,
    kind: kind.data,
    topic: topic ? { id: topic.id, slug: topic.slug, name: topic.name } : null,
    title: row.title,
    summary: row.summary,
    body: body.data,
    evidenceLevel: row.evidence_level === "demonstrated" ? "demonstrated" : "signal",
    independentCreators: row.independent_creators,
    evidenceCount: row.evidence_count,
    score: Number(row.score) || 0,
    firstSeenAt: row.first_seen_at,
    lastConfirmedAt: row.last_confirmed_at,
  };
}

export type FindingFilter = {
  /** Restrict to these topics. Omit for every topic. */
  topicIds?: string[];
  kinds?: FindingKind[];
  /** Only findings confirmed at or after this time. */
  confirmedSince?: Date;
  /** Only findings first seen at or after this time. */
  firstSeenSince?: Date;
  /** Only findings whose topic has a public page. */
  publicTopicsOnly?: boolean;
  /** Leave these out (for example findings the customer dismissed). */
  excludeIds?: string[];
  order?: "score" | "recent";
  limit: number;
  offset?: number;
};

/** Current findings (active and not past their validity), newest or strongest first. */
export async function listFindings(filter: FindingFilter, now: Date): Promise<Finding[]> {
  if (filter.topicIds && filter.topicIds.length === 0) return [];
  const limit = Math.min(Math.max(filter.limit, 1), 200);
  const offset = Math.max(filter.offset ?? 0, 0);

  let query = svc()
    .from("findings")
    .select(filter.publicTopicsOnly ? "*, topics!inner(id, slug, name, status, is_public)" : "*, topics(id, slug, name, status, is_public)")
    .eq("status", "active")
    .or(`valid_until.is.null,valid_until.gt.${now.toISOString()}`);
  if (filter.topicIds) query = query.in("topic_id", filter.topicIds);
  if (filter.kinds?.length) query = query.in("kind", filter.kinds);
  if (filter.confirmedSince) query = query.gte("last_confirmed_at", filter.confirmedSince.toISOString());
  if (filter.firstSeenSince) query = query.gte("first_seen_at", filter.firstSeenSince.toISOString());
  if (filter.publicTopicsOnly) query = query.eq("topics.is_public", true).eq("topics.status", "active");
  if (filter.excludeIds?.length) query = query.not("id", "in", `(${filter.excludeIds.join(",")})`);
  query =
    filter.order === "recent"
      ? query.order("last_confirmed_at", { ascending: false }).order("id", { ascending: true })
      : query.order("score", { ascending: false }).order("last_confirmed_at", { ascending: false }).order("id", { ascending: true });

  const rows = unwrapRows(await query.range(offset, offset + limit - 1), "list findings");
  const out: Finding[] = [];
  for (const row of rows) {
    const { topics, ...finding } = row as FindingRow & { topics: TopicRef | null };
    const mapped = rowToFinding(finding, topics);
    if (mapped) out.push(mapped);
  }
  return out;
}

/** Findings by id, whatever their age — but never hidden ones. */
export async function getFindings(ids: string[]): Promise<Finding[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const rows = unwrapRows(
    await svc().from("findings").select("*, topics(id, slug, name, status, is_public)").in("id", unique).neq("status", "hidden"),
    "load findings",
  );
  const out: Finding[] = [];
  for (const row of rows) {
    const { topics, ...finding } = row as FindingRow & { topics: TopicRef | null };
    const mapped = rowToFinding(finding, topics);
    if (mapped) out.push(mapped);
  }
  return out;
}

export async function getFinding(id: string): Promise<Finding | null> {
  return (await getFindings([id]))[0] ?? null;
}

/** Retire findings that were not confirmed within their validity. Returns how many. */
export async function expireFindings(now: Date): Promise<number> {
  const rows = unwrapRows(
    await svc().from("findings").update({ status: "expired" }).eq("status", "active").lt("valid_until", now.toISOString()).select("id"),
    "expire findings",
  );
  return rows.length;
}

/** Operator control: hide a finding everywhere (it will not come back when rediscovered), or restore it. */
export async function setFindingHidden(id: string, hidden: boolean): Promise<void> {
  unwrap(
    await svc().from("findings").update({ status: hidden ? "hidden" : "active" }).eq("id", id).select("id"),
    "change finding visibility",
  );
}

/** How many current findings each topic has (used to tell "ready" topics from ones still warming up). */
export async function countFindingsByTopic(topicIds: string[], now: Date): Promise<Map<string, number>> {
  // One exact count per topic: reading the rows and tallying them is cut off by the API's row cap
  // of 1,000, which would make busy topics look empty.
  const out = new Map<string, number>();
  const ids = [...new Set(topicIds)];
  const at = now.toISOString();
  for (let i = 0; i < ids.length; i += 6) {
    const counted = await Promise.all(
      ids.slice(i, i + 6).map(async (id) => {
        const result = await svc()
          .from("findings")
          .select("id", { count: "exact", head: true })
          .eq("topic_id", id)
          .eq("status", "active")
          .or(`valid_until.is.null,valid_until.gt.${at}`);
        unwrap(result, "count findings by topic");
        return [id, result.count ?? 0] as const;
      }),
    );
    for (const [id, count] of counted) if (count > 0) out.set(id, count);
  }
  return out;
}
