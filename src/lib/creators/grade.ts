/**
 * The measured core of a creator report: statistics from stored observations, the grade, and
 * the rules that keep the written assessment honest.
 *
 * Every number here is computed from what was observed — or is null. Nothing is estimated,
 * interpolated or filled in. The class of every post comes from the shared qualification engine
 * (its assessment is an input here); this module never classes a post itself.
 *
 * Pure and deterministic: no I/O, no clock (the caller passes `now`).
 */
import { engagementOf } from "@/lib/intel/baseline";
import { isProvenExample } from "@/lib/intel/qualify";
import { median } from "@/lib/intel/stats";
import type { Assessment, BaselineReliability, MediaType, Metrics, PostType } from "@/lib/intel/types";
import { addStatsSupport, removeUnsupported, supportFromEvidence, type FigureSupport } from "@/lib/research/figures";
import type { EvidenceItem } from "@/lib/research/types";
import type { GradeDraft } from "@/lib/xai/types";
import {
  CreatorAssessmentSchema,
  PUBLIC_DATA_LIMITATION,
  type CreatorAssessment,
  type CreatorReport,
  type CreatorStats,
  type Dimension,
  type DimensionKey,
  type FollowerChange,
  type GradeLetter,
  type PublicGradeSummary,
} from "./types";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/* ------------------------------------------------------------------------------------------------
 * Inputs
 * ---------------------------------------------------------------------------------------------- */

/** One stored post of the account, with the engine's current assessment of it. */
export type GradePost = {
  id: string;
  /** Publication time (decoded from the post id). */
  postedAt: Date;
  /** When the numbers below were observed; null when nothing was. */
  observedAt: Date | null;
  postType: PostType;
  mediaType: MediaType;
  metrics: Metrics;
  assessment: Pick<Assessment, "classification" | "flags"> | null;
};

/** One real, timestamped follower count. */
export type FollowerObservation = { observedAt: Date; followers: number };

/** The account's stored baseline, as far as the report needs it. */
export type UsualInput = {
  reliability: BaselineReliability;
  sampleSize: number;
  medianViews: number | null;
  windowDays: number;
  computedAt: Date;
};

export type StatsInput = {
  posts: readonly GradePost[];
  followers: number | null;
  followersObservedAt: Date | null;
  followerHistory: readonly FollowerObservation[];
  baseline: UsualInput | null;
  /** Look-back window in days (the qualification baseline window). */
  windowDays: number;
  /** A post observed younger than this is still gaining views: it is left out of the "usual" figures. */
  settleHours: number;
  now: Date;
};

/** Post types that are compared with one another (replies and reposts behave differently). */
const COMPARABLE: ReadonlySet<PostType> = new Set<PostType>(["original", "quote", "unknown"]);

/** Posting rhythm is read from this many of the most recent original posts. */
export const RHYTHM_SAMPLE = 20;
/** Posting rhythm needs at least this many original posts. */
export const RHYTHM_MIN_POSTS = 3;
/** Consistency needs at least this many settled posts. */
export const CONSISTENCY_MIN_POSTS = 5;
/** Two follower observations must be at least this far apart before a change is reported. */
export const FOLLOWER_CHANGE_MIN_HOURS = 24;
export const FOLLOWER_CHANGE_NOTE = "Follower growth needs a second look on a later day.";

function knownCount(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function timeOf(date: Date | null | undefined): number | null {
  if (!(date instanceof Date)) return null;
  const t = date.getTime();
  return Number.isFinite(t) ? t : null;
}

function roundTo(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/* ------------------------------------------------------------------------------------------------
 * Statistics
 * ---------------------------------------------------------------------------------------------- */

/**
 * Follower change between two real observations at least a day apart: the latest one, and the
 * oldest one inside the window (or, when every earlier observation is older than the window, the
 * most recent of those). Null — with the reason — when no such pair exists. Never interpolated.
 */
export function measureFollowerChange(history: readonly FollowerObservation[], windowDays: number): { change: FollowerChange | null; note: string | null } {
  const points = history
    .map((p) => ({ t: timeOf(p.observedAt), followers: knownCount(p.followers) }))
    .filter((p): p is { t: number; followers: number } => p.t !== null && p.followers !== null)
    .sort((a, b) => a.t - b.t);
  if (points.length < 2) return { change: null, note: FOLLOWER_CHANGE_NOTE };
  const latest = points[points.length - 1];
  const earlier = points.filter((p) => latest.t - p.t >= FOLLOWER_CHANGE_MIN_HOURS * HOUR_MS);
  if (earlier.length === 0) return { change: null, note: FOLLOWER_CHANGE_NOTE };
  const inWindow = earlier.filter((p) => latest.t - p.t <= windowDays * DAY_MS);
  const from = inWindow.length > 0 ? inWindow[0] : earlier[earlier.length - 1];
  return {
    change: {
      from_followers: Math.round(from.followers),
      to_followers: Math.round(latest.followers),
      change: Math.round(latest.followers - from.followers),
      from: new Date(from.t).toISOString(),
      to: new Date(latest.t).toISOString(),
      days: roundTo((latest.t - from.t) / DAY_MS, 1),
    },
    note: null,
  };
}

/**
 * Everything the report measures, from the account's stored posts and follower observations.
 *
 *   posts_read            posts published inside the window (any type)
 *   posts_measured        original/quote posts inside the window with an observed view count
 *   posts_settled         measured posts observed at least `settleHours` after publication
 *   median_views          median views of the settled posts
 *   best_views            highest views among measured posts
 *   median_engagement_rate median of interactions ÷ views over settled posts
 *   breakout / high performer / emerging counts — classes from the qualification engine, over
 *                         measured posts; high performers count only when they are proven
 *                         examples (not merely the account's usual result)
 *   posts_per_week        the most recent (up to 20) original posts: count ÷ days from the oldest
 *                         of them until now × 7 (at least 3 posts)
 *   consistency           share of settled posts within half to double the median (at least 5)
 *   follower_change       only between two real observations at least a day apart
 *   reach_per_follower    median views ÷ followers, when both are known
 *   top_formats           media types of the proven posts
 */
export function computeCreatorStats(input: StatsInput): CreatorStats {
  const nowMs = input.now.getTime();
  const windowStart = nowMs - input.windowDays * DAY_MS;
  const settleMs = Math.max(input.settleHours, 0) * HOUR_MS;

  const inWindow = input.posts.filter((p) => {
    const t = timeOf(p.postedAt);
    return t !== null && t >= windowStart && t <= nowMs;
  });
  const comparable = inWindow.filter((p) => COMPARABLE.has(p.postType));
  const measured = comparable.filter((p) => knownCount(p.metrics.views) !== null && timeOf(p.observedAt) !== null);
  const settled = measured.filter((p) => (timeOf(p.observedAt) as number) - (timeOf(p.postedAt) as number) >= settleMs);

  const viewsOf = (p: GradePost): number => knownCount(p.metrics.views) as number;
  const settledViews = settled.map(viewsOf);
  const medianViewsRaw = median(settledViews);
  const medianViews = medianViewsRaw === null ? null : roundTo(medianViewsRaw, 1);
  const bestViews = measured.length > 0 ? Math.max(...measured.map(viewsOf)) : null;

  const rates: number[] = [];
  for (const p of settled) {
    const views = viewsOf(p);
    const engagement = engagementOf(p.metrics);
    if (views > 0 && engagement !== null) rates.push(engagement / views);
  }
  const rateRaw = median(rates);

  let breakouts = 0;
  let highPerformers = 0;
  let emerging = 0;
  const formats = new Map<string, number>();
  for (const p of measured) {
    const a = p.assessment;
    if (!a) continue;
    if (a.classification === "verified_outlier") breakouts++;
    else if (a.classification === "high_performer" && isProvenExample(a)) highPerformers++;
    else if (a.classification === "emerging") emerging++;
    if (isProvenExample(a)) formats.set(p.mediaType, (formats.get(p.mediaType) ?? 0) + 1);
  }

  const originals = inWindow
    .filter((p) => p.postType === "original")
    .map((p) => timeOf(p.postedAt) as number)
    .sort((a, b) => b - a)
    .slice(0, RHYTHM_SAMPLE);
  let postsPerWeek: number | null = null;
  if (originals.length >= RHYTHM_MIN_POSTS) {
    const oldest = originals[originals.length - 1];
    const spanDays = Math.max((nowMs - oldest) / DAY_MS, 1);
    postsPerWeek = roundTo((originals.length / spanDays) * 7, 2);
  }

  let consistency: number | null = null;
  if (settled.length >= CONSISTENCY_MIN_POSTS && medianViewsRaw !== null && medianViewsRaw > 0) {
    const within = settledViews.filter((v) => v >= medianViewsRaw / 2 && v <= medianViewsRaw * 2).length;
    consistency = roundTo(within / settled.length, 4);
  }

  const followers = knownCount(input.followers);
  const followerCount = followers === null ? null : Math.round(followers);
  const { change, note } = measureFollowerChange(input.followerHistory, input.windowDays);
  const reachPerFollower = medianViews !== null && followerCount !== null && followerCount > 0 ? roundTo(medianViews / followerCount, 4) : null;

  const observedFollowers = timeOf(input.followersObservedAt);
  const usual = input.baseline;
  const usualComputed = usual ? timeOf(usual.computedAt) : null;

  return {
    window_days: Math.max(1, Math.round(input.windowDays)),
    posts_read: inWindow.length,
    posts_measured: measured.length,
    posts_settled: settled.length,
    posts_without_views: inWindow.filter((p) => knownCount(p.metrics.views) === null).length,
    originals_share: inWindow.length > 0 ? roundTo(inWindow.filter((p) => p.postType === "original").length / inWindow.length, 4) : null,
    median_views: medianViews,
    best_views: bestViews,
    median_engagement_rate: rateRaw === null ? null : roundTo(rateRaw, 4),
    breakout_count: breakouts,
    high_performer_count: highPerformers,
    emerging_count: emerging,
    posts_per_week: postsPerWeek,
    consistency,
    follower_count: followerCount,
    followers_observed_at: followerCount !== null && observedFollowers !== null ? new Date(observedFollowers).toISOString() : null,
    follower_change: change,
    follower_change_note: note,
    reach_per_follower: reachPerFollower,
    top_formats: [...formats.entries()].map(([media_type, count]) => ({ media_type, count })).sort((a, b) => b.count - a.count || a.media_type.localeCompare(b.media_type)),
    usual:
      usual && usualComputed !== null
        ? {
            reliability: usual.reliability,
            sample_size: Math.max(0, Math.round(usual.sampleSize)),
            median_views: knownCount(usual.medianViews),
            window_days: Math.max(1, Math.round(usual.windowDays)),
            computed_at: new Date(usualComputed).toISOString(),
          }
        : null,
  };
}

/* ------------------------------------------------------------------------------------------------
 * The grade
 *
 * Five dimensions, each scored 0–100 only when its inputs were measured:
 *
 *   standouts   (weight 0.30)  (breakouts + ½ × proven high performers) ÷ measured posts;
 *                              full marks at a rate of 0.2. Needs a reliable account baseline
 *                              (without one no post can be a breakout, so the rate would be unfair).
 *   reach       (weight 0.25)  median views ÷ followers, on a log scale: 0.01 → 0, 0.1 → 50, 1 → 100.
 *                              Follower count only ever appears as a DIVISOR: a bigger audience with
 *                              the same views scores lower, never higher.
 *   interaction (weight 0.20)  median interactions ÷ views, log scale: 0.2% → 0, 1% → 50, 5% → 100.
 *   consistency (weight 0.15)  share of settled posts between half and double the median, × 100.
 *   rhythm      (weight 0.10)  original posts per week p: 100 × log2(1 + p) ÷ 3 (7 a week → 100).
 *
 * Score = Σ weight × score ÷ Σ weight over the dimensions that could be measured (weights are
 * re-normalised). Every dimension score is non-decreasing in its input and the weights are fixed,
 * so the score is monotonic: more breakouts, more reach for the same audience, more interaction,
 * steadier results or a steadier rhythm never lower it.
 *
 * No grade (score null) when fewer than 3 dimensions could be measured or fewer than
 * `minSample` posts were measured; the report then shows everything that is known without one.
 * Letters: A ≥ 75, B ≥ 55, C ≥ 35, otherwise D.
 * ---------------------------------------------------------------------------------------------- */

export const DIMENSION_SPECS: ReadonlyArray<{ key: DimensionKey; label: string; weight: number }> = [
  { key: "standouts", label: "Standout posts", weight: 0.3 },
  { key: "reach", label: "Reach for account size", weight: 0.25 },
  { key: "interaction", label: "Interaction rate", weight: 0.2 },
  { key: "consistency", label: "Consistency", weight: 0.15 },
  { key: "rhythm", label: "Posting rhythm", weight: 0.1 },
];

/** A grade needs at least this many measured dimensions. */
export const MIN_DIMENSIONS = 3;
/** Standout rate that earns full marks. */
export const STANDOUT_FULL_RATE = 0.2;

export const GRADE_BANDS: ReadonlyArray<{ grade: GradeLetter; min: number }> = [
  { grade: "A", min: 75 },
  { grade: "B", min: 55 },
  { grade: "C", min: 35 },
  { grade: "D", min: 0 },
];

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

/** Position of `value` between `low` and `high` on a log scale, 0–1. Non-positive values score 0. */
function logScale(value: number, low: number, high: number): number {
  if (!(value > 0)) return 0;
  return clamp01((Math.log10(value) - Math.log10(low)) / (Math.log10(high) - Math.log10(low)));
}

export function standoutRate(stats: Pick<CreatorStats, "breakout_count" | "high_performer_count" | "posts_measured">): number | null {
  if (stats.posts_measured <= 0) return null;
  return (stats.breakout_count + 0.5 * stats.high_performer_count) / stats.posts_measured;
}

export function standoutScore(rate: number): number {
  return 100 * clamp01(rate / STANDOUT_FULL_RATE);
}

export function reachScore(reachPerFollower: number): number {
  return 100 * logScale(reachPerFollower, 0.01, 1);
}

export function interactionScore(rate: number): number {
  return 100 * logScale(rate, 0.002, 0.05);
}

export function consistencyScore(share: number): number {
  return 100 * clamp01(share);
}

export function rhythmScore(postsPerWeek: number): number {
  if (!(postsPerWeek > 0)) return 0;
  return 100 * clamp01(Math.log2(1 + postsPerWeek) / 3);
}

export function letterFor(score: number): GradeLetter {
  for (const band of GRADE_BANDS) if (score >= band.min) return band.grade;
  return "D";
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function formatRatio(r: number): string {
  const digits = r < 0.1 ? 2 : r < 10 ? 1 : 0;
  return `${roundTo(r, digits)}×`;
}

function formatPercent(share: number): string {
  const pct = share * 100;
  return `${roundTo(pct, pct < 10 ? 1 : 0)}%`;
}

/** Every dimension, measured or not, with a plain explanation. */
export function scoreDimensions(stats: CreatorStats): Dimension[] {
  return DIMENSION_SPECS.map((spec): Dimension => {
    const base = { key: spec.key, label: spec.label, weight: spec.weight };
    switch (spec.key) {
      case "standouts": {
        const rate = standoutRate(stats);
        if (rate === null) return { ...base, measured: false, value: null, score: null, explanation: "Not measured: no posts with a view count were available." };
        if (stats.usual?.reliability !== "reliable") {
          return {
            ...base,
            measured: false,
            value: null,
            score: null,
            explanation: "Not measured: there are not yet enough comparable posts to know this account's usual results, so no post can be called a breakout.",
          };
        }
        return {
          ...base,
          measured: true,
          value: roundTo(rate, 4),
          score: roundTo(standoutScore(rate), 1),
          explanation: `${plural(stats.breakout_count, "breakout")} and ${plural(stats.high_performer_count, "standout high performer")} among ${plural(stats.posts_measured, "measured post")}.`,
        };
      }
      case "reach": {
        const r = stats.reach_per_follower;
        if (r === null) {
          const why = stats.follower_count === null ? "the follower count was not shown" : "no settled post had a view count";
          return { ...base, measured: false, value: null, score: null, explanation: `Not measured: ${why}.` };
        }
        return { ...base, measured: true, value: r, score: roundTo(reachScore(r), 1), explanation: `A typical post is seen by ${formatRatio(r)} the account's follower count.` };
      }
      case "interaction": {
        const e = stats.median_engagement_rate;
        if (e === null) return { ...base, measured: false, value: null, score: null, explanation: "Not measured: no settled post showed both views and interactions." };
        return { ...base, measured: true, value: e, score: roundTo(interactionScore(e), 1), explanation: `Interactions on a typical post equal ${formatPercent(e)} of its views.` };
      }
      case "consistency": {
        const c = stats.consistency;
        if (c === null) {
          return { ...base, measured: false, value: null, score: null, explanation: `Not measured: it needs at least ${CONSISTENCY_MIN_POSTS} posts whose numbers have settled.` };
        }
        return { ...base, measured: true, value: c, score: roundTo(consistencyScore(c), 1), explanation: `${formatPercent(c)} of posts land between half and double the account's usual views.` };
      }
      case "rhythm": {
        const p = stats.posts_per_week;
        if (p === null) return { ...base, measured: false, value: null, score: null, explanation: `Not measured: it needs at least ${RHYTHM_MIN_POSTS} original posts.` };
        return { ...base, measured: true, value: p, score: roundTo(rhythmScore(p), 1), explanation: `${roundTo(p, 1)} original posts a week, from the most recent posts we read.` };
      }
    }
  });
}

export type GradeResult = {
  dimensions: Dimension[];
  score: number | null;
  grade: GradeLetter | null;
  /** Plain reason when there is no grade. */
  reason: string | null;
};

/** The grade from measured statistics. `minSample` is the policy's baseline minimum sample. */
export function gradeFromStats(stats: CreatorStats, opts: { minSample: number }): GradeResult {
  const dimensions = scoreDimensions(stats);
  const measured = dimensions.filter((d) => d.measured && d.score !== null);
  const minSample = Math.max(1, Math.round(opts.minSample));

  if (stats.posts_measured < minSample) {
    return {
      dimensions,
      score: null,
      grade: null,
      reason: `No grade yet: we measured ${plural(stats.posts_measured, "post")} with a view count, and a grade needs at least ${minSample}.`,
    };
  }
  if (measured.length < MIN_DIMENSIONS) {
    const missing = dimensions.filter((d) => !d.measured).map((d) => d.label.toLowerCase());
    return {
      dimensions,
      score: null,
      grade: null,
      reason: `No grade yet: only ${measured.length} of the ${dimensions.length} measures could be taken (not measured: ${missing.join(", ")}), and a grade needs at least ${MIN_DIMENSIONS}.`,
    };
  }
  const weight = measured.reduce((sum, d) => sum + d.weight, 0);
  const raw = measured.reduce((sum, d) => sum + d.weight * (d.score as number), 0) / weight;
  const score = Math.round(Math.min(Math.max(raw, 0), 100));
  return { dimensions, score, grade: letterFor(score), reason: null };
}

/* ------------------------------------------------------------------------------------------------
 * Honest wording
 * ---------------------------------------------------------------------------------------------- */

/**
 * Phrases that claim access to an account's private data. A sentence carrying one is removed:
 * the report is built from public posts only and must never imply otherwise.
 */
export const PRIVATE_CLAIM_PHRASES: readonly string[] = [
  "your analytics",
  "private analytics",
  "analytics dashboard",
  "impressions from",
  "impressions breakdown",
  "audience demographics",
  "follower demographics",
  "profile visits",
  "earnings",
  "dms",
  "direct messages",
  "link clicks",
];

/** Promises of results. Advice is phrased as a suggestion; a sentence with one of these is removed. */
const PROMISE = /\b(?:will|guarantee|guarantees|guaranteed|definitely|certainly)\b/i;

function phrasePattern(phrases: readonly string[]): RegExp {
  const escaped = phrases.map((p) => p.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"));
  return new RegExp(`\\b(?:${escaped.join("|")})\\b`, "i");
}

const PRIVATE_CLAIM = phrasePattern(PRIVATE_CLAIM_PHRASES);

export function claimsPrivateData(text: string): boolean {
  return PRIVATE_CLAIM.test(text);
}

export function makesPromise(text: string): boolean {
  return PROMISE.test(text);
}

/** Split a paragraph into sentences without breaking decimals ("2.5×") or references. */
function splitSentences(paragraph: string): string[] {
  const parts: string[] = [];
  let start = 0;
  const re = /[.!?]+["'”’)\]]*\s+(?=["'“‘(\[]?[A-Z0-9@#])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(paragraph)) !== null) {
    const end = m.index + m[0].length;
    parts.push(paragraph.slice(start, end));
    start = end;
  }
  if (start < paragraph.length) parts.push(paragraph.slice(start));
  return parts;
}

/** Remove every sentence for which `bad` is true. Paragraph breaks are kept. */
export function dropSentences(text: string, bad: (sentence: string) => boolean): { text: string; removed: number } {
  if (!text) return { text: "", removed: 0 };
  let removed = 0;
  const paragraphs = text.split("\n").map((paragraph) => {
    if (paragraph.trim() === "") return paragraph;
    const kept: string[] = [];
    for (const sentence of splitSentences(paragraph)) {
      if (bad(sentence)) removed++;
      else kept.push(sentence);
    }
    return kept.join("").trimEnd();
  });
  if (removed === 0) return { text, removed: 0 };
  return { text: paragraphs.join("\n").replace(/\n{3,}/g, "\n\n").trim(), removed };
}

/** Remove every sentence that claims private analytics, earnings, messages or other non-public data. */
export function removePrivateClaims(text: string): { text: string; removed: number } {
  return dropSentences(text, claimsPrivateData);
}

/** Remove every sentence that promises a result ("will", "guaranteed", …). */
export function removePromises(text: string): { text: string; removed: number } {
  return dropSentences(text, makesPromise);
}

const ALIAS = /^P\d{1,3}$/;

/** Remove "[P9]"-style references to posts that were not supplied. */
function stripUnknownReferences(text: string, known: ReadonlySet<string>): string {
  return text
    .replace(/\[\s*(P\d{1,3})\s*\]|\bP(\d{1,3})\b/g, (match: string, bracketed: string | undefined, bare: string | undefined) => {
      const alias = bracketed ?? (bare !== undefined ? `P${bare}` : "");
      return known.has(`P${Number(alias.slice(1))}`) ? match : "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

export type WordingContext = {
  /** The posts supplied to the writer, with how the report uses each. */
  evidence: readonly Pick<EvidenceItem, "alias" | "role">[];
  /** Figures the text may quote (supportForReport). */
  support: FigureSupport;
};

/**
 * Enforce the written assessment in code — the model proposes, the code decides:
 *   - references must be supplied aliases; "what works" must rest on a proven or emerging post and
 *     "strengths" on at least one supplied post, otherwise the item is dropped;
 *   - sentences that claim private data are removed everywhere;
 *   - figures the evidence and the measured statistics do not support are removed;
 *   - advice (improvements, recommendations) is kept only where it suggests rather than promises.
 * Returns null when nothing usable is left.
 */
export function enforceAssessment(draft: GradeDraft, ctx: WordingContext): { assessment: CreatorAssessment | null; removed: number } {
  const known = new Set(ctx.evidence.map((e) => e.alias).filter((a) => ALIAS.test(a)));
  const strong = new Set(ctx.evidence.filter((e) => e.role === "example" || e.role === "emerging").map((e) => e.alias));
  let removed = 0;

  const guard = (value: unknown, advice: boolean): string => {
    if (typeof value !== "string") return "";
    let text = value;
    const privateFree = removePrivateClaims(text);
    text = privateFree.text;
    removed += privateFree.removed;
    if (advice) {
      const promiseFree = removePromises(text);
      text = promiseFree.text;
      removed += promiseFree.removed;
    }
    const figureFree = removeUnsupported(text, ctx.support);
    text = figureFree.text;
    removed += figureFree.removed;
    return stripUnknownReferences(text, known);
  };
  const refs = (values: unknown, allowed: ReadonlySet<string>): string[] => {
    if (!Array.isArray(values)) return [];
    const out: string[] = [];
    for (const v of values) {
      if (typeof v !== "string") continue;
      const alias = v.trim().toUpperCase();
      if (ALIAS.test(alias) && allowed.has(alias) && !out.includes(alias)) out.push(alias);
    }
    return out;
  };

  const whatWorks: CreatorAssessment["what_works"] = [];
  for (const item of draft.what_works ?? []) {
    const evidence = refs(item.evidence, strong);
    const observation = guard(item.observation, false);
    if (evidence.length === 0 || observation === "") {
      removed++;
      continue;
    }
    whatWorks.push({ observation, evidence });
  }

  const strengths: CreatorAssessment["strengths"] = [];
  for (const item of draft.strengths ?? []) {
    const evidence = refs(item.evidence, known);
    const point = guard(item.point, false);
    if (evidence.length === 0 || point === "") {
      removed++;
      continue;
    }
    strengths.push({ point, evidence });
  }

  const improvements: CreatorAssessment["improvements"] = [];
  for (const item of draft.improvements ?? []) {
    const point = guard(item.point, true);
    if (point === "") {
      removed++;
      continue;
    }
    improvements.push({ point, evidence: refs(item.evidence, known) });
  }

  const themes = (draft.themes ?? []).map((t) => guard(t, false)).filter((t) => t !== "").slice(0, 8);
  const recommendations: string[] = [];
  for (const r of draft.recommendations ?? []) {
    const text = guard(r, true);
    if (text === "") removed++;
    else recommendations.push(text);
  }

  const headline = guard(draft.headline, false).split("\n")[0]?.trim().slice(0, 160) ?? "";
  const summary = guard(draft.summary, false);

  const empty = headline === "" && summary === "" && whatWorks.length + strengths.length + improvements.length + recommendations.length === 0;
  if (empty) return { assessment: null, removed };
  const parsed = CreatorAssessmentSchema.safeParse({ headline, summary, what_works: whatWorks, strengths, improvements, themes, recommendations });
  return { assessment: parsed.success ? parsed.data : null, removed };
}

/* ------------------------------------------------------------------------------------------------
 * What the writer is given, and what it may quote
 * ---------------------------------------------------------------------------------------------- */

/** The measured facts handed to the writer (it may quote them, never alter them). */
export function statsForWriting(stats: CreatorStats, grade: { grade: GradeLetter | null; score: number | null }): Record<string, number | string | null> {
  return {
    grade: grade.grade,
    score: grade.score,
    window_days: stats.window_days,
    posts_read: stats.posts_read,
    posts_measured: stats.posts_measured,
    originals_share: stats.originals_share,
    median_views: stats.median_views,
    best_views: stats.best_views,
    median_engagement_rate: stats.median_engagement_rate,
    breakout_count: stats.breakout_count,
    high_performer_count: stats.high_performer_count,
    emerging_count: stats.emerging_count,
    posts_per_week: stats.posts_per_week,
    consistency_share: stats.consistency,
    follower_count: stats.follower_count,
    follower_change: stats.follower_change ? stats.follower_change.change : null,
    reach_per_follower: stats.reach_per_follower,
    usual_median_views: stats.usual?.median_views ?? null,
    usual_sample_size: stats.usual?.sample_size ?? null,
  };
}

/** Every figure the written assessment may contain: the posts' own numbers and the measured statistics. */
export function supportForReport(evidence: readonly EvidenceItem[], stats: CreatorStats, writing: Record<string, number | string | null>): FigureSupport {
  const support = supportFromEvidence(evidence);
  addStatsSupport(support, writing);
  if (stats.reach_per_follower !== null) {
    support.multipliers.push(stats.reach_per_follower);
    support.percents.push(stats.reach_per_follower * 100);
  }
  if (stats.follower_change) {
    support.amounts.push(Math.abs(stats.follower_change.change), stats.follower_change.from_followers, stats.follower_change.to_followers);
    if (stats.follower_change.from_followers > 0) support.percents.push(Math.abs(stats.follower_change.change / stats.follower_change.from_followers) * 100);
  }
  return support;
}

/* ------------------------------------------------------------------------------------------------
 * Limitations and the public summary
 * ---------------------------------------------------------------------------------------------- */

export const WORDING_UNAVAILABLE = "The written assessment could not be prepared this time; the measured results stand on their own.";

/** The honest caveats every report carries, established by code. */
export function reportLimitations(input: { stats: CreatorStats; gradeReason: string | null; provenShown: number; emergingShown: number }): string[] {
  const { stats } = input;
  const out = [PUBLIC_DATA_LIMITATION];
  out.push(
    stats.posts_measured > 0
      ? `Measured from ${plural(stats.posts_measured, "post")} with a view count published in the last ${stats.window_days} days (we read ${plural(stats.posts_read, "post")} in that period). Posts we could not read are not included.`
      : `We could not measure any post with a view count from the last ${stats.window_days} days.`,
  );
  if (input.gradeReason) out.push(input.gradeReason);
  if (stats.usual === null) {
    // Unknown is not zero: say it is unknown rather than "0 comparable posts".
    out.push("This account's usual results are not known yet, so no post can be called a breakout.");
  } else if (stats.usual.reliability !== "reliable") {
    out.push(`This account's usual results rest on ${plural(stats.usual.sample_size, "comparable post")}, which is not enough to call any post a breakout yet.`);
  }
  if (stats.follower_count === null) out.push("The follower count was not shown, so reach for the account's size could not be measured.");
  if (stats.posts_without_views > 0) out.push(`${plural(stats.posts_without_views, "post")} we read showed no view count and ${stats.posts_without_views === 1 ? "is" : "are"} left out of the reach figures.`);
  if (input.provenShown === 0 && input.emergingShown === 0 && stats.posts_measured > 0) {
    out.push("None of the posts we read stood out from this account's usual results.");
  }
  return out;
}

/** The public summary stored on the creator (creators.grade). Never says who asked for the report. */
export function publicGradeSummary(report: Pick<CreatorReport, "grade" | "score" | "stats" | "generated_at">): PublicGradeSummary {
  return { grade: report.grade, score: report.score, postsMeasured: report.stats.posts_measured, generated_at: report.generated_at };
}
