/**
 * Is the evidence good enough to write the report, or should the run verify, refine or stop?
 * Pure and deterministic — the engine's adaptive behaviour is decided here, not by a model.
 */
import type { Depth, Policy } from "@/lib/settings/policy";
import type { EvidenceTally } from "@/lib/intel/select";
import type { ResearchMode } from "./types";

export type DepthName = "quick" | "standard" | "deep" | "background";

export type SufficiencyInput = {
  mode: ResearchMode;
  depthName: DepthName;
  depth: Depth;
  sources: Policy["sources"];
  tally: EvidenceTally;
  /** Distinct creators behind proven + emerging posts. */
  signalCreators: number;
  /** Distinct creators behind on-topic discussion posts. */
  discussionCreators: number;
  /** Rounds completed so far (1 after the first round). */
  round: number;
  /** Posts fetched live by this run so far. */
  postsFetched: number;
  maxPostsPerRun: number;
  /** Baseline checks already used by this run. */
  baselinesUsed: number;
  /** Proven examples added by each completed round, oldest first. */
  provenByRound: number[];
  /** On-topic posts added by each completed round, oldest first. */
  relevantByRound: number[];
  /** post_investigation only: was the post retrieved, and is its creator's history settled? */
  investigation?: { postFound: boolean; baselineSettled: boolean };
};

export type SufficiencyDecision = {
  action: "verify" | "refine" | "synthesize";
  sufficient: boolean;
  /** How many baseline checks to run now (action = "verify"). */
  verifyCount: number;
  /** Why the evidence is (not) sufficient — machine-readable. */
  reasons: string[];
  /** What is missing, in plain words, for the strategist and for the report's limitations. */
  gaps: string[];
  targets: { examples: number; creators: number };
};

const DEPTH_SCALE: Record<DepthName, number> = { quick: 0.5, standard: 1, deep: 1.5, background: 0.75 };

export function targetsFor(mode: ResearchMode, depthName: DepthName, sources: Policy["sources"]): { examples: number; creators: number } {
  const scale = DEPTH_SCALE[depthName];
  const examples = Math.max(2, Math.round(sources.targetExamples * scale));
  const creators = Math.max(2, Math.round(sources.targetIndependentCreators * scale));
  switch (mode) {
    case "trend_scan":
      return { examples, creators: Math.max(creators, Math.min(sources.trendMinCreators, creators + 2)) };
    case "audience_voice":
      return { examples: examples * 2, creators: creators * 2 };
    case "post_investigation":
      return { examples: 1, creators: 1 };
    default:
      return { examples, creators };
  }
}

export function evaluateSufficiency(input: SufficiencyInput): SufficiencyDecision {
  const { mode, tally, depth } = input;
  const targets = targetsFor(mode, input.depthName, input.sources);
  const reasons: string[] = [];
  const gaps: string[] = [];

  let sufficient: boolean;
  switch (mode) {
    case "audience_voice": {
      const have = tally.byClass.discussion + tally.byClass.emerging + tally.byClass.high_performer + tally.byClass.verified_outlier;
      sufficient = have >= targets.examples && input.discussionCreators + input.signalCreators >= targets.creators;
      if (!sufficient) gaps.push(`Only ${have} on-topic posts from real people so far; aiming for ${targets.examples} from at least ${targets.creators} different accounts.`);
      break;
    }
    case "trend_scan": {
      const have = tally.proven + tally.byClass.emerging;
      sufficient = have >= targets.examples && input.signalCreators >= targets.creators;
      if (!sufficient) gaps.push(`Only ${have} posts with meaningful performance from ${input.signalCreators} creators; a trend needs about ${targets.examples} from at least ${targets.creators}.`);
      break;
    }
    case "post_investigation": {
      const inv = input.investigation ?? { postFound: false, baselineSettled: false };
      sufficient = inv.postFound && inv.baselineSettled;
      if (!inv.postFound) gaps.push("The post itself has not been retrieved yet.");
      else if (!inv.baselineSettled) gaps.push("The creator's usual performance has not been established yet.");
      break;
    }
    default: {
      sufficient = tally.proven >= targets.examples && tally.provenCreators >= targets.creators;
      if (tally.proven < targets.examples) gaps.push(`${tally.proven} proven ${tally.proven === 1 ? "example" : "examples"} so far; aiming for ${targets.examples}.`);
      if (tally.provenCreators < targets.creators) gaps.push(`Proven examples come from ${tally.provenCreators} ${tally.provenCreators === 1 ? "creator" : "creators"}; aiming for at least ${targets.creators} different ones.`);
    }
  }
  if (sufficient) reasons.push("targets_met");

  // Verification first: confirming (or dismissing) breakouts is cheaper than searching again,
  // and it is the only way a "breakout" label can ever be earned.
  const baselineBudget = Math.max(depth.baselineChecks - input.baselinesUsed, 0);
  if (tally.awaitingBaseline > 0 && baselineBudget > 0) {
    reasons.push("promising_posts_lack_history");
    return { action: "verify", sufficient, verifyCount: Math.min(tally.awaitingBaseline, baselineBudget), reasons, gaps, targets };
  }

  if (sufficient) return { action: "synthesize", sufficient, verifyCount: 0, reasons, gaps, targets };

  if (input.round >= depth.maxRounds) {
    reasons.push("round_limit");
    return { action: "synthesize", sufficient, verifyCount: 0, reasons, gaps, targets };
  }
  if (input.postsFetched >= input.maxPostsPerRun) {
    reasons.push("collection_ceiling");
    return { action: "synthesize", sufficient, verifyCount: 0, reasons, gaps, targets };
  }

  // Two rounds in a row that added nothing useful: the niche is quiet, say so honestly.
  const p = input.provenByRound;
  const r = input.relevantByRound;
  const barren = (i: number) => (p[i] ?? 0) === 0 && (r[i] ?? 0) <= 2;
  if (p.length >= 2 && barren(p.length - 1) && barren(p.length - 2)) {
    reasons.push("diminishing_returns");
    gaps.push("Two different search approaches in a row found almost nothing new, so this subject appears to be quiet right now.");
    return { action: "synthesize", sufficient, verifyCount: 0, reasons, gaps, targets };
  }

  reasons.push("needs_another_approach");
  return { action: "refine", sufficient, verifyCount: 0, reasons, gaps, targets };
}

/** Confidence shown on a report. Derived from evidence, never chosen by a model. */
export function confidenceFor(input: { mode: ResearchMode; sufficient: boolean; tally: EvidenceTally; targets: { examples: number; creators: number } }): "strong" | "moderate" | "limited" {
  const { tally, targets, mode } = input;
  if (mode === "audience_voice") {
    const have = tally.total - tally.byClass.unqualified;
    return input.sufficient ? "strong" : have >= targets.examples / 2 ? "moderate" : "limited";
  }
  if (mode === "post_investigation") return input.sufficient ? "strong" : "limited";
  if (input.sufficient && tally.byClass.verified_outlier >= 2) return "strong";
  if (input.sufficient || tally.proven >= Math.ceil(targets.examples / 2)) return "moderate";
  return "limited";
}
