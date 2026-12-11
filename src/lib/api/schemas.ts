/**
 * The public REST API's request and response shapes (docs/INTERFACES.md, section 2).
 *
 * These zod schemas are the single source of truth: request bodies and query strings are parsed
 * with them, the response mappers are typed against them, and the OpenAPI 3.1 document
 * (`./openapi.ts`) is generated from them. Response objects reuse the application's contracts
 * (EvidenceItem, Report, Finding bodies, DraftContent, CreatorReport) unchanged.
 *
 * Every field is snake_case; every timestamp is ISO 8601 in UTC; numbers we do not know are null.
 *
 * Pure: no I/O.
 */
import { z } from "zod";
import { CreatorReportSchema, GradeLetterSchema } from "@/lib/creators/types";
import { FindingBodySchema, FindingKindSchema } from "@/lib/feed/types";
import {
  AnswerDataSchema,
  BriefSchema,
  ClassificationSchema,
  DraftContentSchema,
  DraftKindSchema,
  DraftPlatformSchema,
  EvidenceItemSchema,
  MessageKindSchema,
  ProgressStepSchema,
  ReportSchema,
  RunPhaseSchema,
  RunQualitySchema,
  RunStatsSchema,
  RunStatusSchema,
} from "@/lib/research/types";

/* ------------------------------------------------------------------------------------------------
 * Small building blocks
 * ---------------------------------------------------------------------------------------------- */

/** An ISO 8601 timestamp in UTC, e.g. "2026-03-01T09:30:00.000Z". */
function timestamp(description = "ISO 8601 timestamp, UTC.") {
  return z.string().meta({ format: "date-time", description });
}

const Id = z.string().meta({ description: "Identifier (UUID)." });

/** Pages are at most this long; the feed allows longer pages. */
export const PAGE_MAX = 50;
export const FEED_PAGE_MAX = 100;

/* ------------------------------------------------------------------------------------------------
 * Errors
 * ---------------------------------------------------------------------------------------------- */

export const API_ERROR_CODES = [
  "invalid_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "conflict",
  "unprocessable",
  "rate_limited",
  "allowance_reached",
  "internal_error",
  "unavailable",
] as const;
export type ApiErrorCodeName = (typeof API_ERROR_CODES)[number];

export const ErrorSchema = z.object({
  error: z.object({
    code: z.enum(API_ERROR_CODES).meta({
      description:
        "invalid_request (400): the request could not be read (JSON, query string, page cursor). unauthorized (401): the API key is missing, unknown, revoked or expired. " +
        "forbidden (403): the key lacks the permission, or the account's email address is not confirmed yet. not_found (404): it does not exist, or it belongs to another account. " +
        "method_not_allowed (405). conflict (409): it is still being worked on. unprocessable (422): the request was read but a value is not acceptable. " +
        "rate_limited (429): too many requests, wait for Retry-After seconds. allowance_reached (429): today's allowance is used up; Retry-After says when it resets. " +
        "unavailable (503): paused or out of service for now. internal_error (500).",
    }),
    message: z.string().meta({ description: "What went wrong, in plain English. Safe to show to a person." }),
  }),
});
export type ErrorBody = z.infer<typeof ErrorSchema>;

/* ------------------------------------------------------------------------------------------------
 * Account
 * ---------------------------------------------------------------------------------------------- */

export const API_SCOPES = ["read", "research", "write"] as const;
export const ScopeSchema = z.enum(API_SCOPES);

export const ALLOWANCE_NAMES = ["research", "deep_research", "follow_ups", "creator_reports", "drafts", "api_research"] as const;

export const AllowanceSchema = z.object({
  kind: z.enum(ALLOWANCE_NAMES),
  label: z.string(),
  limit: z.number().int().nullable().meta({ description: "Units per day; null when there is no daily limit." }),
  used: z.number().int(),
  remaining: z.number().int().nullable().meta({ description: "Null when there is no daily limit." }),
  reset_at: timestamp("When the daily counter starts again (midnight UTC)."),
});
export type ApiAllowance = z.infer<typeof AllowanceSchema>;

export const RateLimitStateSchema = z.object({
  limit: z.number().int().meta({ description: "Requests per minute for the whole account, whichever key is used." }),
  remaining: z.number().int(),
  reset_at: timestamp("When the current minute's window ends."),
});

export const AccountSchema = z.object({
  email: z.string().nullable(),
  name: z.string().nullable().meta({ description: "The name on the profile, when one was given." }),
  email_confirmed: z.boolean(),
  scopes: z.array(ScopeSchema).meta({ description: "What this API key may do." }),
  allowances: z.array(AllowanceSchema),
  rate_limit: RateLimitStateSchema.nullable(),
});
export type ApiAccount = z.infer<typeof AccountSchema>;

/* ------------------------------------------------------------------------------------------------
 * Topics
 * ---------------------------------------------------------------------------------------------- */

export const TopicSchema = z.object({
  id: Id,
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: z.enum(["ready", "researching", "queued"]).meta({ description: "ready: it has current findings. researching: work on it is under way. queued: it waits for its turn." }),
  findings: z.number().int().meta({ description: "Current findings on the topic." }),
  added_by: z.enum(["onboarding", "research", "manual", "inferred"]),
  followed_at: timestamp().nullable(),
});
export type ApiTopic = z.infer<typeof TopicSchema>;

export const TopicListSchema = z.object({ data: z.array(TopicSchema), next_cursor: z.string().nullable() });

export const TopicFollowedSchema = z.object({
  status: z.literal("followed"),
  topic: TopicSchema,
  already_following: z.boolean(),
  research: z.enum(["started", "recent", "not_started"]).meta({
    description: "started: research on the topic was started. recent: it was researched recently. not_started: it waits for the regular schedule.",
  }),
});

export const TopicQueuedSchema = z.object({
  status: z.literal("queued").meta({ description: "A longer description of what you create: it is being turned into topics. GET /topics shows them when ready." }),
});

export type ApiTopicFollowed = z.infer<typeof TopicFollowedSchema>;

export const DeletedSchema = z.object({ id: z.string(), deleted: z.literal(true) });

/* ------------------------------------------------------------------------------------------------
 * Findings
 * ---------------------------------------------------------------------------------------------- */

const TopicRefSchema = z.object({ id: Id, slug: z.string(), name: z.string() });

export const FindingSchema = z.object({
  id: Id,
  kind: FindingKindSchema,
  topic: TopicRefSchema.nullable(),
  title: z.string(),
  summary: z.string(),
  body: FindingBodySchema,
  evidence_level: z.enum(["signal", "demonstrated"]).meta({ description: "signal: early. demonstrated: repeated by independent creators." }),
  independent_creators: z.number().int(),
  evidence_count: z.number().int(),
  score: z.number(),
  first_seen_at: timestamp(),
  last_confirmed_at: timestamp(),
  seen: z.boolean().nullable().meta({ description: "Whether you have seen it; null when not known." }),
  saved: z.boolean().nullable().meta({ description: "Whether you saved it; null when not known." }),
});
export type ApiFinding = z.infer<typeof FindingSchema>;

export const FindingListSchema = z.object({ data: z.array(FindingSchema), next_cursor: z.string().nullable() });

/* ------------------------------------------------------------------------------------------------
 * Library posts
 * ---------------------------------------------------------------------------------------------- */

export const CLASS_LABELS = ["Breakout", "High performer", "Emerging", "Discussion", "Low reach"] as const;
const ClassLabelSchema = z.enum(CLASS_LABELS).meta({ description: "The name of the post's class, to show as it is." });

export const LibraryPostSchema = z.object({
  id: Id,
  class_label: ClassLabelSchema,
  proven: z.boolean().meta({ description: "True only for a Breakout, or a High performer that stands out for its account." }),
  post: EvidenceItemSchema,
});
export type ApiLibraryPost = z.infer<typeof LibraryPostSchema>;

export const LibraryPostListSchema = z.object({ data: z.array(LibraryPostSchema), next_cursor: z.string().nullable() });

const nullableCount = z.number().nullable();

export const ObservationSchema = z.object({
  observed_at: timestamp(),
  views: nullableCount,
  likes: nullableCount,
  replies: nullableCount,
  reposts: nullableCount,
  quotes: nullableCount,
  bookmarks: nullableCount,
});

export const LibraryPostDetailSchema = LibraryPostSchema.extend({
  assessed_at: timestamp("When the post was last classed.").nullable(),
  observations: z.array(ObservationSchema).meta({ description: "The most recent accepted looks at the post's numbers (up to 20), oldest first." }),
});
export type ApiLibraryPostDetail = z.infer<typeof LibraryPostDetailSchema>;

/* ------------------------------------------------------------------------------------------------
 * Research
 * ---------------------------------------------------------------------------------------------- */

export const DepthSchema = z.enum(["quick", "standard", "deep"]);
export const OriginSchema = z.enum(["app", "api", "mcp", "extension"]);

export const ResearchStartedSchema = z.object({
  session_id: Id,
  run_id: Id.meta({ description: "Poll GET /research/runs/{run_id} until status is complete, partial, failed or cancelled." }),
  message_id: Id,
});

export const MessageAcceptedSchema = z.object({
  message_id: Id.meta({ description: "Poll GET /research/{session_id}: the reply appears as a later message." }),
  session_id: Id,
});

export const RunSchema = z.object({
  id: Id,
  session_id: Id.nullable(),
  question: z.string(),
  depth: DepthSchema,
  status: RunStatusSchema,
  phase: RunPhaseSchema,
  round: z.number().int(),
  progress: z.array(ProgressStepSchema),
  stats: RunStatsSchema,
  brief: BriefSchema.pick({ objective: true, mode: true, topic: true, window_days: true, assumptions: true }).nullable(),
  report: ReportSchema.nullable().meta({ description: "Present when status is complete or partial." }),
  quality: RunQualitySchema.nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable().meta({ description: "Present when status is failed." }),
  created_at: timestamp(),
  started_at: timestamp().nullable(),
  completed_at: timestamp().nullable(),
});
export type ApiRun = z.infer<typeof RunSchema>;

export const DraftSchema = z.object({
  id: Id,
  session_id: Id.nullable(),
  kind: DraftKindSchema,
  platform: DraftPlatformSchema.nullable(),
  title: z.string(),
  status: z.enum(["pending", "ready", "failed"]),
  content: DraftContentSchema.nullable().meta({ description: "Present when status is ready." }),
  created_at: timestamp(),
});
export type ApiDraft = z.infer<typeof DraftSchema>;

export const MessageSchema = z.object({
  id: Id,
  role: z.enum(["user", "assistant"]),
  kind: MessageKindSchema,
  text: z.string(),
  status: z.enum(["pending", "complete", "failed"]),
  run_id: Id.nullable(),
  answer: AnswerDataSchema.nullable(),
  draft: DraftSchema.nullable(),
  created_at: timestamp(),
});

const LastRunSchema = z.object({ id: Id, status: RunStatusSchema, phase: RunPhaseSchema });

export const SessionSummarySchema = z.object({
  id: Id,
  title: z.string(),
  is_saved: z.boolean(),
  status: z.enum(["active", "archived"]),
  preview: z.string(),
  last_run: LastRunSchema.nullable(),
  last_message_at: timestamp(),
  created_at: timestamp(),
});
export type ApiSessionSummary = z.infer<typeof SessionSummarySchema>;

export const SessionListSchema = z.object({ data: z.array(SessionSummarySchema), next_cursor: z.string().nullable() });

export const SessionSchema = z.object({
  id: Id,
  title: z.string(),
  is_saved: z.boolean(),
  status: z.enum(["active", "archived"]),
  origin: OriginSchema,
  created_at: timestamp(),
  messages: z.array(MessageSchema).meta({ description: "Oldest first." }),
  runs: z.array(RunSchema).meta({ description: "Every investigation in the session, oldest first, with its report when finished." }),
  busy: z
    .object({ run_id: Id.nullable(), message_id: Id.nullable() })
    .nullable()
    .meta({ description: "Something still being worked on; poll until this is null." }),
});
export type ApiSession = z.infer<typeof SessionSchema>;

/* ------------------------------------------------------------------------------------------------
 * Drafts
 * ---------------------------------------------------------------------------------------------- */

export const DraftAcceptedSchema = z.object({ draft_id: Id.meta({ description: "Poll GET /drafts/{draft_id} until status is ready or failed." }) });
export const DraftListSchema = z.object({ data: z.array(DraftSchema), next_cursor: z.string().nullable() });

/* ------------------------------------------------------------------------------------------------
 * Creators
 * ---------------------------------------------------------------------------------------------- */

export const CreatorReportAcceptedSchema = z.object({
  report_id: Id.meta({ description: "Poll GET /creators/reports/{report_id} until status is complete or failed." }),
  reused: z.boolean().meta({ description: "True when a recent report was reused (it uses no allowance)." }),
});

export const CreatorReportStatusSchema = z.object({
  id: Id,
  handle: z.string(),
  status: z.enum(["queued", "running", "complete", "failed"]),
  stage: z.string().nullable().meta({ description: "What is happening now, in plain words; null once finished." }),
  created_at: timestamp(),
  completed_at: timestamp().nullable(),
  error: z.string().nullable().meta({ description: "Present when status is failed." }),
  report: CreatorReportSchema.nullable().meta({ description: "Present when status is complete." }),
});
export type ApiCreatorReportStatus = z.infer<typeof CreatorReportStatusSchema>;

export const PublicCreatorSchema = z.object({
  handle: z.string(),
  display_name: z.string().nullable(),
  bio: z.string().nullable(),
  followers: z.number().nullable(),
  followers_observed_at: timestamp().nullable(),
  url: z.string(),
  grade: z
    .object({
      grade: GradeLetterSchema.nullable(),
      score: z.number().nullable(),
      posts_measured: z.number().int(),
      generated_at: timestamp(),
    })
    .nullable(),
  usual: z
    .object({
      median_views: z.number().nullable(),
      p25_views: z.number().nullable(),
      p75_views: z.number().nullable(),
      median_engagement_rate: z.number().nullable(),
      posts_per_week: z.number().nullable(),
      sample_size: z.number().int(),
      window_days: z.number().int(),
      reliability: z.enum(["reliable", "limited", "insufficient"]),
      computed_at: timestamp(),
    })
    .nullable()
    .meta({ description: "This creator's usual results, from their own recent comparable posts." }),
  examples: z.array(EvidenceItemSchema).meta({ description: "Up to 8 proven examples." }),
  ranking: z.object({ position: z.number().int(), score: z.number(), grade: GradeLetterSchema }).nullable(),
});
export type ApiPublicCreator = z.infer<typeof PublicCreatorSchema>;

/* ------------------------------------------------------------------------------------------------
 * Saved items
 * ---------------------------------------------------------------------------------------------- */

export const SavedPostSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("available"),
    post_id: Id,
    url: z.string(),
    class_label: ClassLabelSchema,
    proven: z.boolean(),
    observed_at: timestamp("When the numbers were observed.").nullable(),
    evidence: EvidenceItemSchema,
  }),
  z.object({
    state: z.literal("measuring"),
    post_id: Id,
    url: z.string(),
    handle: z.string(),
    display_name: z.string().nullable(),
    text: z.string(),
    posted_at: timestamp(),
    message: z.string(),
  }),
  z.object({ state: z.literal("unavailable"), post_id: Id.nullable(), message: z.string() }),
]);

export const SavedFindingSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("current"), finding_id: Id, finding: FindingSchema }),
  z.object({
    state: z.literal("no_longer_current"),
    finding_id: Id,
    title: z.string(),
    kind: FindingKindSchema.nullable(),
    topic: TopicRefSchema.nullable(),
    message: z.string(),
  }),
  z.object({ state: z.literal("unavailable"), finding_id: Id.nullable(), message: z.string() }),
]);

export const SavedResearchSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("available"),
    session_id: Id,
    title: z.string(),
    status: z.enum(["active", "archived"]),
    last_run: LastRunSchema.nullable(),
    last_message_at: timestamp(),
  }),
  z.object({ state: z.literal("unavailable"), session_id: Id.nullable(), message: z.string() }),
]);

export const SavedDraftSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("available"),
    draft_id: Id,
    session_id: Id.nullable(),
    title: z.string(),
    kind: DraftKindSchema,
    platform: DraftPlatformSchema.nullable(),
    status: z.enum(["pending", "ready", "failed"]),
    created_at: timestamp(),
  }),
  z.object({ state: z.literal("unavailable"), draft_id: Id.nullable(), message: z.string() }),
]);

const savedBase = {
  id: Id,
  note: z.string().nullable(),
  tags: z.array(z.string()),
  source: z.enum(["app", "extension", "api", "mcp"]),
  saved_at: timestamp(),
};

export const SavedItemSchema = z.discriminatedUnion("kind", [
  z.object({ ...savedBase, kind: z.literal("post"), post: SavedPostSchema }),
  z.object({ ...savedBase, kind: z.literal("finding"), finding: SavedFindingSchema }),
  z.object({ ...savedBase, kind: z.literal("research"), research: SavedResearchSchema }),
  z.object({ ...savedBase, kind: z.literal("draft"), draft: SavedDraftSchema }),
]);
export type ApiSavedItem = z.infer<typeof SavedItemSchema>;

export const SavedListSchema = z.object({ data: z.array(SavedItemSchema), next_cursor: z.string().nullable() });

/* ------------------------------------------------------------------------------------------------
 * Request bodies
 * ---------------------------------------------------------------------------------------------- */

const text = (field: string, max: number) =>
  z.string({ error: `“${field}” is required and must be text.` }).max(max, { error: `“${field}” can be up to ${max.toLocaleString("en-US")} characters.` });

const optionalId = (field: string) => z.string({ error: `“${field}” must be text.` }).max(200, { error: `“${field}” is not a valid id.` }).optional();

export const TopicBodySchema = z
  .object({
    name: text("name", 1500).meta({
      description: "A short subject (up to six words) is followed at once; a longer description of what you create is turned into topics in the background.",
    }),
  })
  .meta({ description: "A subject to follow." });

export const ResearchBodySchema = z.object({
  question: text("question", 2000).meta({ description: "3 to 2,000 characters." }),
  depth: DepthSchema.optional().meta({ description: "Defaults to standard." }),
  session_id: optionalId("session_id").meta({ description: "Continue this session; a new one is started when omitted." }),
});
export type ResearchBody = z.infer<typeof ResearchBodySchema>;

export const MessageBodySchema = z.object({
  text: text("text", 2000).meta({ description: "A follow-up question or a request for content, up to 2,000 characters." }),
});

export const InvestigateBodySchema = z.object({
  post_url: text("post_url", 500).meta({ description: "The link to one post on X, e.g. https://x.com/name/status/1234567890123456789." }),
  question: text("question", 2000).optional().meta({ description: "What you want to know about the post. A general question is asked when omitted." }),
});

export const CreatorReportBodySchema = z.object({
  handle: text("handle", 300).meta({ description: "A public X handle (@name), or a link to the account's profile." }),
});

const SAVE_TARGETS = ["post_url", "post_id", "finding_id", "session_id", "draft_id"] as const;

export const SavedBodySchema = z
  .object({
    post_url: text("post_url", 500).optional().meta({ description: "A link to a post on X. A post we have not measured yet is read at once (a confirmed email address is needed; up to 40 a day)." }),
    post_id: optionalId("post_id").meta({ description: "A post from GET /posts (its id), or an X post id." }),
    finding_id: optionalId("finding_id"),
    session_id: optionalId("session_id").meta({ description: "One of your research sessions." }),
    draft_id: optionalId("draft_id").meta({ description: "One of your drafts." }),
    note: z.string({ error: "“note” must be text or null." }).max(2000, { error: "“note” can be up to 500 characters." }).nullable().optional().meta({ description: "Up to 500 characters." }),
    tags: z
      .array(z.string({ error: "Each tag must be text." }).max(100, { error: "Tags can be up to 24 characters." }), { error: "“tags” must be a list of text." })
      .max(20, { error: "An item can have up to 8 tags." })
      .optional()
      .meta({ description: "Up to 8 tags of up to 24 characters." }),
  })
  .refine((body) => SAVE_TARGETS.filter((key) => body[key] !== undefined).length === 1, {
    error: "Give exactly one of post_url, post_id, finding_id, session_id or draft_id.",
  })
  .meta({ description: "Exactly one of post_url, post_id, finding_id, session_id or draft_id, with an optional note and tags. Saving the same thing again returns the same item." });
export type SavedBody = z.infer<typeof SavedBodySchema>;

export const DraftBodySchema = z
  .object({
    session_id: optionalId("session_id").meta({ description: "Build on this research session's latest report…" }),
    finding_id: optionalId("finding_id").meta({ description: "…or on this finding." }),
    kind: DraftKindSchema,
    platform: DraftPlatformSchema.optional(),
    count: z.number({ error: "“count” must be a whole number from 1 to 31." }).int({ error: "“count” must be a whole number from 1 to 31." }).min(1).max(31).optional(),
    instructions: text("instructions", 1000).optional().meta({ description: "What you want, in your own words (up to 1,000 characters)." }),
  })
  .refine((body) => (body.session_id === undefined) !== (body.finding_id === undefined), { error: "Give exactly one of session_id or finding_id." })
  .meta({ description: "Exactly one of session_id or finding_id." });
export type DraftBody = z.infer<typeof DraftBodySchema>;

/* ------------------------------------------------------------------------------------------------
 * Query strings
 * ---------------------------------------------------------------------------------------------- */

function limitParam(max: number) {
  return z.coerce
    .number({ error: `“limit” must be a whole number from 1 to ${max}.` })
    .int({ error: `“limit” must be a whole number from 1 to ${max}.` })
    .min(1, { error: `“limit” must be a whole number from 1 to ${max}.` })
    .max(max, { error: `“limit” must be a whole number from 1 to ${max}.` })
    .optional()
    .meta({ description: `Items per page, 1 to ${max} (default 20).` });
}

const cursorParam = z.string().max(1000, { error: "That page cursor is not valid." }).optional().meta({ description: "next_cursor of the previous page." });

/** A date (2026-03-01) or a date and time (2026-03-01T09:00:00Z). */
const sinceParam = z
  .string()
  .max(40)
  .refine((value) => /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(value) && Number.isFinite(Date.parse(value)), {
    error: "“since” must be a date such as 2026-03-01 or a time such as 2026-03-01T09:00:00Z.",
  })
  .transform((value) => new Date(value))
  .optional()
  .meta({ description: "ISO 8601 date or date-time." });

function listParam<T extends string>(values: readonly T[], field: string) {
  return z
    .string()
    .max(500)
    .transform((value, ctx) => {
      const parts = [...new Set(value.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean))];
      const bad = parts.find((part) => !(values as readonly string[]).includes(part));
      if (bad !== undefined) {
        ctx.issues.push({ code: "custom", input: value, message: `“${field}” accepts ${values.join(", ")} (comma-separated).` });
        return z.NEVER;
      }
      return parts as T[];
    })
    .optional()
    .meta({ description: `Comma-separated: ${values.join(", ")}.` });
}

export const PageQuerySchema = z.object({ limit: limitParam(PAGE_MAX), cursor: cursorParam });

export const FeedQuerySchema = z.object({
  kind: listParam(FindingKindSchema.options, "kind"),
  topic: z.string().max(200).optional().meta({ description: "A topic id or slug: one you follow, or one with a public page." }),
  since: sinceParam,
  limit: limitParam(FEED_PAGE_MAX),
  cursor: cursorParam,
});

/** Class names accepted by GET /posts. "breakout" is the customer name of verified_outlier. */
export const POST_CLASS_PARAMS = ["breakout", "high_performer", "emerging", "discussion"] as const;

export const PostsQuerySchema = z.object({
  q: z.string().max(200, { error: "“q” can be up to 200 characters." }).optional().meta({ description: "Words to look for in the posts' text." }),
  topic: z.string().max(200).optional().meta({ description: "A topic id or slug: one you follow, or one with a public page." }),
  class: listParam(POST_CLASS_PARAMS, "class"),
  since: sinceParam.meta({ description: "Only posts published at or after this date (ISO 8601)." }),
  limit: limitParam(PAGE_MAX),
  cursor: cursorParam,
});

const booleanParam = (field: string) =>
  z
    .enum(["true", "false"], { error: `“${field}” must be true or false.` })
    .transform((value) => value === "true")
    .optional();

export const ResearchListQuerySchema = z.object({
  saved: booleanParam("saved").meta({ description: "Only saved (true) or only unsaved (false) sessions." }),
  status: z.enum(["active", "archived"], { error: "“status” must be active or archived." }).optional().meta({ description: "Defaults to active." }),
  limit: limitParam(PAGE_MAX),
  cursor: cursorParam,
});

export const SavedQuerySchema = z.object({
  kind: z.enum(["post", "finding", "research", "draft"], { error: "“kind” must be post, finding, research or draft." }).optional(),
  tag: z.string().max(100).optional(),
  q: z.string().max(200).optional().meta({ description: "Words to look for in notes, tags, titles and saved posts." }),
  limit: limitParam(PAGE_MAX),
  cursor: cursorParam,
});

export const DraftsQuerySchema = z.object({
  session_id: z.string().max(200).optional().meta({ description: "Only drafts built on this research session." }),
  limit: limitParam(PAGE_MAX),
  cursor: cursorParam,
});

export const EmptyQuerySchema = z.object({});

/* ------------------------------------------------------------------------------------------------
 * Labels shared with the mappers
 * ---------------------------------------------------------------------------------------------- */

/** Customer names of the classes (the same words the app uses). */
export const CLASS_LABEL_BY_CLASS: Record<z.infer<typeof ClassificationSchema>, (typeof CLASS_LABELS)[number]> = {
  verified_outlier: "Breakout",
  high_performer: "High performer",
  emerging: "Emerging",
  discussion: "Discussion",
  unqualified: "Low reach",
};
