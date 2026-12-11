/**
 * Shared vocabulary of the intelligence core.
 * Pure types only — safe to import from client components, server code and tests.
 */

/** A metric that was not observed is `null`. It is never coerced to zero. */
export type Metrics = {
  views: number | null;
  likes: number | null;
  replies: number | null;
  reposts: number | null;
  quotes: number | null;
  bookmarks: number | null;
};

export const EMPTY_METRICS: Metrics = {
  views: null,
  likes: null,
  replies: null,
  reposts: null,
  quotes: null,
  bookmarks: null,
};

export type PostType = "original" | "reply" | "quote" | "repost" | "unknown";
export type MediaType = "none" | "image" | "video" | "link" | "poll" | "unknown";

/**
 * The four performance classes. They are never presented as interchangeable.
 *  - verified_outlier: far above THIS creator's own usual performance (reliable baseline) and meaningful reach.
 *  - high_performer:   strong reach for the niche in absolute terms.
 *  - emerging:         early momentum, or a likely small-account standout we cannot fully verify; a signal, not proof.
 *  - discussion:       genuinely on-topic conversation with ordinary performance (audience voice only).
 *  - unqualified:      negligible performance; never shown as an example of anything.
 */
export type Classification = "verified_outlier" | "high_performer" | "emerging" | "discussion" | "unqualified";

export const CLASSIFICATION_LABEL: Record<Classification, string> = {
  verified_outlier: "Breakout",
  high_performer: "High performer",
  emerging: "Emerging",
  discussion: "Discussion",
  unqualified: "Low reach",
};

export const CLASSIFICATION_HELP: Record<Classification, string> = {
  verified_outlier: "Performed far above this creator's own usual results, measured against their recent posts.",
  high_performer: "Strong reach compared with other posts on this subject.",
  emerging:
    "Promising, not yet proven: a recent post gaining momentum early, or a smaller account's post that travelled well beyond its usual audience.",
  discussion: "On-topic conversation with ordinary reach. Useful for understanding the audience, not as proof of what works.",
  unqualified: "Too little reach to learn from.",
};

/** One timestamped look at a post's public numbers. */
export type Observation = Metrics & {
  observedAt: Date;
  authorFollowers?: number | null;
};

/** One comparable post inside an account baseline. */
export type BaselineSamplePost = {
  id: string; // platform post id
  views: number | null;
  likes: number | null;
  engagement: number | null;
  postedAt: string; // ISO
  postType: PostType;
};

export type BaselineReliability = "reliable" | "limited" | "insufficient";

/** An account's own typical performance. */
export type Baseline = {
  computedAt: Date;
  windowDays: number;
  reliability: BaselineReliability;
  sampleSize: number;
  medianViews: number | null;
  p25Views: number | null;
  p75Views: number | null;
  /** Robust spread (MAD) of log10(views). */
  madLogViews: number | null;
  medianLikes: number | null;
  medianEngagement: number | null;
  medianEngagementRate: number | null;
  postsPerWeek: number | null;
  sample: BaselineSamplePost[];
};

/** Reach distribution of on-topic posts in a niche. */
export type Cohort = {
  n: number;
  views: { p25: number; p50: number; p75: number; p90: number };
  /** Average views per hour since publishing. */
  velocity?: { p50: number; p75: number; p90: number } | null;
};

/** Everything the qualification engine needs to know about one post. */
export type PostFacts = {
  platformPostId: string;
  postedAt: Date;
  /** When the metrics below were observed. */
  observedAt: Date | null;
  metrics: Metrics;
  postType: PostType;
  mediaType: MediaType;
  authorFollowers: number | null;
  /** Earlier observations of the same post, any order. May be empty. */
  observations?: Observation[];
};

export type AssessmentFacts = {
  ageHours: number | null;
  engagement: number | null;
  /** engagement / views */
  engagementRate: number | null;
  /** views / followers. This is NOT an outlier score. */
  followerReach: number | null;
  /** Median views of the creator's comparable posts, excluding this post. */
  baselineMedianViews: number | null;
  baselineSample: number | null;
  baselineReliability: BaselineReliability | null;
  /** views / baseline median — only when a usable baseline exists. */
  outlierRatio: number | null;
  /** Robust z-score of log(views) against the creator's own posts. */
  outlierZ: number | null;
  /** Average views per hour since publishing (calculated from publish time and one observation). */
  averageVelocity: number | null;
  /** Views per hour between the two most recent observations (measured). */
  observedVelocity: number | null;
  /** Change in observed velocity per hour (needs three or more observations). */
  acceleration: number | null;
  /** Estimated share of on-topic posts this one out-reaches (0–1). */
  nichePercentile: number | null;
  /** The reach this post had to clear to count as meaningful, after niche and age adjustment. */
  reachFloor: number;
  /** Where the niche statistics came from. */
  nicheSource: "topic" | "blended" | "prior";
};

export type AssessmentFlags = {
  viewsUnavailable: boolean;
  /** Baseline says this is the account's normal level. */
  typicalForAccount: boolean;
  /** Established account with no baseline to compare against. */
  largeAccountUnverified: boolean;
  /** Post is still young; its ratio is a lower bound. */
  stillGrowing: boolean;
  /** Breakout far beyond the threshold. */
  exceptional: boolean;
  smallAccount: boolean;
  /** Baseline says this post did worse than the account usually does. */
  belowAccountUsual: boolean;
  /** Far fewer interactions than this much reach normally brings (possible paid or artificial reach). */
  weakEngagement: boolean;
  /** Meaningful reach but no reliable account history yet — profiling the creator could confirm a breakout. */
  needsBaseline: boolean;
};

export type Assessment = {
  version: number;
  classification: Classification;
  /** 0–100, comparable across classes (classes dominate, detail orders within a class). */
  score: number;
  facts: AssessmentFacts;
  flags: AssessmentFlags;
  /** Machine-readable reasons, e.g. "outlier_ratio_31x", "below_reach_floor". */
  reasons: string[];
  /** One customer-facing sentence stating the observed performance. Never an interpretation. */
  summary: string;
};

/** How well established a piece of information is. Shown to customers in plain words. */
export type EvidenceKind =
  | "provider_reported" // returned by Grok's X search and present in its citations
  | "corroborated" // seen again by a later, independent retrieval with consistent numbers
  | "calculated" // computed by us from reported numbers (ratios, velocity)
  | "interpretation"; // AI reading of why something worked

export const EVIDENCE_LABEL: Record<EvidenceKind, string> = {
  provider_reported: "Reported by X search",
  corroborated: "Confirmed on a second check",
  calculated: "Calculated",
  interpretation: "Our interpretation",
};
