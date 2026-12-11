/**
 * Contracts for findings — what background research (and customer research) has established.
 * The Intelligence dashboard, digests, the API and MCP all render these shapes.
 *
 * Pure: safe to import from client components.
 */
import { z } from "zod";
import { EvidenceItemSchema } from "@/lib/research/types";

export const FindingKindSchema = z.enum([
  "standout_post",
  "emerging_topic",
  "trend",
  "pattern",
  "audience_voice",
  "debate",
  "opportunity",
  "creator_to_watch",
]);
export type FindingKind = z.infer<typeof FindingKindSchema>;

export const FINDING_KIND_LABEL: Record<FindingKind, string> = {
  standout_post: "Standout post",
  emerging_topic: "Emerging subject",
  trend: "Trend",
  pattern: "What keeps working",
  audience_voice: "From the audience",
  debate: "Debate",
  opportunity: "Idea for you",
  creator_to_watch: "Creator to watch",
};

const evidence = z.array(EvidenceItemSchema).max(8);

export const StandoutPostBodySchema = z.object({
  kind: z.literal("standout_post"),
  /** Why it matters to someone creating in this niche (interpretation). */
  takeaway: z.string(),
  evidence, // exactly one post
});

export const EmergingTopicBodySchema = z.object({
  kind: z.literal("emerging_topic"),
  description: z.string(),
  /** Plain-words statement of what the signal rests on (written by code). */
  basis: z.string(),
  evidence,
});

export const TrendBodySchema = z.object({
  kind: z.literal("trend"),
  description: z.string(),
  basis: z.string(),
  evidence,
});

export const PatternBodySchema = z.object({
  kind: z.literal("pattern"),
  pattern_kind: z.enum(["hook", "topic", "angle", "format", "structure", "emotion", "timing", "narrative"]),
  observed: z.string(),
  interpretation: z.string(),
  evidence,
});

export const AudienceVoiceBodySchema = z.object({
  kind: z.literal("audience_voice"),
  voice_kind: z.enum(["frustration", "question", "desire", "objection", "belief"]),
  insight: z.string(),
  evidence,
});

export const DebateBodySchema = z.object({
  kind: z.literal("debate"),
  positions: z.array(z.string()).max(4),
  evidence,
});

export const OpportunityBodySchema = z.object({
  kind: z.literal("opportunity"),
  topic: z.string(),
  hook: z.string(),
  format: z.string(),
  audience: z.string(),
  why: z.string(),
  original_angle: z.string(),
  evidence,
});

export const CreatorToWatchBodySchema = z.object({
  kind: z.literal("creator_to_watch"),
  handle: z.string(),
  display_name: z.string().nullable(),
  followers: z.number().nullable(),
  why: z.string(),
  /** Measured facts only. */
  stats: z.object({
    breakouts: z.number().int(),
    posts_measured: z.number().int(),
    median_views: z.number().nullable(),
    best_views: z.number().nullable(),
  }),
  evidence,
});

export const FindingBodySchema = z.discriminatedUnion("kind", [
  StandoutPostBodySchema,
  EmergingTopicBodySchema,
  TrendBodySchema,
  PatternBodySchema,
  AudienceVoiceBodySchema,
  DebateBodySchema,
  OpportunityBodySchema,
  CreatorToWatchBodySchema,
]);
export type FindingBody = z.infer<typeof FindingBodySchema>;

/** A finding as surfaces receive it. */
export type Finding = {
  id: string;
  kind: FindingKind;
  topic: { id: string; slug: string; name: string } | null;
  title: string;
  summary: string;
  body: FindingBody;
  /** "signal" = early; "demonstrated" = repeated, independent evidence. */
  evidenceLevel: "signal" | "demonstrated";
  independentCreators: number;
  evidenceCount: number;
  score: number;
  firstSeenAt: string;
  lastConfirmedAt: string;
  /** Per-customer state, when loaded for a customer. */
  seen?: boolean;
  saved?: boolean;
};

/** The personal daily briefing ("What should I know and create today?"). */
export const DailyBriefContentSchema = z.object({
  /** One or two sentences: the most important thing today. */
  headline: z.string(),
  /** What to know: each item points at a finding. */
  know: z.array(z.object({ finding_id: z.string(), line: z.string() })).max(6),
  /** What to create: tailored ideas, each grounded in findings. */
  create: z
    .array(
      z.object({
        title: z.string(),
        idea: z.string(),
        hook: z.string(),
        format: z.string(),
        finding_ids: z.array(z.string()).max(4),
      }),
    )
    .max(4),
});
export type DailyBriefContent = z.infer<typeof DailyBriefContentSchema>;

/** Everything the Intelligence dashboard needs for one customer. */
export type TodayView = {
  /** Topics the customer follows. */
  topics: Array<{ id: string; slug: string; name: string; status: "ready" | "researching" | "queued" }>;
  brief: { date: string; content: DailyBriefContent } | null;
  standouts: Finding[];
  momentum: Finding[]; // emerging_topic + trend
  patterns: Finding[];
  voices: Finding[]; // audience_voice + debate
  opportunities: Finding[];
  creators: Finding[];
  /** True while first-time research for this customer's topics is still running. */
  warmingUp: boolean;
  /** When the newest finding was confirmed. */
  freshAsOf: string | null;
};
