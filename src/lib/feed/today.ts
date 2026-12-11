import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { isUuid, listUserTopics } from "@/lib/corpus";
import { unwrapRows } from "@/lib/supabase/service";
import { applyState, currentDismissedIds, currentFindingIds, loadFindingState } from "./state";
import { FINDING_VALID_DAYS, listFindings } from "./store";
import { topicStatuses, type TopicProgress } from "./topics";
import { DailyBriefContentSchema, type DailyBriefContent, type Finding, type FindingKind, type TodayView } from "./types";

/**
 * The Intelligence dashboard ("What should I know and create today?") for one customer.
 *
 * Consistency rule: nothing here classes, measures or re-ranks posts. Findings carry evidence
 * that was frozen under the one qualification engine when they were written; this module only
 * chooses which findings to show and in what order.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/* ------------------------------------------------------------------------------------------------
 * Groups, caps and ordering (pure)
 * ---------------------------------------------------------------------------------------------- */

export type FeedGroup = "standouts" | "momentum" | "patterns" | "voices" | "opportunities" | "creators";
export type FindingGroups = Pick<TodayView, FeedGroup>;

export const FEED_GROUPS: readonly FeedGroup[] = ["standouts", "momentum", "patterns", "voices", "opportunities", "creators"];

export const GROUP_KINDS: Record<FeedGroup, readonly FindingKind[]> = {
  standouts: ["standout_post"],
  momentum: ["emerging_topic", "trend"],
  patterns: ["pattern"],
  voices: ["audience_voice", "debate"],
  opportunities: ["opportunity"],
  creators: ["creator_to_watch"],
};

/** Items shown per group at most. */
export const GROUP_CAPS: Record<FeedGroup, number> = { standouts: 6, momentum: 6, patterns: 5, voices: 6, opportunities: 5, creators: 4 };

/** Findings considered per group (they add up to the 150 findings loaded for one dashboard). */
const GROUP_CANDIDATES: Record<FeedGroup, number> = { standouts: 30, momentum: 30, patterns: 20, voices: 30, opportunities: 20, creators: 20 };
export const CANDIDATE_LIMIT = Object.values(GROUP_CANDIDATES).reduce((a, b) => a + b, 0);

/** Within one group, at most this many items per topic until every topic with items is represented. */
export const MAX_PER_TOPIC = 2;
/** At most this many standouts by the same creator. */
export const MAX_STANDOUTS_PER_CREATOR = 2;
/** A finding keeps its full weight for this long after it was last confirmed. */
export const FULL_WEIGHT_MS = 24 * HOUR_MS;
/** Dismissed findings passed to the database to leave out (more are filtered after loading). */
const MAX_EXCLUDED_IN_QUERY = 150;

const KIND_GROUP: Record<FindingKind, FeedGroup> = {
  standout_post: "standouts",
  emerging_topic: "momentum",
  trend: "momentum",
  pattern: "patterns",
  audience_voice: "voices",
  debate: "voices",
  opportunity: "opportunities",
  creator_to_watch: "creators",
};

export function groupOfKind(kind: FindingKind): FeedGroup {
  return KIND_GROUP[kind];
}

function time(value: string): number {
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

/**
 * How much of its score a finding keeps for its freshness: full weight for the first 24 hours
 * after it was last confirmed, then falling evenly to half by the end of its kind's validity
 * period, and half from then on. Pure.
 */
export function freshnessWeight(finding: Pick<Finding, "kind" | "lastConfirmedAt">, now: Date): number {
  const age = now.getTime() - time(finding.lastConfirmedAt);
  if (age <= FULL_WEIGHT_MS) return 1;
  const validity = FINDING_VALID_DAYS[finding.kind] * DAY_MS;
  if (validity <= FULL_WEIGHT_MS || age >= validity) return 0.5;
  return 1 - (0.5 * (age - FULL_WEIGHT_MS)) / (validity - FULL_WEIGHT_MS);
}

/** Score weighted by freshness. Pure. */
export function feedWeight(finding: Pick<Finding, "kind" | "lastConfirmedAt" | "score">, now: Date): number {
  const score = Number.isFinite(finding.score) ? Math.max(0, finding.score) : 0;
  return score * freshnessWeight(finding, now);
}

/**
 * The order inside a group: unseen before seen; then score weighted by freshness; ties by the
 * most recent confirmation (then by id, so the order is stable). Pure.
 */
export function compareForFeed(now: Date): (a: Finding, b: Finding) => number {
  const weights = new Map<string, number>();
  const weightOf = (f: Finding): number => {
    let w = weights.get(f.id);
    if (w === undefined) {
      w = feedWeight(f, now);
      weights.set(f.id, w);
    }
    return w;
  };
  return (a, b) =>
    Number(a.seen === true) - Number(b.seen === true) ||
    weightOf(b) - weightOf(a) ||
    time(b.lastConfirmedAt) - time(a.lastConfirmedAt) ||
    a.id.localeCompare(b.id);
}

/** The thing a finding is about, when two findings can be about the same thing (one post, one creator). */
function identityOf(finding: Finding): string | null {
  const body = finding.body;
  if (body.kind === "standout_post") {
    const post = body.evidence[0];
    return post ? `post:${post.platform_post_id || post.post_id}` : null;
  }
  if (body.kind === "creator_to_watch") return `creator:${body.handle.replace(/^@/, "").toLowerCase()}`;
  return null;
}

/** The creator of a standout's post. */
function standoutCreator(finding: Finding): string | null {
  const body = finding.body;
  if (body.kind !== "standout_post") return null;
  const handle = body.evidence[0]?.handle;
  return handle ? handle.replace(/^@/, "").toLowerCase() : null;
}

function topicKey(finding: Finding): string {
  return finding.topic?.id ?? "";
}

export type ArrangeOptions = {
  /** Items to keep at most. */
  cap: number;
  now: Date;
  /** Per-topic limit while some topic with items is not represented yet (default MAX_PER_TOPIC). */
  perTopic?: number;
  /** Hard per-creator limit for standouts (null: none). */
  perCreator?: number | null;
};

/**
 * Choose and order one group's items. Pure.
 *  1. Order everything (unseen first, then weighted score, then recency).
 *  2. Leave out repeats of the same post or the same creator-to-watch (first one wins).
 *  3. Take items in that order: at most `perTopic` per topic until every topic that still has an
 *     eligible item is represented, after which the per-topic limit lifts; at most `perCreator`
 *     standouts by one creator, always; at most `cap` items.
 *  4. Return the chosen items in the order of step 1.
 */
export function arrangeFindings(findings: readonly Finding[], opts: ArrangeOptions): Finding[] {
  const cap = Math.max(0, Math.floor(opts.cap));
  if (cap === 0 || findings.length === 0) return [];
  const perTopic = Math.max(1, opts.perTopic ?? MAX_PER_TOPIC);
  const perCreator = opts.perCreator ?? null;
  const compare = compareForFeed(opts.now);

  const ids = new Set<string>();
  const identities = new Set<string>();
  const ordered: Finding[] = [];
  for (const finding of [...findings].sort(compare)) {
    if (ids.has(finding.id)) continue;
    const identity = identityOf(finding);
    if (identity && identities.has(identity)) continue;
    ids.add(finding.id);
    if (identity) identities.add(identity);
    ordered.push(finding);
  }

  const byTopic = new Map<string, number>();
  const byCreator = new Map<string, number>();
  const creatorAllows = (f: Finding): boolean => {
    if (perCreator === null) return true;
    const creator = standoutCreator(f);
    return creator === null || (byCreator.get(creator) ?? 0) < perCreator;
  };

  const chosen: Finding[] = [];
  let remaining = ordered;
  while (chosen.length < cap && remaining.length > 0) {
    // Topics still waiting for their first item (that the creator limit would allow).
    const waiting = new Set<string>();
    for (const f of remaining) if (!byTopic.has(topicKey(f)) && creatorAllows(f)) waiting.add(topicKey(f));
    const limitTopics = waiting.size > 0;
    const index = remaining.findIndex((f) => creatorAllows(f) && (!limitTopics || (byTopic.get(topicKey(f)) ?? 0) < perTopic));
    if (index < 0) break;
    const pick = remaining[index];
    chosen.push(pick);
    byTopic.set(topicKey(pick), (byTopic.get(topicKey(pick)) ?? 0) + 1);
    const creator = standoutCreator(pick);
    if (creator !== null) byCreator.set(creator, (byCreator.get(creator) ?? 0) + 1);
    remaining = remaining.filter((_, i) => i !== index);
  }
  return chosen.sort(compare);
}

/** Split findings into the six dashboard groups, each chosen and ordered by `arrangeFindings`. Pure. */
export function arrangeGroups(findings: readonly Finding[], now: Date): FindingGroups {
  const buckets: Record<FeedGroup, Finding[]> = { standouts: [], momentum: [], patterns: [], voices: [], opportunities: [], creators: [] };
  for (const finding of findings) buckets[groupOfKind(finding.kind)].push(finding);
  const arrange = (group: FeedGroup): Finding[] =>
    arrangeFindings(buckets[group], {
      cap: GROUP_CAPS[group],
      now,
      perTopic: MAX_PER_TOPIC,
      perCreator: group === "standouts" ? MAX_STANDOUTS_PER_CREATOR : null,
    });
  return {
    standouts: arrange("standouts"),
    momentum: arrange("momentum"),
    patterns: arrange("patterns"),
    voices: arrange("voices"),
    opportunities: arrange("opportunities"),
    creators: arrange("creators"),
  };
}

/** When the newest finding among these was confirmed (the original timestamp), or null. Pure. */
export function newestConfirmation(groups: FindingGroups): string | null {
  let best: { at: number; value: string } | null = null;
  for (const group of FEED_GROUPS) {
    for (const finding of groups[group]) {
      const at = time(finding.lastConfirmedAt);
      if (at > 0 && (!best || at > best.at)) best = { at, value: finding.lastConfirmedAt };
    }
  }
  return best?.value ?? null;
}

/* ------------------------------------------------------------------------------------------------
 * The briefing (pure parts)
 * ---------------------------------------------------------------------------------------------- */

/** Days back (before today, UTC) a ready briefing is still shown when today's is not ready. */
export const BRIEF_FALLBACK_DAYS = 2;

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Every finding a briefing points at. Pure. */
export function briefFindingIds(content: DailyBriefContent): string[] {
  const ids = new Set<string>();
  for (const line of content.know) ids.add(line.finding_id);
  for (const idea of content.create) for (const id of idea.finding_ids) ids.add(id);
  return [...ids];
}

/**
 * Keep only what a briefing says about findings the customer may still see: "know" lines about
 * a finding that is gone (expired, hidden) or dismissed are dropped; ideas keep only their
 * remaining findings and are dropped when none is left. Null when nothing is left to show. Pure.
 */
export function filterBrief(content: DailyBriefContent, keep: (findingId: string) => boolean): DailyBriefContent | null {
  const know = content.know.filter((line) => keep(line.finding_id));
  const create = content.create
    .map((idea) => ({ ...idea, finding_ids: idea.finding_ids.filter((id) => keep(id)) }))
    .filter((idea) => idea.finding_ids.length > 0);
  if (know.length === 0 && create.length === 0) return null;
  return { headline: content.headline, know, create };
}

/* ------------------------------------------------------------------------------------------------
 * Loading
 * ---------------------------------------------------------------------------------------------- */

export type CandidateScope = {
  /** Only these topics; omit for the whole library. */
  topicIds?: readonly string[];
  /** Only topics with a public page. */
  publicTopicsOnly?: boolean;
  /** Findings to leave out (for example the customer's dismissals). */
  excludeIds?: readonly string[];
  /**
   * How candidates are chosen per group: strongest, and (with "recent") also the most recently
   * confirmed, so new findings are considered even when older ones score higher.
   */
  orders: readonly ("score" | "recent")[];
};

/**
 * Current findings worth considering for a dashboard-shaped view: per group, the strongest (and
 * optionally the most recently confirmed), at most CANDIDATE_LIMIT in all. Loading per group keeps
 * one kind of finding from crowding out the others.
 */
export async function loadGroupCandidates(scope: CandidateScope, now: Date): Promise<Finding[]> {
  if (scope.topicIds && scope.topicIds.length === 0) return [];
  const orders = scope.orders.length > 0 ? [...new Set(scope.orders)] : (["score"] as const);
  const excludeIds = (scope.excludeIds ?? []).filter(isUuid).slice(0, MAX_EXCLUDED_IN_QUERY);
  const excluded = new Set(scope.excludeIds ?? []);
  const lists = await Promise.all(
    FEED_GROUPS.flatMap((group) =>
      orders.map((order) =>
        listFindings(
          {
            topicIds: scope.topicIds ? [...scope.topicIds] : undefined,
            kinds: [...GROUP_KINDS[group]],
            publicTopicsOnly: scope.publicTopicsOnly,
            excludeIds: excludeIds.length > 0 ? excludeIds : undefined,
            order,
            limit: Math.max(1, Math.floor(GROUP_CANDIDATES[group] / orders.length)),
          },
          now,
        ),
      ),
    ),
  );
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const list of lists) {
    for (const finding of list) {
      if (seen.has(finding.id) || excluded.has(finding.id)) continue;
      seen.add(finding.id);
      out.push(finding);
    }
  }
  return out;
}

/**
 * The customer's briefing: today's ready one (UTC), else the latest ready one of the previous
 * BRIEF_FALLBACK_DAYS days, else null; with references to findings that are gone or dismissed
 * removed (see filterBrief). Only this customer's rows are read. Dismissals are read for exactly
 * the findings the briefing names: a briefing can name findings on a topic the customer has
 * stopped following, which a list of dismissals on followed topics would not cover.
 */
async function loadBrief(actor: Actor, now: Date): Promise<TodayView["brief"]> {
  const today = utcDay(now);
  const earliest = utcDay(new Date(now.getTime() - BRIEF_FALLBACK_DAYS * DAY_MS));
  const rows = unwrapRows(
    await actor.db
      .from("daily_briefs")
      .select("brief_date, content")
      .eq("user_id", actor.userId)
      .eq("status", "ready")
      .gte("brief_date", earliest)
      .lte("brief_date", today)
      .order("brief_date", { ascending: false })
      .limit(BRIEF_FALLBACK_DAYS + 1),
    "load briefing",
  );
  for (const row of rows) {
    const parsed = DailyBriefContentSchema.safeParse(row.content);
    if (!parsed.success) continue; // an unreadable briefing is never shown; an older one may be
    const referenced = briefFindingIds(parsed.data).filter(isUuid);
    const [current, states] = await Promise.all([currentFindingIds(referenced, now), loadFindingState(actor, referenced)]);
    const content = filterBrief(parsed.data, (id) => current.has(id) && states.get(id)?.dismissed !== true);
    return content ? { date: row.brief_date, content } : null;
  }
  return null;
}

/**
 * Everything the Intelligence dashboard shows one customer. Read-only.
 *
 * A customer who follows no topic sees the strongest current findings across the library
 * (topics: [] tells the page to label them "popular right now").
 */
export async function getToday(actor: Actor, opts: { now?: Date } = {}): Promise<TodayView> {
  const now = opts.now ?? new Date();
  const followed = await listUserTopics(actor.userId);
  const topicIds = followed.map((t) => t.id);
  const personal = topicIds.length > 0;

  const [progress, dismissedList] = await Promise.all([
    personal ? topicStatuses(topicIds, now) : Promise.resolve(new Map<string, TopicProgress>()),
    currentDismissedIds(actor, now, personal ? { topicIds } : {}),
  ]);
  const [candidates, brief] = await Promise.all([
    loadGroupCandidates({ topicIds: personal ? topicIds : undefined, excludeIds: dismissedList, orders: personal ? ["score", "recent"] : ["score"] }, now),
    loadBrief(actor, now),
  ]);
  const states = await loadFindingState(
    actor,
    candidates.map((f) => f.id),
  );
  const groups = arrangeGroups(applyState(candidates, states, now, { dropDismissed: true }), now);

  const topics: TodayView["topics"] = followed.map((t) => ({ id: t.id, slug: t.slug, name: t.name, status: progress.get(t.id)?.status ?? "queued" }));
  const warmingUp = topics.length > 0 && !topics.some((t) => t.status === "ready") && topics.some((t) => t.status === "researching" || t.status === "queued");

  return { topics, brief, ...groups, warmingUp, freshAsOf: newestConfirmation(groups) };
}
