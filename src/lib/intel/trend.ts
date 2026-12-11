/**
 * Trend evidence. A model may suggest that something is trending; this code decides
 * whether the evidence supports "emerging signal", "demonstrated growth", or neither.
 *
 *   isolated            — too few independent creators to call it anything.
 *   emerging_signal     — several independent creators, recently. A signal, not proof of growth.
 *   demonstrated_growth — enough independent creators AND measured growth:
 *                         posts still gaining between timestamped observations, or
 *                         more creators than an earlier, comparable look at the same subject.
 *
 * Pure and deterministic.
 */
import type { Classification } from "./types";

export type TrendPost = {
  creatorKey: string;
  postedAt: Date;
  classification: Classification;
  /** Views per hour between the two latest observations; null when not measured. */
  observedVelocity: number | null;
  /** When the latest observation was taken. */
  observedAt: Date | null;
};

export type TrendRules = {
  signalMinCreators: number;
  trendMinCreators: number;
};

export type TrendInput = {
  posts: TrendPost[];
  now: Date;
  rules: TrendRules;
  /** An earlier comparable measurement of the same subject (e.g. the previous sweep), if any. */
  prior?: { at: Date; creators: number } | null;
};

export type TrendVerdict = {
  status: "demonstrated_growth" | "emerging_signal" | "isolated";
  independentCreators: number;
  /** Posts with meaningful performance that the verdict rests on. */
  supportingPosts: number;
  /** Plain-language statement of the evidence. */
  basis: string;
};

const COUNTED: ReadonlySet<Classification> = new Set<Classification>(["verified_outlier", "high_performer", "emerging"]);
const MOMENTUM_FRESH_HOURS = 72;
const MOMENTUM_MIN_POSTS = 3;
const MOMENTUM_MIN_CREATORS = 3;
const PRIOR_MIN_GAP_HOURS = 20;
const PRIOR_GROWTH_FACTOR = 1.5;

function days(ms: number): number {
  return Math.max(1, Math.round(ms / 86_400_000));
}

export function classifyTrend(input: TrendInput): TrendVerdict {
  const { now, rules } = input;
  const counted = input.posts.filter((p) => COUNTED.has(p.classification));
  const creators = new Set(counted.map((p) => p.creatorKey));
  const n = creators.size;

  if (counted.length === 0 || n < rules.signalMinCreators) {
    return {
      status: "isolated",
      independentCreators: n,
      supportingPosts: counted.length,
      basis:
        n === 0
          ? "No posts with meaningful performance support this yet."
          : `Only ${n} independent ${n === 1 ? "creator" : "creators"} so far — too few to call it a signal.`,
    };
  }

  const oldest = Math.min(...counted.map((p) => p.postedAt.getTime()));
  const span = days(now.getTime() - oldest);
  const lead = `${n} independent creators posted about this in the last ${span} ${span === 1 ? "day" : "days"}`;

  // Proof 1: measured momentum on several posts from several creators.
  const gaining = counted.filter(
    (p) =>
      p.observedVelocity !== null &&
      p.observedVelocity > 0 &&
      p.observedAt !== null &&
      now.getTime() - p.observedAt.getTime() <= MOMENTUM_FRESH_HOURS * 3_600_000,
  );
  const gainingCreators = new Set(gaining.map((p) => p.creatorKey)).size;
  const hasMomentum = gaining.length >= MOMENTUM_MIN_POSTS && gainingCreators >= MOMENTUM_MIN_CREATORS;

  // Proof 2: more creators than an earlier comparable look.
  const prior = input.prior ?? null;
  const hasPriorGrowth =
    prior !== null &&
    prior.creators > 0 &&
    now.getTime() - prior.at.getTime() >= PRIOR_MIN_GAP_HOURS * 3_600_000 &&
    n >= Math.ceil(prior.creators * PRIOR_GROWTH_FACTOR) &&
    n - prior.creators >= 2;

  if (n >= rules.trendMinCreators && (hasMomentum || hasPriorGrowth)) {
    const proofs: string[] = [];
    if (hasMomentum) proofs.push(`${gaining.length} of their posts were still gaining views between our checks`);
    if (hasPriorGrowth && prior) proofs.push(`up from ${prior.creators} when we looked ${days(now.getTime() - prior.at.getTime())} ${days(now.getTime() - prior.at.getTime()) === 1 ? "day" : "days"} earlier`);
    return { status: "demonstrated_growth", independentCreators: n, supportingPosts: counted.length, basis: `${lead}; ${proofs.join(", and ")}.` };
  }

  const missing =
    n < rules.trendMinCreators
      ? `Growth is not established: that takes at least ${rules.trendMinCreators} creators and repeated measurements.`
      : "Not enough repeated measurements yet to call it growth.";
  return { status: "emerging_signal", independentCreators: n, supportingPosts: counted.length, basis: `${lead}. ${missing}` };
}
