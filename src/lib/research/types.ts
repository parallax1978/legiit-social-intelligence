/**
 * Contracts of the research engine.
 *
 * These schemas are the interface between the engine (which produces them), the
 * database (which stores them as JSON) and every surface that renders them
 * (workspace, dashboard, shared pages, emails, REST API, MCP).
 *
 * Pure: safe to import from client components.
 */
import { z } from "zod";

/* ------------------------------------------------------------------------------------------------
 * Brief — what the planner understood the customer to be asking
 * ---------------------------------------------------------------------------------------------- */

export const ResearchModeSchema = z.enum([
  "discover_content", // what is working / proven examples
  "trend_scan", // what is emerging
  "audience_voice", // what people are saying, asking, struggling with
  "creator_scan", // who to learn from
  "post_investigation", // why did this specific post work / is it really a breakout
  "general",
]);
export type ResearchMode = z.infer<typeof ResearchModeSchema>;

export const WantSchema = z.enum(["examples", "patterns", "trends", "audience", "debates", "creators", "opportunities"]);
export type Want = z.infer<typeof WantSchema>;

export const BriefSchema = z.object({
  /** One-sentence restatement of the goal, in the customer's terms. */
  objective: z.string().min(1).max(400),
  mode: ResearchModeSchema,
  topic: z.object({
    /** Short human name of the subject, e.g. "Technical SEO". */
    name: z.string().min(1).max(80),
    /** What the subject covers, in one or two sentences. */
    description: z.string().max(600),
  }),
  /** The definition of "on topic" used to judge every post. Semantic, not keyword-based. */
  relevance: z.object({
    scope: z.string().min(1).max(800),
    include: z.array(z.string().max(160)).max(12),
    /** Look-alike subjects that must be rejected (e.g. gardening "seeds" for a search-engine question). */
    exclude: z.array(z.string().max(160)).max(12),
  }),
  audience: z.string().max(300).nullable(),
  /** How far back to look. */
  window_days: z.number().int().min(1).max(365),
  language: z.string().min(2).max(8),
  wants: z.array(WantSchema).min(1),
  /** Public handles the customer named explicitly. */
  handles: z.array(z.string()).max(20),
  /** Post URLs the customer supplied. */
  post_urls: z.array(z.string()).max(10),
  /** Things the planner assumed because the question did not say. Shown to the customer. */
  assumptions: z.array(z.string().max(240)).max(6),
});
export type Brief = z.infer<typeof BriefSchema>;

/* ------------------------------------------------------------------------------------------------
 * Angle — one distinct way of searching
 * ---------------------------------------------------------------------------------------------- */

export const AngleIntentSchema = z.enum([
  "top_content", // posts that performed strongly
  "rising_content", // recent posts gaining early traction
  "lesser_known", // strong posts from smaller accounts
  "audience_voice", // questions, complaints, wishes
  "debate", // contested opinions
  "creators", // who is consistently good on this subject
  "adjacent", // neighbouring vocabulary / sub-topics
  "specific", // a named creator or post
]);
export type AngleIntent = z.infer<typeof AngleIntentSchema>;

export const AngleSchema = z.object({
  /** Short unique slug within the run. */
  key: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,40}$/),
  /** Customer-readable description, e.g. "Technical SEO walkthroughs that took off". */
  purpose: z.string().min(1).max(160),
  intent: AngleIntentSchema,
  /** What to look for and what to avoid, written for the searching model. */
  instructions: z.string().min(1).max(1200),
  /** Starting queries. X search operators are allowed. The searching model may add its own. */
  queries: z.array(z.string().max(200)).max(6),
  /** YYYY-MM-DD, inclusive. Null = engine default from the brief's window. */
  from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  /** Restrict to these handles (max 20). Mutually exclusive with exclude_handles. */
  allow_handles: z.array(z.string()).max(20),
  /** Leave these handles out (max 20) — used to get past accounts that dominate results. */
  exclude_handles: z.array(z.string()).max(20),
  /** Background lens this angle serves, if any. */
  lens: z.string().nullable(),
});
export type Angle = z.infer<typeof AngleSchema>;

/* ------------------------------------------------------------------------------------------------
 * Evidence — a frozen snapshot of one post as it was when the report was written
 * ---------------------------------------------------------------------------------------------- */

export const ClassificationSchema = z.enum(["verified_outlier", "high_performer", "emerging", "discussion", "unqualified"]);

const nullableCount = z.number().nonnegative().nullable();

export const EvidenceItemSchema = z.object({
  /** Short id used in report text, e.g. "P3". Unique within a report. */
  alias: z.string().regex(/^P\d{1,3}$/),
  post_id: z.string(),
  platform: z.literal("x"),
  platform_post_id: z.string(),
  url: z.string(),
  handle: z.string(),
  display_name: z.string().nullable(),
  followers: nullableCount,
  /** The post's text exactly as retrieved. */
  text: z.string(),
  post_type: z.enum(["original", "reply", "quote", "repost", "unknown"]),
  media_type: z.enum(["none", "image", "video", "link", "poll", "unknown"]),
  /** Publication time (decoded from the post id). ISO 8601. */
  posted_at: z.string(),
  /** When the numbers below were observed. ISO 8601. */
  observed_at: z.string().nullable(),
  metrics: z.object({
    views: nullableCount,
    likes: nullableCount,
    replies: nullableCount,
    reposts: nullableCount,
    quotes: nullableCount,
    bookmarks: nullableCount,
  }),
  classification: ClassificationSchema,
  score: z.number(),
  /** One factual sentence about the observed performance (from the qualification engine). */
  performance: z.string(),
  facts: z.object({
    age_hours: z.number().nullable(),
    engagement_rate: z.number().nullable(),
    follower_reach: z.number().nullable(),
    baseline_median_views: z.number().nullable(),
    baseline_sample: z.number().nullable(),
    baseline_reliability: z.enum(["reliable", "limited", "insufficient"]).nullable(),
    outlier_ratio: z.number().nullable(),
    niche_percentile: z.number().nullable(),
    observed_velocity: z.number().nullable(),
    observation_count: z.number().nullable(),
  }),
  flags: z.object({
    typical_for_account: z.boolean(),
    large_account_unverified: z.boolean(),
    still_growing: z.boolean(),
    exceptional: z.boolean(),
    small_account: z.boolean(),
    views_unavailable: z.boolean(),
    weak_engagement: z.boolean(),
  }),
  /** Relevance to the question (0–1), judged on the post's content. */
  relevance: z.number().min(0).max(1).nullable(),
  /** How the report uses this post. */
  role: z.enum(["example", "emerging", "discussion"]),
  /** AI reading of the post's construction. Always presented as interpretation. */
  analysis: z
    .object({
      hook: z.string().nullable(),
      hook_type: z.string().nullable(),
      format: z.string().nullable(),
      angle: z.string().nullable(),
    })
    .nullable(),
  evidence_kind: z.enum(["provider_reported", "corroborated"]),
});
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

/* ------------------------------------------------------------------------------------------------
 * Report — the structured result of a research run
 * ---------------------------------------------------------------------------------------------- */

const refs = z.array(z.string().regex(/^P\d{1,3}$/)).max(12);

export const PatternKindSchema = z.enum(["hook", "topic", "angle", "format", "structure", "emotion", "timing", "narrative"]);

export const ReportSchema = z.object({
  version: z.literal(1),
  headline: z.string().min(1).max(160),
  /** The direct answer to the question: short paragraphs, plain language, references like [P3]. */
  answer: z.string().min(1),
  /** How much weight the evidence can bear. Set by code from the evidence tally, not by the model. */
  confidence: z.enum(["strong", "moderate", "limited"]),
  key_findings: z.array(
    z.object({
      title: z.string().max(140),
      detail: z.string(),
      evidence: refs,
    }),
  ),
  patterns: z.array(
    z.object({
      name: z.string().max(120),
      kind: PatternKindSchema,
      /** What can be seen in the posts (fact). */
      observed: z.string(),
      /** Why it may be working (interpretation). */
      interpretation: z.string(),
      evidence: refs,
      /** Counted by code from the evidence. */
      independent_creators: z.number().int().nonnegative(),
      /** "repeated" only when enough independent creators show it; otherwise a single example. */
      strength: z.enum(["repeated", "single_example"]),
    }),
  ),
  trends: z.array(
    z.object({
      name: z.string().max(120),
      /** Decided by code. "demonstrated_growth" needs growth evidence, not just several posts. */
      status: z.enum(["emerging_signal", "demonstrated_growth"]),
      description: z.string(),
      /** The evidence the status rests on, in plain words (written by code). */
      basis: z.string(),
      evidence: refs,
      independent_creators: z.number().int().nonnegative(),
    }),
  ),
  audience: z.array(
    z.object({
      insight: z.string(),
      kind: z.enum(["frustration", "question", "desire", "objection", "belief"]),
      evidence: refs,
    }),
  ),
  debates: z.array(
    z.object({
      topic: z.string().max(160),
      positions: z.array(z.string()).max(4),
      evidence: refs,
    }),
  ),
  opportunities: z.array(
    z.object({
      title: z.string().max(140),
      topic: z.string(),
      hook: z.string(),
      format: z.string(),
      audience: z.string(),
      /** Why this is an opportunity, tied to the evidence. */
      why: z.string(),
      /** How to make it the customer's own rather than a copy. */
      original_angle: z.string(),
      evidence: refs,
    }),
  ),
  creators: z.array(
    z.object({
      handle: z.string(),
      why: z.string(),
      evidence: refs,
    }),
  ),
  /** Honest statements of what the research could not establish. */
  limitations: z.array(z.string()),
  /** Suggested next questions. */
  followups: z.array(z.string().max(200)).max(5),
  /** Every post referenced above, frozen as observed. */
  evidence: z.array(EvidenceItemSchema),
  /** Search window actually covered. */
  window: z.object({ from: z.string(), to: z.string() }),
  generated_at: z.string(),
});
export type Report = z.infer<typeof ReportSchema>;

/** The part of the report the writing model produces. Code adds the rest. */
export const ReportDraftSchema = ReportSchema.omit({
  version: true,
  confidence: true,
  evidence: true,
  window: true,
  generated_at: true,
}).extend({
  patterns: z.array(ReportSchema.shape.patterns.element.omit({ independent_creators: true, strength: true })),
  trends: z.array(ReportSchema.shape.trends.element.omit({ independent_creators: true, status: true, basis: true })),
});
export type ReportDraft = z.infer<typeof ReportDraftSchema>;

/* ------------------------------------------------------------------------------------------------
 * Run bookkeeping
 * ---------------------------------------------------------------------------------------------- */

export const RunStatusSchema = z.enum(["queued", "running", "complete", "partial", "failed", "cancelled"]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunPhaseSchema = z.enum(["planning", "searching", "evaluating", "refining", "verifying", "writing", "done"]);
export type RunPhase = z.infer<typeof RunPhaseSchema>;

/** One line of the customer-facing progress timeline. */
export const ProgressStepSchema = z.object({
  key: z.string(),
  /** Plain-language description, e.g. "Searching X from 4 angles". */
  label: z.string(),
  status: z.enum(["active", "done", "skipped", "failed"]),
  detail: z.string().nullable(),
  at: z.string(),
});
export type ProgressStep = z.infer<typeof ProgressStepSchema>;

export const RunStatsSchema = z.object({
  searches: z.number().int().default(0),
  searches_reused: z.number().int().default(0),
  posts_seen: z.number().int().default(0),
  posts_new: z.number().int().default(0),
  from_library: z.number().int().default(0),
  relevant: z.number().int().default(0),
  rejected_off_topic: z.number().int().default(0),
  rejected_integrity: z.number().int().default(0),
  breakouts: z.number().int().default(0),
  high_performers: z.number().int().default(0),
  emerging: z.number().int().default(0),
  discussions: z.number().int().default(0),
  proven: z.number().int().default(0),
  proven_creators: z.number().int().default(0),
  creators: z.number().int().default(0),
  baselines: z.number().int().default(0),
  rounds: z.number().int().default(0),
});
export type RunStats = z.infer<typeof RunStatsSchema>;

export const RunQualitySchema = z.object({
  /** The evidence met the policy's targets. */
  sufficient: z.boolean(),
  reasons: z.array(z.string()),
  limitations: z.array(z.string()),
});
export type RunQuality = z.infer<typeof RunQualitySchema>;

/* ------------------------------------------------------------------------------------------------
 * Conversation
 * ---------------------------------------------------------------------------------------------- */

export const MessageKindSchema = z.enum(["question", "report", "answer", "content", "notice"]);
export type MessageKind = z.infer<typeof MessageKindSchema>;

/** Payload of an assistant "answer" message (a follow-up answered from existing evidence). */
export const AnswerDataSchema = z.object({
  text: z.string(),
  evidence: z.array(EvidenceItemSchema),
  /** True when the answer needed nothing beyond evidence already gathered. */
  from_existing_evidence: z.boolean(),
  followups: z.array(z.string()).max(5),
});
export type AnswerData = z.infer<typeof AnswerDataSchema>;

/* ------------------------------------------------------------------------------------------------
 * Generated content
 * ---------------------------------------------------------------------------------------------- */

export const DraftKindSchema = z.enum(["post", "thread", "hooks", "angles", "video_concept", "script", "image_concept", "calendar"]);
export type DraftKind = z.infer<typeof DraftKindSchema>;

export const DraftPlatformSchema = z.enum(["x", "linkedin", "instagram", "tiktok", "youtube", "facebook", "threads", "any"]);
export type DraftPlatform = z.infer<typeof DraftPlatformSchema>;

export const DraftItemSchema = z.object({
  /** Short label, e.g. "Option 1" or "Monday". */
  label: z.string().max(80),
  /** The content itself. */
  body: z.string(),
  /** Optional production notes (visual direction, shot list, posting time…). */
  notes: z.string().nullable(),
  /** Which research evidence informed this item. */
  evidence: refs,
});
export type DraftItem = z.infer<typeof DraftItemSchema>;

export const DraftContentSchema = z.object({
  items: z.array(DraftItemSchema).min(1).max(31),
  /** How the drafts use the research, in one or two sentences. */
  rationale: z.string(),
  /** Frozen copies of the posts referenced, so the draft stands on its own. */
  evidence: z.array(EvidenceItemSchema),
});
export type DraftContent = z.infer<typeof DraftContentSchema>;

export const DRAFT_KIND_LABEL: Record<DraftKind, string> = {
  post: "Posts",
  thread: "Thread",
  hooks: "Hooks",
  angles: "Angles",
  video_concept: "Video concepts",
  script: "Script",
  image_concept: "Image concepts",
  calendar: "Content calendar",
};

export const DRAFT_PLATFORM_LABEL: Record<DraftPlatform, string> = {
  x: "X",
  linkedin: "LinkedIn",
  instagram: "Instagram",
  tiktok: "TikTok",
  youtube: "YouTube",
  facebook: "Facebook",
  threads: "Threads",
  any: "Any platform",
};
