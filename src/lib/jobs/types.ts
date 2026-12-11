/**
 * Contracts of the job system (`src/lib/jobs`).
 * Types only — no I/O.
 */
import type { Policy } from "@/lib/settings/policy";

/** Every kind of background job, with its payload. */
export type JobPayloads = {
  /** Understand the question, choose the first search angles, recall the library. */
  "research.plan": { runId: string };
  /** Run one search angle. */
  "research.search": { runId: string; searchId: string };
  /** Judge relevance, measure performance, decide what happens next. */
  "research.evaluate": { runId: string; round: number; reassess?: boolean };
  /** Establish one creator's own usual results. */
  "research.baseline": { runId: string; creatorId: string };
  /** Write the report. */
  "research.synthesize": { runId: string };
  /** Route and answer a follow-up message. */
  "research.followup": { messageId: string };
  /** Write original content from research. */
  "content.generate": { draftId: string };
  /** Start background research on one topic for the lenses that are due. */
  "sweep.start": { topicId: string; lenses: string[]; reason: "scheduled" | "onboarding" | "manual" };
  /** A sweep's collection finished: fan out to the lens analysers. */
  "sweep.finish": { runId: string };
  /** One lens turns a sweep's evidence into findings. */
  "lens.analyze": { runId: string; topicId: string; lens: string };
  /** A system agent's scheduled tick (refresher, explorer, briefings, digests, housekeeping). */
  "agent.tick": { agent: string };
  /** Re-observe specific posts so growth is measured from real observations. */
  "post.refresh": { postIds: string[] };
  /** Write one customer's personal briefing. */
  "brief.generate": { userId: string; date: string };
  /** Send one email. */
  "email.send": { template: string; userId: string | null; to: string | null; data: Record<string, unknown> };
  /** Turn what a customer said they care about into topics they follow. */
  "topics.resolve": { userId: string; text: string; source?: "onboarding" | "add_topic" };
  /** Build a creator report. */
  "creator.report": { reportId: string };
};

export type JobKind = keyof JobPayloads;

export const JOB_KINDS = [
  "research.plan",
  "research.search",
  "research.evaluate",
  "research.baseline",
  "research.synthesize",
  "research.followup",
  "content.generate",
  "sweep.start",
  "sweep.finish",
  "lens.analyze",
  "agent.tick",
  "post.refresh",
  "brief.generate",
  "email.send",
  "topics.resolve",
  "creator.report",
] as const satisfies readonly JobKind[];

/** Lower runs first. */
export const PRIORITY = {
  customerResearch: 10,
  interactive: 20,
  onboarding: 50,
  background: 100,
} as const;

export type EnqueueOptions = {
  priority?: number;
  runAt?: Date;
  /** Only one live (queued or running) job may exist per key; a duplicate enqueue returns the existing job. */
  dedupeKey?: string;
  runId?: string | null;
  userId?: string | null;
  /** Background agent key: lets the operator pause that agent's work. */
  lens?: string | null;
  /** Calls the AI provider (default true). Held while "pause all paid background research" is on, if background. */
  paid?: boolean;
  /** Background work (default false). Customer-initiated work is never held by background pauses. */
  background?: boolean;
  maxAttempts?: number;
};

export type JobInfo = {
  id: string;
  kind: JobKind;
  attempts: number;
  maxAttempts: number;
  runId: string | null;
  userId: string | null;
  lens: string | null;
  background: boolean;
  paid: boolean;
};

export type JobContext = {
  job: JobInfo;
  /** The operator policy as loaded when this job started. */
  policy: Policy;
  /** Aborted shortly before the job's time runs out, and when the worker is shutting down. */
  signal: AbortSignal;
  /** Milliseconds this job may still use. */
  remainingMs(): number;
  /** Push the lease forward during a long step. */
  extendLease(): Promise<void>;
  /** True on the final allowed attempt — a handler may then finalise gracefully instead of throwing. */
  isLastAttempt: boolean;
};

/** A handler must be idempotent: the same job can run twice. Its return value is stored as the job result. */
export type JobHandler<K extends JobKind = JobKind> = (payload: JobPayloads[K], ctx: JobContext) => Promise<unknown>;

export type WorkerSummary = {
  workerId: string;
  claimed: number;
  done: number;
  retried: number;
  failed: number;
  elapsedMs: number;
  /** True when ready work remained when this invocation stopped. */
  moreWork: boolean;
};
