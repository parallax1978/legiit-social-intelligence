/**
 * What the Research workspace, the REST API and the MCP server receive about conversations,
 * investigations and generated content. Built by `src/lib/research/sessions.ts`.
 *
 * Nothing here is operator-only: no costs, no provider details, no internal error text.
 *
 * Pure: safe to import from client components.
 */
import type {
  AnswerData,
  Brief,
  DraftContent,
  DraftKind,
  DraftPlatform,
  MessageKind,
  ProgressStep,
  Report,
  RunPhase,
  RunQuality,
  RunStats,
  RunStatus,
} from "./types";

export type ResearchDepth = "quick" | "standard" | "deep";

export const DEPTH_LABEL: Record<ResearchDepth, string> = {
  quick: "Quick look",
  standard: "Standard",
  deep: "Deep dive",
};

export const DEPTH_HELP: Record<ResearchDepth, string> = {
  quick: "A fast first read from one round of searching. Good for a sanity check.",
  standard: "Several search angles, relevance checks and creator comparisons. Right for most questions.",
  deep: "More angles, more rounds and more creators profiled. Takes longer, rests on more evidence.",
};

/** One investigation as a customer sees it. */
export type RunView = {
  id: string;
  sessionId: string | null;
  question: string;
  depth: ResearchDepth;
  status: RunStatus;
  phase: RunPhase;
  round: number;
  /** Plain-language timeline of what the research has done so far. */
  progress: ProgressStep[];
  stats: RunStats;
  /** What the planner understood, once planning is done. */
  brief: Pick<Brief, "objective" | "mode" | "topic" | "window_days" | "assumptions"> | null;
  /** Present when status is "complete" or "partial". */
  report: Report | null;
  quality: RunQuality | null;
  /** Present when status is "failed": a customer-safe explanation. */
  error: { code: string; message: string } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

export type DraftView = {
  id: string;
  sessionId: string | null;
  kind: DraftKind;
  platform: DraftPlatform | null;
  title: string;
  status: "pending" | "ready" | "failed";
  /** Present when status is "ready". */
  content: DraftContent | null;
  createdAt: string;
};

/** One turn of a conversation. */
export type MessageView = {
  id: string;
  role: "user" | "assistant";
  kind: MessageKind;
  /** The customer's words, or the assistant's plain-text reply / one-line summary. */
  text: string;
  status: "pending" | "complete" | "failed";
  /** kind "question": the investigation it started, if any. kind "report": the investigation it reports on. */
  runId: string | null;
  /** kind "answer": the reply with its evidence. */
  answer: AnswerData | null;
  /** kind "content": the generated content. */
  draft: DraftView | null;
  createdAt: string;
};

export type SessionSummary = {
  id: string;
  title: string;
  isSaved: boolean;
  status: "active" | "archived";
  /** The first question, shortened. */
  preview: string;
  /** State of the most recent investigation in the conversation. */
  lastRun: { id: string; status: RunStatus; phase: RunPhase } | null;
  lastMessageAt: string;
  createdAt: string;
};

export type SessionView = {
  id: string;
  title: string;
  isSaved: boolean;
  status: "active" | "archived";
  origin: "app" | "api" | "mcp" | "extension";
  createdAt: string;
  /** Oldest first. */
  messages: MessageView[];
  /** Every investigation in the conversation, oldest first. */
  runs: RunView[];
  /** An investigation or reply that is still being worked on, if any (drives polling). */
  busy: { runId: string | null; messageId: string | null } | null;
};

/** One daily allowance. `limit` is null when there is no daily limit (operators). */
export type AllowanceLine = { used: number; limit: number | null };

/** What a customer may still do today. */
export type AllowanceView = {
  research: AllowanceLine;
  deepResearch: AllowanceLine;
  followUps: AllowanceLine;
  creatorReports: AllowanceLine;
  drafts: AllowanceLine;
  /** When the daily counters reset (ISO 8601, UTC midnight). */
  resetsAt: string;
};
