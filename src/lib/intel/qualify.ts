/**
 * The qualification engine.
 *
 * ONE set of rules decides how every post is classed — for customer research,
 * background agents, the dashboard, creator reports and the API alike. Nothing
 * else in the application is allowed to call a post successful.
 *
 * Three questions are answered together, never one alone:
 *   1. Absolute performance  — did the post reach a meaningful number of people for its niche?
 *   2. Relative performance  — how does it compare with what this creator normally gets?
 *   3. Momentum              — if it is young, is it on track, and do we have measurements that say so?
 * (Topical relevance is judged separately, before a post ever reaches this engine.)
 *
 * Ground rules:
 *   - A missing number is unknown, never zero.
 *   - "Breakout" (verified_outlier) needs a reliable account baseline that excludes the post itself.
 *   - A large multiple on negligible reach is not success (1 → 11 views).
 *   - A large account's ordinary result is not automatically interesting.
 *   - Velocity is only "measured" when two or more timestamped observations exist.
 *
 * Pure and deterministic: no I/O, no clock access except the `now` passed in.
 */
import type { Policy } from "@/lib/settings/policy";
import type {
  Assessment,
  AssessmentFacts,
  AssessmentFlags,
  Baseline,
  Classification,
  Cohort,
  PostFacts,
} from "./types";
import { baselineExcluding, engagementOf } from "./baseline";
import { clamp, compactNumber, formatRatio, log10p, round } from "./stats";

export const ASSESSMENT_VERSION = 1;

export type QualificationRules = Policy["qualification"];

export type QualifyContext = {
  /** The creator's baseline, if one exists. May include the evaluated post; it is excluded here. */
  baseline: Baseline | null;
  /** Reach statistics for the topic the post is being judged in, if known. */
  cohort: Cohort | null;
  rules: QualificationRules;
  now: Date;
};

/* ------------------------------------------------------------------------------------------------
 * Modelling constants. These shape thresholds only; none of them is ever shown as a metric.
 * ---------------------------------------------------------------------------------------------- */

/** Share of a post's eventual views typically reached by age h hours: 1 − e^(−h/τ). */
const MATURITY_TAU_HOURS = 14;
/** Even a minutes-old post must clear this share of the full reach floor. */
const MIN_MATURITY = 0.15;
/** Smallest spread (in log10 views) assumed for an account, so very steady accounts are not over-flagged. */
const MIN_LOG_SPREAD = 0.12;
/** Converts a median absolute deviation into a standard-deviation equivalent. */
const MAD_TO_SIGMA = 1.4826;
/** When views are unavailable, this many interactions stand in for one view when checking thresholds. */
const ENGAGEMENT_PER_VIEW_PROXY = 0.01;
/** The niche's own statistics never fully replace the general prior (our samples favour visible posts). */
const MAX_COHORT_WEIGHT = 0.85;
/** Two observations closer together than this cannot give a trustworthy velocity. */
const MIN_VELOCITY_GAP_HOURS = 0.25;
/** A measured-momentum signal is only considered for posts younger than this. */
const MEASURED_MOMENTUM_MAX_AGE_HOURS = 168;
/** For a settled post, small-account reach must beat the young-post bar by this factor. */
const SETTLED_FOLLOWER_REACH_FACTOR = 2.5;
/** Reach this far below the account's own interaction rate, and this low in absolute terms, is suspect. */
const WEAK_ENGAGEMENT_RELATIVE = 0.25;
const WEAK_ENGAGEMENT_ABSOLUTE = 0.002;
const WEAK_ENGAGEMENT_MIN_VIEWS = 10_000;
const WEAK_ENGAGEMENT_NO_BASELINE = 0.0005;

/* ------------------------------------------------------------------------------------------------
 * Niche scale
 * ---------------------------------------------------------------------------------------------- */

export type NicheScale = {
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  source: "topic" | "blended" | "prior";
  /** Weight given to the topic's own statistics (0–MAX_COHORT_WEIGHT). */
  weight: number;
  sample: number;
};

function monotonic(q: { p25: number; p50: number; p75: number; p90: number }) {
  const p25 = Math.max(q.p25, 1);
  const p50 = Math.max(q.p50, p25);
  const p75 = Math.max(q.p75, p50);
  const p90 = Math.max(q.p90, p75);
  return { p25, p50, p75, p90 };
}

function validQuartiles(q: unknown): q is { p25: number; p50: number; p75: number; p90: number } {
  if (typeof q !== "object" || q === null) return false;
  const r = q as Record<string, unknown>;
  return ["p25", "p50", "p75", "p90"].every((k) => typeof r[k] === "number" && Number.isFinite(r[k] as number) && (r[k] as number) >= 0);
}

/**
 * What "normal reach" looks like for a topic: the topic's own measured distribution,
 * blended with a general prior. The less we have measured, the more the prior counts.
 */
export function nicheScale(cohort: Cohort | null, rules: QualificationRules): NicheScale {
  const prior = monotonic(rules.prior);
  const n = cohort && Number.isFinite(cohort.n) ? Math.max(0, Math.floor(cohort.n)) : 0;
  if (!cohort || n <= 0 || !validQuartiles(cohort.views)) {
    return { ...prior, source: "prior", weight: 0, sample: 0 };
  }
  const own = monotonic(cohort.views);
  const w = Math.min(n / (n + rules.cohortMinSample), MAX_COHORT_WEIGHT);
  const mix = (a: number, b: number) => 10 ** (w * Math.log10(Math.max(a, 1)) + (1 - w) * Math.log10(Math.max(b, 1)));
  const blended = monotonic({
    p25: mix(own.p25, prior.p25),
    p50: mix(own.p50, prior.p50),
    p75: mix(own.p75, prior.p75),
    p90: mix(own.p90, prior.p90),
  });
  return { ...blended, source: n >= rules.cohortMinSample * 2 ? "topic" : "blended", weight: w, sample: n };
}

function scalePoints(s: NicheScale): Array<[number, number]> {
  return [
    [0, 0],
    [log10p(s.p25), 0.25],
    [log10p(s.p50), 0.5],
    [log10p(s.p75), 0.75],
    [log10p(s.p90), 0.9],
  ];
}

const TAIL_SPAN = 0.099;
const TAIL_RATE = 0.7;

/** Estimated share (0–1) of on-topic posts that a post with this many views out-reaches. */
export function nichePercentile(views: number, s: NicheScale): number {
  const lv = log10p(views);
  const pts = scalePoints(s);
  for (let i = 1; i < pts.length; i++) {
    if (lv <= pts[i][0]) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (lv - x0)) / (x1 - x0);
    }
  }
  const over = lv - pts[pts.length - 1][0];
  return 0.9 + TAIL_SPAN * (1 - Math.exp(-over / TAIL_RATE));
}

/** Inverse of nichePercentile: the views needed to out-reach share q of on-topic posts. */
export function viewsAtPercentile(s: NicheScale, q: number): number {
  const target = clamp(q, 0.001, 0.995);
  const pts = scalePoints(s);
  if (target <= 0.9) {
    for (let i = 1; i < pts.length; i++) {
      if (target <= pts[i][1]) {
        const [x0, y0] = pts[i - 1];
        const [x1, y1] = pts[i];
        const lv = y1 === y0 ? x1 : x0 + ((x1 - x0) * (target - y0)) / (y1 - y0);
        return Math.max(10 ** lv - 1, 0);
      }
    }
  }
  const over = -TAIL_RATE * Math.log(1 - (target - 0.9) / TAIL_SPAN);
  return 10 ** (pts[pts.length - 1][0] + over) - 1;
}

/* ------------------------------------------------------------------------------------------------
 * Age
 * ---------------------------------------------------------------------------------------------- */

/** Share of eventual reach a post has typically collected by this age (clamped). */
export function maturity(ageHours: number | null): number {
  if (ageHours === null || !Number.isFinite(ageHours)) return 1;
  return clamp(1 - Math.exp(-Math.max(ageHours, 0) / MATURITY_TAU_HOURS), MIN_MATURITY, 1);
}

/** Views per hour a post on track for `targetViews` would be gaining at this age. */
function expectedInstantVelocity(targetViews: number, ageHours: number): number {
  return (targetViews * Math.exp(-Math.max(ageHours, 0) / MATURITY_TAU_HOURS)) / MATURITY_TAU_HOURS;
}

/* ------------------------------------------------------------------------------------------------
 * Velocity (only ever from real, timestamped observations)
 * ---------------------------------------------------------------------------------------------- */

export type VelocityFacts = {
  averageVelocity: number | null;
  observedVelocity: number | null;
  acceleration: number | null;
  /** View counts went down between observations: the observations disagree. */
  inconsistent: boolean;
  /** Number of distinct observations carrying a view count. */
  points: number;
};

export function velocityFacts(post: PostFacts, observedAt: Date, ageHours: number | null): VelocityFacts {
  const views = cleanCount(post.metrics.views);
  const averageVelocity = views !== null && ageHours !== null && ageHours >= MIN_VELOCITY_GAP_HOURS ? views / ageHours : null;

  const raw: Array<{ t: number; v: number }> = [];
  for (const o of post.observations ?? []) {
    const v = cleanCount(o.views);
    const t = o.observedAt instanceof Date ? o.observedAt.getTime() : NaN;
    if (v !== null && Number.isFinite(t)) raw.push({ t, v });
  }
  if (views !== null) raw.push({ t: observedAt.getTime(), v: views });
  raw.sort((a, b) => a.t - b.t);

  // Keep observations that are far enough apart to measure anything; later ones win.
  const gapMs = MIN_VELOCITY_GAP_HOURS * 3_600_000;
  const pts: Array<{ t: number; v: number }> = [];
  for (let i = raw.length - 1; i >= 0; i--) {
    if (pts.length === 0 || pts[0].t - raw[i].t >= gapMs) pts.unshift(raw[i]);
  }

  let observedVelocity: number | null = null;
  let acceleration: number | null = null;
  let inconsistent = false;

  if (pts.length >= 2) {
    const b = pts[pts.length - 1];
    const a = pts[pts.length - 2];
    if (b.v < a.v) {
      inconsistent = true;
    } else {
      observedVelocity = (b.v - a.v) / ((b.t - a.t) / 3_600_000);
      if (pts.length >= 3) {
        const z = pts[pts.length - 3];
        if (a.v >= z.v) {
          const earlier = (a.v - z.v) / ((a.t - z.t) / 3_600_000);
          const spanHours = (b.t - z.t) / 2 / 3_600_000;
          acceleration = spanHours > 0 ? (observedVelocity - earlier) / spanHours : null;
        } else {
          inconsistent = true;
        }
      }
    }
  }
  return { averageVelocity, observedVelocity, acceleration, inconsistent, points: pts.length };
}

/* ------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

function cleanCount(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function ageLabel(hours: number): string {
  if (hours < 1.5) return "hour";
  if (hours < 48) return `${Math.round(hours)} hours`;
  return `${Math.round(hours / 24)} days`;
}

function plural(n: number, one: string, many: string): string {
  return `${compactNumber(n)} ${Math.round(n) === 1 ? one : many}`;
}

type BaselineView = {
  usable: boolean;
  reliable: boolean;
  contemporary: boolean;
  medianViews: number | null;
  sampleSize: number | null;
  reliability: Baseline["reliability"] | null;
  ratio: number | null;
  z: number | null;
  medianEngagementRate: number | null;
};

function baselineView(post: PostFacts, views: number | null, ctx: QualifyContext): BaselineView {
  const none: BaselineView = {
    usable: false,
    reliable: false,
    contemporary: true,
    medianViews: null,
    sampleSize: null,
    reliability: null,
    ratio: null,
    z: null,
    medianEngagementRate: null,
  };
  if (!ctx.baseline) return none;

  const b = baselineExcluding(ctx.baseline, post.platformPostId, ctx.rules.baselineMinSample);
  const withViews = b.sample.filter((s) => typeof s.views === "number").length;
  const view: BaselineView = {
    ...none,
    medianViews: b.medianViews,
    sampleSize: withViews,
    reliability: b.reliability,
    medianEngagementRate: b.medianEngagementRate,
  };

  // Comparable in time: the post must sit near the period the baseline describes.
  const times = b.sample.map((s) => Date.parse(s.postedAt)).filter(Number.isFinite);
  if (times.length > 0) {
    const earliest = Math.min(...times) - 45 * 86_400_000;
    const latest = b.computedAt.getTime() + b.windowDays * 86_400_000;
    const posted = post.postedAt.getTime();
    view.contemporary = posted >= earliest && posted <= latest;
  }

  const hasMedian = typeof b.medianViews === "number" && b.medianViews > 0;
  view.usable = hasMedian && view.contemporary && b.reliability !== "insufficient" && post.postType !== "repost";
  view.reliable = view.usable && b.reliability === "reliable";

  if (view.usable && views !== null) {
    const med = b.medianViews as number;
    view.ratio = views / med;
    const spread = MAD_TO_SIGMA * Math.max(b.madLogViews ?? 0, MIN_LOG_SPREAD);
    view.z = (log10p(views) - log10p(med)) / spread;
  }
  return view;
}

/* ------------------------------------------------------------------------------------------------
 * The assessment
 * ---------------------------------------------------------------------------------------------- */

export function assessPost(post: PostFacts, ctx: QualifyContext): Assessment {
  const { rules } = ctx;
  const observedAt = post.observedAt ?? ctx.now;
  const rawAge = (observedAt.getTime() - post.postedAt.getTime()) / 3_600_000;
  const ageHours = Number.isFinite(rawAge) && rawAge >= 0 ? rawAge : null;

  const views = cleanCount(post.metrics.views);
  const engagement = engagementOf(post.metrics);
  const followers = cleanCount(post.authorFollowers);
  const engagementRate = views !== null && views > 0 && engagement !== null ? engagement / views : null;
  const followerReach = views !== null && followers !== null && followers > 0 ? views / followers : null;

  const scale = nicheScale(ctx.cohort, rules);
  const baseFloor = Math.max(rules.minMeaningfulViews, scale.p50 * rules.floorNicheFraction);
  const mat = maturity(ageHours);
  const adjustedFloor = baseFloor * mat;
  const highViews = Math.max(baseFloor, Math.min(viewsAtPercentile(scale, rules.highPerformerPercentile), rules.strongReachViews));
  const percentile = views !== null ? nichePercentile(views, scale) : null;

  const base = baselineView(post, views, ctx);
  const vel = velocityFacts(post, observedAt, ageHours);

  const young = ageHours !== null && ageHours <= rules.emergingMaxAgeHours;
  const settled = ageHours === null || ageHours >= rules.baselineMinAgeHours;

  const reasons: string[] = [];
  const flags: AssessmentFlags = {
    viewsUnavailable: views === null,
    typicalForAccount: false,
    largeAccountUnverified: false,
    stillGrowing: ageHours !== null && ageHours < rules.baselineMinAgeHours,
    exceptional: false,
    smallAccount: followers !== null && followers < rules.smallAccountFollowers,
    belowAccountUsual: false,
    weakEngagement: false,
    needsBaseline: false,
  };

  if (base.usable && base.ratio !== null) {
    flags.typicalForAccount = base.ratio < rules.typicalMaxRatio;
    flags.belowAccountUsual = base.ratio < 0.75;
  }
  if (!base.usable && followers !== null && followers >= rules.largeAccountFollowers) {
    flags.largeAccountUnverified = true;
  }
  if (ctx.baseline && !base.contemporary) reasons.push("baseline_not_contemporary");
  if (post.postType === "repost") reasons.push("repost_not_comparable");
  if (vel.inconsistent) reasons.push("inconsistent_observations");

  // Reach with almost no interaction is suspect (paid or artificial distribution).
  if (views !== null && views >= WEAK_ENGAGEMENT_MIN_VIEWS && engagementRate !== null) {
    const accountRate = base.medianEngagementRate;
    if (accountRate !== null && accountRate > 0) {
      flags.weakEngagement = engagementRate < accountRate * WEAK_ENGAGEMENT_RELATIVE && engagementRate < WEAK_ENGAGEMENT_ABSOLUTE;
    } else {
      flags.weakEngagement = engagementRate < WEAK_ENGAGEMENT_NO_BASELINE;
    }
    if (flags.weakEngagement) reasons.push("weak_engagement_for_reach");
  }

  let classification: Classification = "unqualified";
  let emergingKind: "on_track" | "measured" | "follower_reach" | "breakout_in_progress" | "unverified_breakout" | "settled_follower_reach" | null = null;

  if (views !== null) {
    const meetsFloor = views >= baseFloor;
    const meetsAdjustedFloor = views >= adjustedFloor;
    reasons.push(meetsFloor ? "meets_reach_floor" : meetsAdjustedFloor ? "meets_age_adjusted_floor" : "below_reach_floor");

    const outlierEvidence =
      base.reliable && base.ratio !== null && base.z !== null && base.ratio >= rules.outlierMinRatio && base.z >= rules.outlierMinZ;
    const ratioSuggestsBreakout = base.usable && base.ratio !== null && base.ratio >= rules.outlierMinRatio;

    if (outlierEvidence && meetsFloor && !flags.weakEngagement) {
      classification = "verified_outlier";
      flags.exceptional = (base.ratio as number) >= rules.strongOutlierRatio;
      reasons.push(`outlier_ratio_${formatRatio(base.ratio as number).replace("×", "x")}`, `outlier_z_${round(base.z as number, 1)}`);
    } else if (views >= highViews) {
      classification = "high_performer";
      reasons.push(`niche_percentile_${Math.round((percentile ?? 0) * 100)}`);
      if (flags.belowAccountUsual) reasons.push("below_account_usual");
      else if (flags.typicalForAccount) reasons.push("typical_for_account");
      if (flags.largeAccountUnverified) reasons.push("large_account_unverified");
      if (outlierEvidence && flags.weakEngagement) reasons.push("breakout_withheld_weak_engagement");
    } else if (meetsAdjustedFloor) {
      const projected = views / mat;
      if (young && ratioSuggestsBreakout && !flags.weakEngagement) {
        emergingKind = "breakout_in_progress";
      } else if (young && projected >= highViews) {
        emergingKind = "on_track";
      } else if (
        ageHours !== null &&
        ageHours <= MEASURED_MOMENTUM_MAX_AGE_HOURS &&
        vel.observedVelocity !== null &&
        vel.observedVelocity >= Math.max(expectedInstantVelocity(highViews, ageHours), baseFloor / 24)
      ) {
        emergingKind = "measured";
      } else if (young && flags.smallAccount && followerReach !== null && followerReach >= rules.emergingMinFollowerReach) {
        emergingKind = "follower_reach";
      } else if (meetsFloor && ratioSuggestsBreakout && !base.reliable && !flags.weakEngagement) {
        // Looks like a breakout, but the account history is too thin to call it verified.
        emergingKind = "unverified_breakout";
      } else if (
        meetsFloor &&
        settled &&
        flags.smallAccount &&
        !base.usable &&
        followerReach !== null &&
        followerReach >= rules.emergingMinFollowerReach * SETTLED_FOLLOWER_REACH_FACTOR &&
        views >= scale.p50
      ) {
        emergingKind = "settled_follower_reach";
      }

      if (emergingKind) {
        classification = "emerging";
        reasons.push(`emerging_${emergingKind}`);
      } else {
        classification = "discussion";
        if (outlierEvidence && flags.weakEngagement) reasons.push("breakout_withheld_weak_engagement");
      }
    } else if (engagement !== null && engagement >= rules.discussionMinEngagement) {
      classification = "discussion";
    } else {
      classification = "unqualified";
    }

    // A promising post without reliable history: profiling the creator could confirm (or dismiss) a breakout.
    flags.needsBaseline = !base.reliable && meetsAdjustedFloor && post.postType !== "repost" && classification !== "unqualified";
  } else {
    reasons.push("views_unavailable");
    if (engagement === null) {
      classification = "unqualified";
      reasons.push("no_metrics");
    } else if (engagement >= highViews * ENGAGEMENT_PER_VIEW_PROXY) {
      classification = "high_performer";
      reasons.push("engagement_proxy");
      if (flags.largeAccountUnverified) reasons.push("large_account_unverified");
    } else if (engagement >= rules.discussionMinEngagement) {
      classification = "discussion";
    } else {
      classification = "unqualified";
    }
  }

  const facts: AssessmentFacts = {
    ageHours: ageHours === null ? null : round(ageHours, 2),
    engagement,
    engagementRate: engagementRate === null ? null : round(engagementRate, 5),
    followerReach: followerReach === null ? null : round(followerReach, 3),
    baselineMedianViews: base.medianViews === null ? null : round(base.medianViews, 1),
    baselineSample: base.sampleSize,
    baselineReliability: base.reliability,
    outlierRatio: base.ratio === null ? null : round(base.ratio, 2),
    outlierZ: base.z === null ? null : round(base.z, 2),
    averageVelocity: vel.averageVelocity === null ? null : round(vel.averageVelocity, 2),
    observedVelocity: vel.observedVelocity === null ? null : round(vel.observedVelocity, 2),
    acceleration: vel.acceleration === null ? null : round(vel.acceleration, 3),
    nichePercentile: percentile === null ? null : round(percentile, 3),
    reachFloor: Math.round(adjustedFloor),
    nicheSource: scale.source,
  };

  const score = scoreFor(classification, {
    views,
    engagement,
    percentile,
    ratio: base.ratio,
    baselineUsable: base.usable,
    followerReach,
    projectedPercentile: views !== null ? nichePercentile(views / mat, scale) : null,
    meetsFloor: views !== null && views >= baseFloor,
    flags,
    rules,
  });

  const summary = summarize(classification, {
    views,
    engagement,
    followers,
    ageHours,
    percentile,
    scale,
    base,
    vel,
    followerReach,
    flags,
    emergingKind,
    rules,
  });

  return { version: ASSESSMENT_VERSION, classification, score, facts, flags, reasons, summary };
}

/* ------------------------------------------------------------------------------------------------
 * Score: classes dominate, detail orders within a class.
 * ---------------------------------------------------------------------------------------------- */

type ScoreInput = {
  views: number | null;
  engagement: number | null;
  percentile: number | null;
  ratio: number | null;
  baselineUsable: boolean;
  followerReach: number | null;
  projectedPercentile: number | null;
  meetsFloor: boolean;
  flags: AssessmentFlags;
  rules: QualificationRules;
};

function scoreFor(classification: Classification, s: ScoreInput): number {
  const { rules, flags } = s;
  const pct = s.percentile ?? 0;
  let score: number;

  switch (classification) {
    case "verified_outlier": {
      const ratio = s.ratio ?? rules.outlierMinRatio;
      const top = Math.max(rules.strongOutlierRatio * 3, rules.outlierMinRatio * 2);
      const ratioPart = clamp(Math.log10(ratio / rules.outlierMinRatio) / Math.log10(top / rules.outlierMinRatio), 0, 1);
      score = 80 + 20 * (0.6 * ratioPart + 0.4 * pct);
      break;
    }
    case "high_performer": {
      const hp = rules.highPerformerPercentile;
      const t = s.percentile === null ? 0.3 : clamp((pct - hp) / (1 - hp), 0, 1);
      if (flags.belowAccountUsual) score = 34 + 8 * t;
      else if (flags.typicalForAccount) score = 40 + 10 * t;
      else if (flags.largeAccountUnverified) score = 44 + 12 * t;
      else {
        score = 58 + 18 * t;
        if (s.baselineUsable && s.ratio !== null && s.ratio >= rules.typicalMaxRatio) score += 3;
      }
      if (flags.weakEngagement) score *= 0.9;
      if (flags.viewsUnavailable) score = Math.min(score, 60);
      break;
    }
    case "emerging": {
      const parts: number[] = [];
      if (s.projectedPercentile !== null) parts.push(clamp((s.projectedPercentile - 0.5) / 0.5, 0, 1));
      if (s.followerReach !== null) parts.push(clamp(Math.log10(Math.max(s.followerReach / rules.emergingMinFollowerReach, 1)) / 1.5, 0, 1));
      if (s.ratio !== null) parts.push(clamp(Math.log10(Math.max(s.ratio / rules.outlierMinRatio, 1)), 0, 1));
      const best = parts.length ? Math.max(...parts) : 0;
      const mean = parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : 0;
      score = 45 + 20 * (0.7 * best + 0.3 * mean);
      break;
    }
    case "discussion": {
      score = 12 + 22 * clamp(Math.log10(1 + (s.engagement ?? 0)) / 3, 0, 1);
      if (s.meetsFloor) score += 3;
      break;
    }
    default: {
      score = clamp(3 * Math.log10(1 + (s.views ?? 0)), 0, 9);
    }
  }
  return Math.round(clamp(score, 0, 100));
}

/* ------------------------------------------------------------------------------------------------
 * Summary: one sentence of observed performance. Facts only, never an interpretation.
 * ---------------------------------------------------------------------------------------------- */

type SummaryInput = {
  views: number | null;
  engagement: number | null;
  followers: number | null;
  ageHours: number | null;
  percentile: number | null;
  scale: NicheScale;
  base: BaselineView;
  vel: VelocityFacts;
  followerReach: number | null;
  flags: AssessmentFlags;
  emergingKind: string | null;
  rules: QualificationRules;
};

function usualPhrase(base: BaselineView): string {
  const n = base.sampleSize ?? 0;
  return `${compactNumber(base.medianViews ?? 0)} (median of ${n} recent ${n === 1 ? "post" : "posts"})`;
}

function summarize(classification: Classification, s: SummaryInput): string {
  const { views, engagement, followers, ageHours, flags, base } = s;
  const v = views !== null ? plural(views, "view", "views") : null;
  const e = engagement !== null ? plural(engagement, "interaction", "interactions") : null;
  const out: string[] = [];

  switch (classification) {
    case "verified_outlier": {
      out.push(`${v} — ${formatRatio(base.ratio as number)} this creator's usual ${usualPhrase(base)}.`);
      if (flags.stillGrowing && ageHours !== null) out.push(`Posted ${ageLabel(ageHours)} ago, so the final number may be higher.`);
      break;
    }
    case "high_performer": {
      if (views === null) {
        out.push(`${e}; view count not available.`);
      } else if (s.scale.source === "prior" || s.percentile === null) {
        out.push(`${v} — strong reach.`);
      } else {
        const pct = Math.min(Math.round(s.percentile * 100), 99);
        out.push(`${v} — more than about ${pct}% of the posts we have measured on this subject.`);
      }
      if (base.usable && base.ratio !== null) {
        if (flags.belowAccountUsual) out.push(`Below this account's usual ${usualPhrase(base)}.`);
        else if (flags.typicalForAccount) out.push(`Normal for this account, which usually gets ${usualPhrase(base)}.`);
        else out.push(`About ${formatRatio(base.ratio)} this creator's usual ${usualPhrase(base)}.`);
      } else if (flags.largeAccountUnverified && followers !== null) {
        out.push(`Large account (${compactNumber(followers)} followers); not yet compared with its usual results.`);
      }
      if (flags.weakEngagement) out.push("Unusually few interactions for this much reach.");
      break;
    }
    case "emerging": {
      if (s.emergingKind === "unverified_breakout") {
        out.push(`${v} — about ${formatRatio(base.ratio as number)} this creator's usual, based on only ${base.sampleSize ?? 0} earlier posts.`);
      } else if (s.emergingKind === "settled_follower_reach") {
        out.push(`${v} — ${formatRatio(s.followerReach as number)} this account's ${compactNumber(followers as number)} followers. No posting history to compare against yet.`);
      } else {
        out.push(ageHours !== null ? `${v} in its first ${ageLabel(ageHours)}.` : `${v}.`);
        if (s.emergingKind === "breakout_in_progress" && base.ratio !== null) {
          out.push(`Already ${formatRatio(base.ratio)} this creator's usual ${usualPhrase(base)}.`);
        } else if (followers !== null && s.followerReach !== null && s.followerReach >= 1) {
          out.push(`${formatRatio(s.followerReach)} the account's ${compactNumber(followers)} followers.`);
        }
        if (s.emergingKind === "measured" && s.vel.observedVelocity !== null) {
          out.push(`Gaining about ${compactNumber(s.vel.observedVelocity)} views an hour between our last two checks.`);
        }
      }
      break;
    }
    case "discussion": {
      if (v && e) out.push(`${v} and ${e} — ordinary reach.`);
      else if (v) out.push(`${v} — ordinary reach.`);
      else if (e) out.push(`${e}; view count not available.`);
      else out.push("No reliable performance numbers.");
      if (base.usable && base.ratio !== null && base.ratio >= s.rules.outlierMinRatio && views !== null) {
        out.push(`About ${formatRatio(base.ratio)} this creator's usual, on a small base.`);
      }
      break;
    }
    default: {
      if (v) out.push(`${v} — too little reach to learn from.`);
      else if (e) out.push(`${e} and no view count — too little to learn from.`);
      else out.push("No reliable performance numbers.");
    }
  }
  return out.join(" ");
}

/* ------------------------------------------------------------------------------------------------
 * Convenience
 * ---------------------------------------------------------------------------------------------- */

/** Classes that may be presented as evidence of what works. */
export const PROVEN_CLASSES: ReadonlySet<Classification> = new Set<Classification>(["verified_outlier", "high_performer"]);

/**
 * True when a post may be shown as a proven example: a breakout, or a high performer
 * that is not simply a big account's ordinary (or below-ordinary) result.
 */
export function isProvenExample(a: Pick<Assessment, "classification" | "flags">): boolean {
  if (a.classification === "verified_outlier") return true;
  if (a.classification !== "high_performer") return false;
  // A post whose view count was never observed is not proof, however strong its interactions look.
  if (a.flags.viewsUnavailable) return false;
  return !a.flags.typicalForAccount && !a.flags.belowAccountUsual && !a.flags.largeAccountUnverified && !a.flags.weakEngagement;
}
