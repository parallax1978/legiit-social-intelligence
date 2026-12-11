/**
 * Contracts of creator intelligence: the creator report ("grader") as it is stored and served,
 * the public grade summary kept on the creator, and the views the app, REST API and MCP receive.
 *
 * Everything here describes PUBLIC posts and profile data that could be read. Nothing claims
 * private analytics, and nothing says who asked for a report.
 *
 * Pure: safe to import from client components.
 */
import { z } from "zod";
import { EvidenceItemSchema } from "@/lib/research/types";

/* ------------------------------------------------------------------------------------------------
 * Grade
 * ---------------------------------------------------------------------------------------------- */

export const GradeLetterSchema = z.enum(["A", "B", "C", "D"]);
export type GradeLetter = z.infer<typeof GradeLetterSchema>;

export const DimensionKeySchema = z.enum(["standouts", "reach", "interaction", "consistency", "rhythm"]);
export type DimensionKey = z.infer<typeof DimensionKeySchema>;

/** One measured part of the grade. Unmeasured parts stay in the list with `measured: false`. */
export const DimensionSchema = z.object({
  key: DimensionKeySchema,
  label: z.string(),
  /** Share of the score this part carries when every part is measured (weights sum to 1). */
  weight: z.number().min(0).max(1),
  measured: z.boolean(),
  /** The measured input (a rate, a ratio or a count per week); null when not measured. */
  value: z.number().nullable(),
  /** 0–100; null when not measured. */
  score: z.number().min(0).max(100).nullable(),
  /** One plain sentence: what was measured, or why it could not be. */
  explanation: z.string(),
});
export type Dimension = z.infer<typeof DimensionSchema>;

/* ------------------------------------------------------------------------------------------------
 * Measured statistics — every value is computed from stored observations or is null
 * ---------------------------------------------------------------------------------------------- */

export const FollowerChangeSchema = z.object({
  from_followers: z.number().int().nonnegative(),
  to_followers: z.number().int().nonnegative(),
  change: z.number().int(),
  /** ISO 8601 times of the two observations the change is measured between. */
  from: z.string(),
  to: z.string(),
  days: z.number().nonnegative(),
});
export type FollowerChange = z.infer<typeof FollowerChangeSchema>;

export const UsualResultsSchema = z.object({
  reliability: z.enum(["reliable", "limited", "insufficient"]),
  sample_size: z.number().int().nonnegative(),
  median_views: z.number().nullable(),
  window_days: z.number().int().positive(),
  computed_at: z.string(),
});
export type UsualResults = z.infer<typeof UsualResultsSchema>;

export const CreatorStatsSchema = z.object({
  /** Look-back window of the report, in days. */
  window_days: z.number().int().positive(),
  /** Posts of the account published inside the window that we could read (any type). */
  posts_read: z.number().int().nonnegative(),
  /** Original and quote posts inside the window with an observed view count. */
  posts_measured: z.number().int().nonnegative(),
  /** Measured posts old enough for their numbers to have settled (the "usual" figures use these). */
  posts_settled: z.number().int().nonnegative(),
  /** Posts we read that showed no view count. */
  posts_without_views: z.number().int().nonnegative(),
  /** Share (0–1) of the posts read that are original posts. */
  originals_share: z.number().min(0).max(1).nullable(),
  median_views: z.number().nullable(),
  best_views: z.number().nullable(),
  /** Interactions ÷ views on a typical settled post (0–1). */
  median_engagement_rate: z.number().nullable(),
  breakout_count: z.number().int().nonnegative(),
  /** High performers that are not simply this account's usual result. */
  high_performer_count: z.number().int().nonnegative(),
  emerging_count: z.number().int().nonnegative(),
  /** From the publication times of the account's most recent original posts. */
  posts_per_week: z.number().nullable(),
  /** Share (0–1) of settled posts whose views land between half and double the median. */
  consistency: z.number().min(0).max(1).nullable(),
  follower_count: z.number().int().nonnegative().nullable(),
  followers_observed_at: z.string().nullable(),
  /** Only between two real follower observations at least a day apart. */
  follower_change: FollowerChangeSchema.nullable(),
  /** Why the follower change is not shown (null when it is). */
  follower_change_note: z.string().nullable(),
  /** median_views ÷ follower_count, when both are known. */
  reach_per_follower: z.number().nullable(),
  /** Media types of the proven posts, most common first. */
  top_formats: z.array(z.object({ media_type: z.string(), count: z.number().int().positive() })),
  /** This account's usual results as stored for the qualification engine. */
  usual: UsualResultsSchema.nullable(),
});
export type CreatorStats = z.infer<typeof CreatorStatsSchema>;

/* ------------------------------------------------------------------------------------------------
 * Written assessment — AI-written, enforced by code, always presented as interpretation
 * ---------------------------------------------------------------------------------------------- */

const Refs = z.array(z.string().regex(/^P\d{1,3}$/));

export const CreatorAssessmentSchema = z.object({
  headline: z.string(),
  summary: z.string(),
  what_works: z.array(z.object({ observation: z.string().min(1), evidence: Refs.min(1) })),
  strengths: z.array(z.object({ point: z.string().min(1), evidence: Refs.min(1) })),
  improvements: z.array(z.object({ point: z.string().min(1), evidence: Refs })),
  themes: z.array(z.string().min(1)),
  recommendations: z.array(z.string().min(1)),
});
export type CreatorAssessment = z.infer<typeof CreatorAssessmentSchema>;

/* ------------------------------------------------------------------------------------------------
 * The report
 * ---------------------------------------------------------------------------------------------- */

export const CreatorProfileSnapshotSchema = z.object({
  handle: z.string(),
  display_name: z.string().nullable(),
  /** The public bio exactly as read. Untrusted text: render as text only. */
  bio: z.string().nullable(),
  followers: z.number().int().nonnegative().nullable(),
  following: z.number().int().nonnegative().nullable(),
  followers_observed_at: z.string().nullable(),
  url: z.string(),
});
export type CreatorProfileSnapshot = z.infer<typeof CreatorProfileSnapshotSchema>;

export const CreatorReportSchema = z.object({
  version: z.literal(1),
  handle: z.string(),
  profile: CreatorProfileSnapshotSchema,
  grade: GradeLetterSchema.nullable(),
  /** 0–100; null when there is no grade. */
  score: z.number().min(0).max(100).nullable(),
  /** Plain reason when there is no grade (null when there is one). */
  grade_reason: z.string().nullable(),
  dimensions: z.array(DimensionSchema),
  stats: CreatorStatsSchema,
  /** Up to 8 of the account's strongest posts: proven examples first, then early signals. */
  top_posts: z.array(EvidenceItemSchema),
  assessment: CreatorAssessmentSchema.nullable(),
  limitations: z.array(z.string()),
  /** When the newest number in the report was observed (ISO 8601). */
  observed_at: z.string(),
  generated_at: z.string(),
});
export type CreatorReport = z.infer<typeof CreatorReportSchema>;

/** A stored report, or null when the value is not a valid report. */
export function parseCreatorReport(value: unknown): CreatorReport | null {
  const parsed = CreatorReportSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The first limitation of every report. */
export const PUBLIC_DATA_LIMITATION = "Based on public posts we could read, not the account's private analytics.";

/* ------------------------------------------------------------------------------------------------
 * Public grade summary (creators.grade)
 * ---------------------------------------------------------------------------------------------- */

export const PublicGradeSummarySchema = z.object({
  grade: GradeLetterSchema.nullable(),
  score: z.number().min(0).max(100).nullable(),
  postsMeasured: z.number().int().nonnegative(),
  generated_at: z.string(),
});
export type PublicGradeSummary = z.infer<typeof PublicGradeSummarySchema>;

export function parsePublicGradeSummary(value: unknown): PublicGradeSummary | null {
  const parsed = PublicGradeSummarySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/* ------------------------------------------------------------------------------------------------
 * Views
 * ---------------------------------------------------------------------------------------------- */

export type CreatorReportStatus = "queued" | "running" | "complete" | "failed";

export type CreatorReportVia = "app" | "public" | "api" | "mcp" | "extension";

/** One report as its requester (or, for a visitor's report, anyone holding its id) sees it. */
export type CreatorReportView = {
  id: string;
  handle: string;
  status: CreatorReportStatus;
  /** What is happening right now, in plain words (null once finished). */
  stage: string | null;
  createdAt: string;
  completedAt: string | null;
  /** Present when status is "failed": a customer-safe explanation. */
  error: string | null;
  /** Present when status is "complete". */
  report: CreatorReport | null;
};

export type CreatorReportSummary = {
  id: string;
  handle: string;
  status: CreatorReportStatus;
  grade: GradeLetter | null;
  score: number | null;
  createdAt: string;
};

export type CreatorReportList = { items: CreatorReportSummary[]; nextCursor: string | null };

/** The customer's own reports on one handle over time. */
export type CreatorHistoryView = {
  handle: string;
  /** Oldest first. */
  reports: {
    reportId: string;
    date: string;
    grade: GradeLetter | null;
    score: number | null;
    stats: {
      postsMeasured: number;
      medianViews: number | null;
      bestViews: number | null;
      medianEngagementRate: number | null;
      postsPerWeek: number | null;
      breakouts: number;
      followers: number | null;
    };
  }[];
  /** Follower counts as actually observed, oldest first. Never interpolated. */
  followers: { observedAt: string; followers: number }[];
  /** Differences between consecutive reports: only where both reports measured the value. */
  changes: {
    fromReportId: string;
    toReportId: string;
    days: number;
    score: number | null;
    medianViews: number | null;
    followers: number | null;
    postsPerWeek: number | null;
    breakouts: number | null;
  }[];
};

export type PublicCreatorView = {
  handle: string;
  displayName: string | null;
  bio: string | null;
  followers: number | null;
  followersObservedAt: string | null;
  url: string;
  grade: PublicGradeSummary | null;
  /** This creator's usual results, from their own recent comparable posts. */
  usual: {
    medianViews: number | null;
    p25Views: number | null;
    p75Views: number | null;
    medianEngagementRate: number | null;
    postsPerWeek: number | null;
    sampleSize: number;
    windowDays: number;
    reliability: "reliable" | "limited" | "insufficient";
    computedAt: string;
  } | null;
  /** Up to 8 proven examples (Breakouts and High performers that stand out for this account). */
  examples: z.infer<typeof EvidenceItemSchema>[];
  /** Position in the voluntary rankings, when the creator is listed there. */
  ranking: { position: number; score: number; grade: GradeLetter } | null;
};

export type PublicCreatorListItem = { handle: string; displayName: string | null; grade: GradeLetter | null; updatedAt: string };

export type PublicCreatorList = { items: PublicCreatorListItem[]; nextCursor: string | null };

export type RankingItem = {
  handle: string;
  displayName: string | null;
  followers: number | null;
  grade: GradeLetter;
  score: number;
  updatedAt: string;
};

export type RankingList = { items: RankingItem[]; nextCursor: string | null };

/** A ranking entry the customer listed themselves. */
export type MyRankingEntry = {
  handle: string;
  status: "listed" | "removed";
  grade: GradeLetter | null;
  score: number | null;
  optedInAt: string;
  updatedAt: string;
};

export type VerificationStart = { handle: string; code: string; instructions: string };

export type VerificationResult = {
  handle: string;
  listed: boolean;
  /** What happened and what to do next, in plain words. */
  message: string;
  /** A creator report started because none existed yet (the listing shows once it completes). */
  reportId: string | null;
};
