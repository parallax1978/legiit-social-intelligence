/**
 * Operator policy — every knob the owner can turn from the admin dashboard.
 *
 * The policy is stored as one JSON document (intel.settings, key = "policy").
 * Code defaults below apply to anything the stored document does not set, so the
 * application always runs with a complete policy even on an empty database.
 *
 * This file is pure (no I/O) so it can be imported anywhere, including tests.
 */
import { z } from "zod";

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const num = (min: number, max: number) => z.number().min(min).max(max);

/** How hard one research run is allowed to work. */
export const DepthSchema = z.object({
  /** Maximum search rounds (1 = no refinement). The run stops earlier when the evidence is sufficient. */
  maxRounds: int(1, 6),
  /** Distinct search angles in the first round. */
  firstRoundAngles: int(1, 8),
  /** Distinct search angles in each refinement round. */
  refinementAngles: int(1, 6),
  /** Search/think turns Grok may take inside one search request. */
  maxTurnsPerSearch: int(1, 12),
  /** How many posts one search request is asked to bring back at most. */
  postsPerSearch: int(5, 40),
  /** How many creators may be profiled (baseline check) to verify breakouts. */
  baselineChecks: int(0, 20),
  /**
   * How many on-topic posts may be read again one by one to obtain numbers the search did not show.
   * (Searches often return a post without its view count; a post is never judged on a missing number.)
   */
  metricChecks: int(0, 60).default(8),
  /** Featured proven examples read a second time to confirm their numbers (about $0.03 each). */
  confirmReads: int(0, 40).default(12),
  /** Follower-count lookups for the creators of featured posts (about $0.03 each). */
  followerLookups: int(0, 40).default(12),
});
export type Depth = z.infer<typeof DepthSchema>;

export const PolicySchema = z.object({
  preset: z.enum(["balanced", "deep", "growth", "custom"]),

  pauses: z.object({
    /** Hold every background job that spends money. User research keeps working. */
    allPaidBackground: z.boolean(),
    /** Hold all background jobs, paid or not. */
    allBackground: z.boolean(),
    /** Stop accepting new user research (maintenance). */
    userResearch: z.boolean(),
  }),

  models: z.object({
    /** Understands the question and designs / revises the search strategy. */
    planner: z.string().min(1),
    /** Runs live X searches. */
    search: z.string().min(1),
    /** Judges topical relevance in bulk (no searching). */
    relevance: z.string().min(1),
    /** Writes the final analysis and recommendations. */
    synthesis: z.string().min(1),
    /** Generates original content from research. */
    writer: z.string().min(1),
    /** Small routing / labelling tasks. */
    light: z.string().min(1),
  }),

  research: z.object({
    defaultDepth: z.enum(["quick", "standard", "deep"]),
    quick: DepthSchema,
    standard: DepthSchema,
    deep: DepthSchema,
    /** Depth used by background topic sweeps. */
    background: DepthSchema,
  }),

  /** What must be true before something is presented as evidence. */
  sources: z.object({
    /** A post must appear in the provider's own citation list to be stored. */
    requireCitations: z.boolean(),
    /** Minimum semantic relevance (0–1) for a post to count for a question. */
    minRelevance: num(0.3, 0.95),
    /** Proven examples (breakouts / high performers) a report should rest on before research stops early. */
    targetExamples: int(1, 30),
    /** …from at least this many different creators. */
    targetIndependentCreators: int(1, 20),
    /** A hook/format pattern needs this many independent creators to be called a pattern. */
    patternMinCreators: int(1, 10),
    /** A subject needs this many independent creators to be called an emerging signal. */
    signalMinCreators: int(1, 10),
    /** …and this many to be called a demonstrated trend (plus growth evidence). */
    trendMinCreators: int(2, 30),
    /** Maximum featured examples from any single creator. */
    maxExamplesPerCreator: int(1, 5),
  }),

  /** The shared qualification engine (see src/lib/intel/qualify.ts). */
  qualification: z.object({
    /** Absolute floor for "meaningful reach", in views, for a matured post. */
    minMeaningfulViews: int(50, 1_000_000),
    /** The floor also scales with the niche: this fraction of the niche's median views. */
    floorNicheFraction: num(0, 2),
    /** A post must be in this top share of its niche to be a "high performer". */
    highPerformerPercentile: num(0.5, 0.99),
    /** Account-relative breakout: at least this many times the creator's usual views … */
    outlierMinRatio: num(1.5, 50),
    /** … and this many robust standard deviations above their usual. */
    outlierMinZ: num(1, 8),
    /** Ratio at which a breakout is described as exceptional. */
    strongOutlierRatio: num(3, 200),
    /** Below this ratio a post is "normal for this account". */
    typicalMaxRatio: num(1, 3),
    /** Accounts at or above this size are treated as established. */
    largeAccountFollowers: int(10_000, 10_000_000),
    /** Accounts below this size are treated as small (lesser-known creators). */
    smallAccountFollowers: int(100, 1_000_000),
    /** Any post at or above this many views counts as strong reach, however large the niche. */
    strongReachViews: int(1_000, 100_000_000),
    /** Posts younger than this can qualify as an early signal. */
    emergingMaxAgeHours: int(6, 168),
    /** Reach relative to follower count that marks a small account's post as an early signal. */
    emergingMinFollowerReach: num(0.5, 50),
    /** Minimum interactions for a relevant post to count as an audience discussion. */
    discussionMinEngagement: int(0, 500),
    /** Comparable posts needed for a reliable account baseline. */
    baselineMinSample: int(4, 40),
    /** Posts must be at least this old to be part of a baseline (their numbers have settled). */
    baselineMinAgeHours: int(6, 168),
    /** How far back a baseline looks. */
    baselineWindowDays: int(14, 180),
    /** On-topic posts needed before a niche's own statistics outweigh the general prior. */
    cohortMinSample: int(10, 500),
    /** General prior for reach when a niche is new to us (views). */
    prior: z.object({ p25: num(1, 1e7), p50: num(1, 1e7), p75: num(1, 1e8), p90: num(1, 1e9) }),
  }),

  collection: z.object({
    /** Default look-back window for "what is working now". */
    lookbackDays: int(1, 90),
    /** Hard ceiling of posts fetched by one run (cost guard for runaway refinement, not a target). */
    maxPostsPerRun: int(20, 2000),
  }),

  background: z.object({
    /** Topics swept each cycle. */
    topicsPerCycle: int(0, 50),
    /** Minutes between sweep cycles. */
    cycleMinutes: int(5, 1440),
    /** Sweeps allowed to run at the same time. */
    maxConcurrentSweeps: int(1, 10),
    /** Topics nobody follows or researches are left alone below this demand score. */
    minDemand: num(0, 100),
  }),

  discovery: z.object({
    /** New topics the Topic Explorer may activate per day. */
    maxNewTopicsPerDay: int(0, 200),
    /** Creator baselines the Creator Profiler may establish per sweep. */
    baselinesPerSweep: int(0, 20),
    /** Related topics recorded from one sweep. */
    relatedTopicsPerSweep: int(0, 20),
  }),

  metrics: z.object({
    /** Posts re-checked per refresher cycle. */
    refreshPostsPerCycle: int(0, 200),
    /** Posts older than this are no longer re-checked. */
    refreshMaxAgeDays: int(1, 30),
    /** Minimum minutes between two checks of the same post. */
    refreshMinIntervalMinutes: int(10, 1440),
  }),

  /** How long stored research stays good enough to reuse. */
  cache: z.object({
    /** Stored posts observed within this many hours count as fresh evidence. */
    libraryFreshHours: int(1, 720),
    /** An equivalent search is reused instead of repeated within this many hours. */
    searchReuseHours: int(0, 168),
    baselineFreshDays: int(1, 60),
    profileFreshDays: int(1, 60),
    /** A creator report is reused within this many hours. */
    gradeFreshHours: int(1, 720),
  }),

  /** Free-plan allowances and abuse controls. */
  usage: z.object({
    signupsOpen: z.boolean(),
    researchPerDay: int(0, 1000),
    deepResearchPerDay: int(0, 1000),
    followUpsPerDay: int(0, 5000),
    gradesPerDay: int(0, 1000),
    draftsPerDay: int(0, 5000),
    /** Creator reports a visitor without an account may request per day (per IP). */
    anonGradesPerDay: int(0, 100),
    apiRequestsPerMinute: int(1, 6000),
    apiResearchPerDay: int(0, 1000),
    /** Extra research runs per day earned for each referred, verified customer. */
    referralBonusResearch: int(0, 100),
    maxConcurrentRunsPerUser: int(1, 20),
    signupsPerIpPerHour: int(1, 1000),
  }),

  queue: z.object({
    /** Jobs allowed to run at once across the whole system. */
    maxRunningJobs: int(1, 100),
    /** Jobs one worker invocation takes at a time. */
    workerBatch: int(1, 20),
  }),

  email: z.object({
    /** Hour of day (UTC) digests are sent. */
    digestHourUtc: int(0, 23),
    /** At most this many content alerts per customer per day. */
    alertsPerDay: int(0, 10),
  }),
});

export type Policy = z.infer<typeof PolicySchema>;

/** Agent schedule a preset applies (minutes between runs), keyed by intel.agents.key. */
export type AgentIntervals = Record<string, number>;

const BALANCED: Policy = {
  preset: "balanced",
  pauses: { allPaidBackground: false, allBackground: false, userResearch: false },
  models: {
    planner: "grok-4.7",
    search: "grok-4.3",
    relevance: "grok-4.3",
    synthesis: "grok-4.7",
    writer: "grok-4.7",
    light: "grok-4.3",
  },
  research: {
    defaultDepth: "standard",
    quick: { maxRounds: 1, firstRoundAngles: 2, refinementAngles: 1, maxTurnsPerSearch: 3, postsPerSearch: 12, baselineChecks: 2, metricChecks: 6, confirmReads: 8, followerLookups: 6 },
    standard: { maxRounds: 3, firstRoundAngles: 3, refinementAngles: 2, maxTurnsPerSearch: 4, postsPerSearch: 15, baselineChecks: 5, metricChecks: 12, confirmReads: 12, followerLookups: 12 },
    deep: { maxRounds: 4, firstRoundAngles: 5, refinementAngles: 3, maxTurnsPerSearch: 6, postsPerSearch: 20, baselineChecks: 10, metricChecks: 24, confirmReads: 17, followerLookups: 18 },
    background: { maxRounds: 2, firstRoundAngles: 3, refinementAngles: 1, maxTurnsPerSearch: 3, postsPerSearch: 12, baselineChecks: 3, metricChecks: 8, confirmReads: 8, followerLookups: 8 },
  },
  sources: {
    requireCitations: true,
    minRelevance: 0.6,
    targetExamples: 6,
    targetIndependentCreators: 4,
    patternMinCreators: 2,
    signalMinCreators: 2,
    trendMinCreators: 5,
    maxExamplesPerCreator: 2,
  },
  qualification: {
    minMeaningfulViews: 1000,
    floorNicheFraction: 0.25,
    highPerformerPercentile: 0.75,
    outlierMinRatio: 3,
    outlierMinZ: 2.5,
    strongOutlierRatio: 10,
    typicalMaxRatio: 1.5,
    largeAccountFollowers: 100_000,
    smallAccountFollowers: 10_000,
    strongReachViews: 100_000,
    emergingMaxAgeHours: 48,
    emergingMinFollowerReach: 2,
    discussionMinEngagement: 3,
    baselineMinSample: 8,
    baselineMinAgeHours: 24,
    baselineWindowDays: 60,
    cohortMinSample: 30,
    prior: { p25: 600, p50: 2500, p75: 12_000, p90: 60_000 },
  },
  collection: { lookbackDays: 14, maxPostsPerRun: 400 },
  background: { topicsPerCycle: 3, cycleMinutes: 60, maxConcurrentSweeps: 2, minDemand: 1 },
  discovery: { maxNewTopicsPerDay: 15, baselinesPerSweep: 3, relatedTopicsPerSweep: 5 },
  metrics: { refreshPostsPerCycle: 15, refreshMaxAgeDays: 4, refreshMinIntervalMinutes: 180 },
  cache: { libraryFreshHours: 48, searchReuseHours: 12, baselineFreshDays: 10, profileFreshDays: 7, gradeFreshHours: 72 },
  usage: {
    signupsOpen: true,
    researchPerDay: 8,
    deepResearchPerDay: 2,
    followUpsPerDay: 40,
    gradesPerDay: 5,
    draftsPerDay: 30,
    anonGradesPerDay: 1,
    apiRequestsPerMinute: 60,
    apiResearchPerDay: 8,
    referralBonusResearch: 2,
    maxConcurrentRunsPerUser: 2,
    signupsPerIpPerHour: 5,
  },
  queue: { maxRunningJobs: 16, workerBatch: 8 },
  email: { digestHourUtc: 14, alertsPerDay: 1 },
};

/** Thorough research, moderate background activity. */
const DEEP: Policy = {
  ...BALANCED,
  preset: "deep",
  research: {
    defaultDepth: "deep",
    quick: { maxRounds: 2, firstRoundAngles: 3, refinementAngles: 2, maxTurnsPerSearch: 4, postsPerSearch: 15, baselineChecks: 4, metricChecks: 8, confirmReads: 10, followerLookups: 8 },
    standard: { maxRounds: 4, firstRoundAngles: 4, refinementAngles: 3, maxTurnsPerSearch: 6, postsPerSearch: 20, baselineChecks: 8, metricChecks: 18, confirmReads: 15, followerLookups: 15 },
    deep: { maxRounds: 5, firstRoundAngles: 6, refinementAngles: 4, maxTurnsPerSearch: 8, postsPerSearch: 25, baselineChecks: 15, metricChecks: 36, confirmReads: 20, followerLookups: 22 },
    background: { maxRounds: 3, firstRoundAngles: 4, refinementAngles: 2, maxTurnsPerSearch: 5, postsPerSearch: 15, baselineChecks: 6, metricChecks: 12, confirmReads: 10, followerLookups: 10 },
  },
  sources: { ...BALANCED.sources, targetExamples: 10, targetIndependentCreators: 6, patternMinCreators: 3 },
  collection: { lookbackDays: 21, maxPostsPerRun: 800 },
  discovery: { maxNewTopicsPerDay: 20, baselinesPerSweep: 6, relatedTopicsPerSweep: 8 },
  metrics: { refreshPostsPerCycle: 30, refreshMaxAgeDays: 6, refreshMinIntervalMinutes: 120 },
  cache: { libraryFreshHours: 24, searchReuseHours: 6, baselineFreshDays: 7, profileFreshDays: 5, gradeFreshHours: 48 },
};

/** Broad, frequent background collection to grow the library quickly. */
const GROWTH: Policy = {
  ...BALANCED,
  preset: "growth",
  research: {
    ...BALANCED.research,
    background: { maxRounds: 2, firstRoundAngles: 5, refinementAngles: 2, maxTurnsPerSearch: 4, postsPerSearch: 25, baselineChecks: 6, metricChecks: 16, confirmReads: 8, followerLookups: 8 },
  },
  collection: { lookbackDays: 14, maxPostsPerRun: 1000 },
  background: { topicsPerCycle: 8, cycleMinutes: 30, maxConcurrentSweeps: 4, minDemand: 0 },
  discovery: { maxNewTopicsPerDay: 60, baselinesPerSweep: 8, relatedTopicsPerSweep: 12 },
  metrics: { refreshPostsPerCycle: 40, refreshMaxAgeDays: 5, refreshMinIntervalMinutes: 120 },
  queue: { maxRunningJobs: 24, workerBatch: 8 },
};

export const PRESETS: Record<"balanced" | "deep" | "growth", Policy> = {
  balanced: BALANCED,
  deep: DEEP,
  growth: GROWTH,
};

export const PRESET_INFO: Record<"balanced" | "deep" | "growth", { name: string; summary: string }> = {
  balanced: {
    name: "Balanced",
    summary: "Sensible depth for customer research and a steady background rhythm. Best value per dollar.",
  },
  deep: {
    name: "Deep Intelligence",
    summary: "More search rounds, more creators profiled and stricter evidence. Slower and costlier, stronger reports.",
  },
  growth: {
    name: "Aggressive Database Growth",
    summary: "Sweeps more topics more often and collects more per sweep to build the library fast.",
  },
};

export const PRESET_AGENT_INTERVALS: Record<"balanced" | "deep" | "growth", AgentIntervals> = {
  balanced: { standouts: 360, momentum: 720, voices: 1440, debates: 1440, creators: 360, patterns: 720, opportunities: 720, refresher: 180, explorer: 720, briefings: 60, digests: 60, housekeeping: 60 },
  deep: { standouts: 240, momentum: 480, voices: 720, debates: 720, creators: 240, patterns: 480, opportunities: 480, refresher: 120, explorer: 480, briefings: 60, digests: 60, housekeeping: 60 },
  growth: { standouts: 120, momentum: 240, voices: 480, debates: 480, creators: 120, patterns: 360, opportunities: 360, refresher: 120, explorer: 240, briefings: 60, digests: 60, housekeeping: 60 },
};

export const DEFAULT_POLICY: Policy = BALANCED;

type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) return (patch === undefined ? base : (patch as T));
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

/**
 * Build a complete, valid policy from whatever is stored.
 * Unknown keys are dropped; invalid values fall back to the default for that field.
 */
export function resolvePolicy(stored: unknown): Policy {
  const merged = deepMerge(DEFAULT_POLICY, isPlainObject(stored) ? stored : {});
  const parsed = PolicySchema.safeParse(merged);
  if (parsed.success) return parsed.data;

  // Repair field by field: drop each invalid path back to its default.
  let repaired: unknown = merged;
  for (const issue of parsed.error.issues) {
    repaired = setPath(repaired, issue.path as (string | number)[], getPath(DEFAULT_POLICY, issue.path as (string | number)[]));
  }
  const second = PolicySchema.safeParse(repaired);
  return second.success ? second.data : DEFAULT_POLICY;
}

/** Apply an operator edit to the current policy. Throws a ZodError when the result is invalid. */
export function applyPolicyPatch(current: Policy, patch: DeepPartial<Policy>): Policy {
  const next = deepMerge(current, patch);
  return PolicySchema.parse(next);
}

function getPath(obj: unknown, path: (string | number)[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[String(key)];
  }
  return cur;
}

function setPath(obj: unknown, path: (string | number)[], value: unknown): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  const base = isPlainObject(obj) ? { ...obj } : {};
  base[String(head)] = setPath(base[String(head)], rest, value);
  return base;
}

export type DepthName = "quick" | "standard" | "deep";

export function depthFor(policy: Policy, depth: DepthName | "background"): Depth {
  return policy.research[depth];
}
