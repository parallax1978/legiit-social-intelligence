/**
 * Contracts of the provider layer (`src/lib/xai`).
 *
 * `ResearchProvider` is implemented twice: by the real Grok client (`grok.ts`) and by the
 * deterministic fake used in local end-to-end tests (`fake.ts`). Everything outside `src/lib/xai`
 * calls the functions exported from `ops.ts`, which have exactly these signatures.
 *
 * Types only — no I/O.
 */
import type { RawPostCandidate } from "@/lib/intel/validate";
import type {
  Angle,
  AngleIntent,
  Brief,
  DraftItem,
  DraftKind,
  DraftPlatform,
  EvidenceItem,
  ReportDraft,
} from "@/lib/research/types";

export type CallOrigin = "user" | "agent" | "system" | "api" | "mcp" | "extension" | "admin";

/** Value stored in provider_calls.operation. */
export type Operation =
  | "plan"
  | "refine"
  | "search"
  | "baseline"
  | "profile"
  | "refresh"
  | "relevance"
  | "analysis"
  | "synthesis"
  | "route"
  | "answer"
  | "content"
  | "topics"
  | "lens"
  | "brief"
  | "grade"
  | "probe";

/** Who caused a provider call. Written to the ledger with every request. */
export type CallContext = {
  origin: CallOrigin;
  userId?: string | null;
  runId?: string | null;
  jobId?: string | null;
  /** Background agent key when origin is "agent". */
  lens?: string | null;
  /** Aborts the request (job deadline or cancellation). */
  signal?: AbortSignal;
};

export type OpResult<T> = {
  data: T;
  /** provider_calls.id of the ledger row for this request. */
  callId: string;
  /** Cost of this request in USD (provider-reported when available, otherwise estimated; 0 when unknown). */
  costUsd: number;
  costSource: "provider_reported" | "estimated" | "unknown";
  model: string;
  durationMs: number;
};

/* ------------------------------------------------------------------------------------------------
 * Search-type operations (they use Grok's live X search)
 * ---------------------------------------------------------------------------------------------- */

export type SearchLeads = {
  /** Queries the searching model thinks would be worth trying next. */
  next_queries: string[];
  /** Neighbouring subjects it noticed. Generic subject names. */
  related_topics: string[];
  /** Handles (without @) that looked consistently strong on the subject. */
  creators: string[];
};

/** A public profile as transcribed by the model. Every field is unverified until validated. */
export type ProfileCandidate = {
  handle?: unknown;
  displayName?: unknown;
  bio?: unknown;
  followers?: unknown;
  following?: unknown;
  verifiedType?: unknown;
  userId?: unknown;
};

export type ToolCallRecord = { name: string; arguments: string };

export type SearchOutcome = {
  /**
   * False when nothing in this response may be stored: it ended early, ran no search, fetched
   * nothing, or could not be read. `candidates` is then empty.
   */
  usable: boolean;
  unusableReason: "incomplete" | "no_search_call" | "nothing_fetched" | "unparseable" | null;
  /** Posts exactly as the model transcribed them. Untrusted: pass through validateCandidates(). */
  candidates: RawPostCandidate[];
  /** Source URLs the provider itself attached to the response (citation annotations). */
  citations: string[];
  searchCalls: number;
  postsFetched: number | null;
  usersFetched: number | null;
  /** The searches the model actually ran. */
  toolCalls: ToolCallRecord[];
  leads: SearchLeads;
  /** What the model says it found and did not find. */
  notes: string;
  /** When the response completed: the observation time of every number in it. */
  observedAt: Date;
  /** Present for timeline and profile requests. */
  profile: ProfileCandidate | null;
};

export type SearchPostsInput = {
  model: string;
  /** YYYY-MM-DD (UTC). */
  today: string;
  brief: Pick<Brief, "objective" | "topic" | "relevance" | "language">;
  angle: Angle;
  /** YYYY-MM-DD inclusive bounds actually applied to the search tool. */
  fromDate: string;
  toDate: string;
  maxTurns: number;
  maxPosts: number;
};

export type FetchTimelineInput = {
  model: string;
  today: string;
  handle: string;
  /** Look this far back for the account's own recent posts. */
  sinceDays: number;
  maxPosts: number;
  maxTurns: number;
};

export type FetchPostsInput = {
  model: string;
  today: string;
  /** Specific posts to read again (metric refresh, or a post the customer asked about). */
  posts: { id: string; url: string; handle: string | null }[];
  maxTurns: number;
};

export type FetchProfileInput = { model: string; today: string; handle: string };

/* ------------------------------------------------------------------------------------------------
 * Planning
 * ---------------------------------------------------------------------------------------------- */

export type TopicGuidance = {
  name: string;
  description: string;
  scope: string;
  include: string[];
  exclude: string[];
};

export type PlanResearchInput = {
  model: string;
  today: string;
  question: string;
  defaultWindowDays: number;
  maxAngles: number;
  /** One short paragraph about what the customer does, used only to interpret the question. */
  focus: string | null;
  /** Set when the question continues an earlier investigation in the same conversation. */
  previous: { brief: Brief; summary: string } | null;
  /** A post the customer asked about, if any. */
  postUrl: string | null;
  /**
   * Background research: the subject is fixed and each requested intent must be covered by an angle.
   * `lensByIntent` says which background agent each intent serves (copied into Angle.lens).
   */
  mission: {
    topic: TopicGuidance;
    intents: AngleIntent[];
    lensByIntent: Partial<Record<AngleIntent, string>>;
    /** Search phrasing that worked before for this subject. */
    knownQueries: string[];
  } | null;
};

export type PlanOutput = { brief: Brief; angles: Angle[] };

/** What one angle achieved — the strategist's memory. */
export type AngleMemory = {
  key: string;
  round: number;
  purpose: string;
  intent: AngleIntent;
  queries: string[];
  status: "done" | "failed" | "reused";
  found: number;
  onTopic: number;
  proven: number;
  emerging: number;
  /** Most common reasons posts were set aside as off-topic. */
  offTopicReasons: string[];
  /** Handles that supplied a large share of this angle's posts. */
  dominantHandles: string[];
  leads: SearchLeads;
  notes: string;
};

export type PlanRefinementInput = {
  model: string;
  today: string;
  brief: Brief;
  maxAngles: number;
  memory: AngleMemory[];
  /** What is still missing, in plain words (from evaluateSufficiency). */
  gaps: string[];
  tally: { relevant: number; proven: number; provenCreators: number; emerging: number; discussions: number };
  roundsLeft: number;
};

export type RefinementOutput = {
  /** One or two plain sentences: what went wrong and what will change. Shown to the customer. */
  diagnosis: string;
  angles: Angle[];
  /** True when the strategist concludes further searching will not help. */
  stop: boolean;
  stop_reason: string | null;
};

/* ------------------------------------------------------------------------------------------------
 * Judgement and writing (no searching)
 * ---------------------------------------------------------------------------------------------- */

export type JudgeRelevanceInput = {
  model: string;
  objective: string;
  topic: Brief["topic"];
  relevance: Brief["relevance"];
  /** At most 40 per request. Text only — the judge never sees metrics or follower counts. */
  posts: { alias: string; text: string }[];
};

export type RelevanceJudgement = {
  alias: string;
  /** 0–1: how squarely the post is about the subject. */
  relevance: number;
  reason: string;
  /** Short label when off-topic, e.g. "different meaning of the word", "promotion", "unrelated". */
  off_topic_kind: string | null;
};

export type AnalysePostsInput = {
  model: string;
  /** At most 25 per request. */
  posts: { alias: string; text: string; post_type: string; media_type: string }[];
};

export type PostAnalysisDraft = {
  alias: string;
  hook: string | null;
  hook_type: string | null;
  format: string | null;
  angle: string | null;
  emotion: string | null;
  narrative: string | null;
  content_type: string | null;
  audience_signal: "complaint" | "question" | "desire" | "objection" | "none" | null;
  /** 0–1 */
  controversy: number | null;
  is_promotional: boolean | null;
  summary: string | null;
};

export type WriteReportInput = {
  model: string;
  today: string;
  brief: Brief;
  /** The evidence set, already ranked and aliased P1…Pn. References are restricted to these aliases. */
  evidence: EvidenceItem[];
  tally: { relevant: number; breakouts: number; highPerformers: number; emerging: number; discussions: number; provenCreators: number };
  /** Honest caveats established by code that the writing must respect. */
  caveats: string[];
  focus: string | null;
};

export type RouteMessageInput = {
  model: string;
  message: string;
  context: {
    brief: Brief | null;
    /** Short digest of what the conversation has established. */
    summary: string;
    evidenceIndex: { alias: string; handle: string; classification: string; gist: string }[];
    hasReport: boolean;
  };
};

export type RouteOutput = {
  route: "answer" | "research" | "content";
  reason: string;
  /** For "research": the standalone question to investigate. */
  research_question: string | null;
  /** For "content": what to produce. */
  content: { kind: DraftKind; platform: DraftPlatform; request: string; count: number | null } | null;
};

export type AnswerFollowUpInput = {
  model: string;
  today: string;
  message: string;
  brief: Brief | null;
  summary: string;
  evidence: EvidenceItem[];
  /** The last few turns, oldest first. */
  history: { role: "user" | "assistant"; text: string }[];
  focus: string | null;
};

export type AnswerDraft = {
  text: string;
  /** Aliases the answer relies on. */
  evidence: string[];
  followups: string[];
  /** True when the evidence in hand cannot answer this and new research is needed. */
  needs_research: boolean;
};

export type WriteContentInput = {
  model: string;
  today: string;
  request: string;
  kind: DraftKind;
  platform: DraftPlatform;
  count: number;
  brief: Brief | null;
  /** Digest of the research insights the content should build on. */
  insights: string;
  evidence: EvidenceItem[];
  focus: string | null;
  /** Drafts already rejected for being too close to a source post; do not repeat them. */
  avoid: string[];
};

export type ContentDraft = { title: string; items: DraftItem[]; rationale: string };

export type ResolveTopicsInput = {
  model: string;
  /** What the customer said they care about (onboarding), or a free-text subject. */
  text: string;
  max: number;
};

export type ResolveTopicsOutput = {
  /** Generic subject names — never the customer's own wording or anything identifying. */
  topics: TopicGuidance[];
  /** One short private paragraph describing the customer's focus, for tailoring. */
  focus_summary: string;
};

/* ------------------------------------------------------------------------------------------------
 * Background lenses, briefings, creator reports
 * ---------------------------------------------------------------------------------------------- */

export type LensKey = "standouts" | "momentum" | "voices" | "debates" | "creators" | "patterns" | "opportunities";

export type AnalyseLensInput = {
  model: string;
  today: string;
  lens: LensKey;
  topic: { name: string; description: string };
  /** Aliased evidence the lens may reference. */
  evidence: EvidenceItem[];
  /** Extra material: for "opportunities", a digest of the fresh findings to build on. */
  context: string | null;
  max: number;
};

type Refs = string[];

export type LensDraft =
  | { lens: "standouts"; items: { alias: string; title: string; takeaway: string }[] }
  | { lens: "momentum"; themes: { name: string; description: string; evidence: Refs }[] }
  | {
      lens: "voices";
      insights: { title: string; insight: string; kind: "frustration" | "question" | "desire" | "objection" | "belief"; evidence: Refs }[];
    }
  | { lens: "debates"; debates: { topic: string; positions: string[]; evidence: Refs }[] }
  | { lens: "creators"; creators: { handle: string; why: string; evidence: Refs }[] }
  | {
      lens: "patterns";
      patterns: {
        name: string;
        kind: "hook" | "topic" | "angle" | "format" | "structure" | "emotion" | "timing" | "narrative";
        observed: string;
        interpretation: string;
        evidence: Refs;
      }[];
    }
  | {
      lens: "opportunities";
      opportunities: {
        title: string;
        topic: string;
        hook: string;
        format: string;
        audience: string;
        why: string;
        original_angle: string;
        evidence: Refs;
      }[];
    };

export type WriteBriefInput = {
  model: string;
  today: string;
  focus: string | null;
  /** Findings to choose from, aliased F1…Fn. */
  findings: { alias: string; kind: string; topic: string; title: string; summary: string; isNew: boolean }[];
};

export type BriefDraft = {
  headline: string;
  know: { finding: string; line: string }[];
  create: { title: string; idea: string; hook: string; format: string; findings: string[] }[];
};

export type GradeCreatorInput = {
  model: string;
  today: string;
  handle: string;
  profile: { display_name: string | null; bio: string | null; followers: number | null };
  /** Measured facts computed by code. The writing may quote them but not alter them. */
  stats: Record<string, number | string | null>;
  evidence: EvidenceItem[];
};

export type GradeDraft = {
  headline: string;
  summary: string;
  what_works: { observation: string; evidence: Refs }[];
  strengths: { point: string; evidence: Refs }[];
  improvements: { point: string; evidence: Refs }[];
  themes: string[];
  recommendations: string[];
};

/* ------------------------------------------------------------------------------------------------
 * The provider interface
 * ---------------------------------------------------------------------------------------------- */

export interface ResearchProvider {
  planResearch(ctx: CallContext, input: PlanResearchInput): Promise<OpResult<PlanOutput>>;
  planRefinement(ctx: CallContext, input: PlanRefinementInput): Promise<OpResult<RefinementOutput>>;
  searchPosts(ctx: CallContext, input: SearchPostsInput): Promise<OpResult<SearchOutcome>>;
  fetchTimeline(ctx: CallContext, input: FetchTimelineInput): Promise<OpResult<SearchOutcome>>;
  fetchPosts(ctx: CallContext, input: FetchPostsInput): Promise<OpResult<SearchOutcome>>;
  fetchProfile(ctx: CallContext, input: FetchProfileInput): Promise<OpResult<SearchOutcome>>;
  judgeRelevance(ctx: CallContext, input: JudgeRelevanceInput): Promise<OpResult<{ judgements: RelevanceJudgement[] }>>;
  analysePosts(ctx: CallContext, input: AnalysePostsInput): Promise<OpResult<{ analyses: PostAnalysisDraft[] }>>;
  writeReport(ctx: CallContext, input: WriteReportInput): Promise<OpResult<ReportDraft>>;
  routeMessage(ctx: CallContext, input: RouteMessageInput): Promise<OpResult<RouteOutput>>;
  answerFollowUp(ctx: CallContext, input: AnswerFollowUpInput): Promise<OpResult<AnswerDraft>>;
  writeContent(ctx: CallContext, input: WriteContentInput): Promise<OpResult<ContentDraft>>;
  resolveTopics(ctx: CallContext, input: ResolveTopicsInput): Promise<OpResult<ResolveTopicsOutput>>;
  analyseLens(ctx: CallContext, input: AnalyseLensInput): Promise<OpResult<LensDraft>>;
  writeBrief(ctx: CallContext, input: WriteBriefInput): Promise<OpResult<BriefDraft>>;
  gradeCreator(ctx: CallContext, input: GradeCreatorInput): Promise<OpResult<GradeDraft>>;
}

/** Outcome counts written back to a provider_calls row after ingestion. */
export type CallOutcome = {
  candidates: number;
  newPosts: number;
  duplicatePosts: number;
  newCreators: number;
  rejectedItems: number;
};
