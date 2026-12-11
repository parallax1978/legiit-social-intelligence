/**
 * The rules of the job worker that need no database: how one invocation spends its time, how
 * long a failed job waits before its next attempt, and what a failure means for the job.
 *
 * Pure — no I/O — so every rule here is covered by unit tests (tests/unit/jobs-backoff.test.ts).
 */
import { AppError, ProviderError, describeError, type ProviderErrorKind } from "@/lib/errors";

/* ------------------------------------------------------------------------------------------------
 * Timing of one worker invocation
 * ---------------------------------------------------------------------------------------------- */

export type WorkerTiming = {
  /** How long a claimed job stays reserved for the worker that took it. */
  leaseSeconds: number;
  /** No new job is claimed once less than this much of the invocation's time is left. */
  claimCutoffMs: number;
  /** A job is told to stop this long before its time runs out. */
  abortMarginMs: number;
  /** A job that ignored the stop signal is handed back to the queue this long before its time runs out. */
  giveUpMarginMs: number;
  /** While jobs are running, how often the worker looks for new work to fill its free slots. */
  idlePollMs: number;
};

export const WORKER_TIMING: WorkerTiming = {
  // Longer than one invocation can live (300 s on the hosting platform), so a job is only ever
  // taken over after the invocation that held it is certainly gone.
  leaseSeconds: 330,
  // 75 seconds. A job started later would be told to stop after about a minute — before a
  // typical provider request can finish — and would burn one of its attempts for nothing.
  claimCutoffMs: 75_000,
  abortMarginMs: 10_000,
  giveUpMarginMs: 3_000,
  idlePollMs: 5_000,
};

/** True while the invocation still has enough time to start another job. */
export function mayClaim(nowMs: number, budgetEndMs: number, timing: WorkerTiming = WORKER_TIMING): boolean {
  return budgetEndMs - nowMs >= timing.claimCutoffMs;
}

/**
 * When a running job is told to stop and when the worker stops waiting for it.
 * A job's time ends at the earlier of its lease end and the invocation's end; extending the
 * lease can therefore never carry a job past the invocation that runs it.
 */
export function jobStopTimes(
  leaseEndMs: number,
  budgetEndMs: number,
  timing: WorkerTiming = WORKER_TIMING,
): { deadline: number; abortAt: number; giveUpAt: number } {
  const deadline = Math.min(leaseEndMs, budgetEndMs);
  const abortAt = deadline - timing.abortMarginMs;
  // The worker never gives up on a job before it has told it to stop.
  const giveUpAt = Math.max(deadline - timing.giveUpMarginMs, abortAt);
  return { deadline, abortAt, giveUpAt };
}

/** True on the last attempt the queue allows (`attempts` already counts the current one). */
export function isFinalAttempt(attempts: number, maxAttempts: number): boolean {
  return attempts >= maxAttempts;
}

/* ------------------------------------------------------------------------------------------------
 * Waiting before a retry
 * ---------------------------------------------------------------------------------------------- */

export const BACKOFF = {
  /** Wait after the first failed attempt. */
  baseSeconds: 20,
  /** Each further failure multiplies the wait by this. */
  factor: 3,
  /** No computed wait is ever longer than this (15 minutes). */
  capSeconds: 900,
  /** Waits are spread by up to this share either way, so jobs that failed together do not retry together. */
  jitter: 0.2,
} as const;

/** The longest wait a handler or the provider can ask for (one hour). */
export const MAX_REQUESTED_DELAY_SECONDS = 3600;

/** A stable number in [0, 1) for a piece of text: the same text always gives the same number. */
export function unitHash(text: string): number {
  // FNV-1a, then a final mix so that texts differing only in their last character land far apart.
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x1_0000_0000;
}

/**
 * Seconds to wait after failed attempt number `attempt` (1 = the first): 20 s, 60 s, 180 s, 540 s,
 * then 15 minutes, spread by ±20 % and never above 15 minutes. The spread is derived from the job
 * id and the attempt, so it is the same every time it is computed for the same failure.
 */
export function backoffSeconds(attempt: number, jobId: string): number {
  const n = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const base = Math.min(BACKOFF.baseSeconds * BACKOFF.factor ** Math.min(n - 1, 16), BACKOFF.capSeconds);
  const low = base * (1 - BACKOFF.jitter);
  const high = Math.min(base * (1 + BACKOFF.jitter), BACKOFF.capSeconds);
  return Math.round(low + unitHash(`${jobId}:${n}`) * (high - low));
}

function numberField(value: unknown, key: string): number | null {
  if (typeof value !== "object" || value === null) return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "number" && Number.isFinite(field) && field >= 0 ? field : null;
}

/** The wait an error asks for itself (`delaySeconds` of a retryable error, the provider's retry-after), if any. */
export function requestedDelaySeconds(err: unknown): number | null {
  const asked = numberField(err, "delaySeconds") ?? numberField(err, "retryAfterSeconds");
  return asked === null ? null : Math.min(Math.ceil(asked), MAX_REQUESTED_DELAY_SECONDS);
}

/** Seconds before the next attempt: what the error asks for, otherwise the backoff schedule. */
export function retryDelaySeconds(err: unknown, attempt: number, jobId: string): number {
  return requestedDelaySeconds(err) ?? backoffSeconds(attempt, jobId);
}

/* ------------------------------------------------------------------------------------------------
 * What a failed attempt means
 * ---------------------------------------------------------------------------------------------- */

export type FailureReason =
  /** The job ran out of time and stopped when told to. Nothing went wrong. */
  | "deadline"
  /** The job did not stop when told to; the worker handed it back to the queue. */
  | "overrun"
  /** The handler said: worth trying again later. */
  | "retryable"
  /** An error nobody classified (a bug, a dropped connection). Treated as worth retrying. */
  | "unexpected"
  /** The handler said: repeating this will never work. */
  | "fatal"
  /** The AI provider refused the request, the key or the model. */
  | "provider_fatal"
  /** The AI provider account is out of credit. */
  | "provider_billing";

export type FailureEvent = {
  level: "error" | "warn";
  source: "provider" | "jobs";
  code: string;
  /** Plain words for the operator. Never contains job payload text. */
  message: string;
};

export type FailurePlan = {
  reason: FailureReason;
  /** Passed to intel.fail_job: true = back to the queue while attempts remain. */
  retry: boolean;
  /** Seconds before the next attempt (0 when the job is not retried). */
  delaySeconds: number;
  /** Short, log-safe text stored on the job row. */
  error: string;
  /** Something the operator must see, or null. */
  event: FailureEvent | null;
  /** Hold every paid background job: the provider account cannot pay for them. */
  pausePaidBackground: boolean;
};

/** Longest error text stored on a job row. */
export const JOB_ERROR_MAX_CHARS = 500;

/** Wait before a job that ignored its stop signal is tried again: long enough for the stuck attempt to be gone. */
export const OVERRUN_RETRY_SECONDS = 30;

/** A short, single-line description of a thrown value for the job row and the logs. */
export function jobErrorText(err: unknown): string {
  return describeError(err).replace(/\s+/g, " ").trim().slice(0, JOB_ERROR_MAX_CHARS);
}

const PROVIDER_EVENT_MESSAGES: Partial<Record<ProviderErrorKind, string>> = {
  billing: "The AI provider account is out of credit or over its spending limit.",
  auth: "The AI provider rejected the API key.",
  not_configured: "No AI provider API key is configured on this deployment.",
  invalid_request: "The AI provider rejected a request as invalid.",
  model_unavailable: "A configured AI model is not available.",
};

function providerEvent(err: ProviderError): FailureEvent {
  return {
    level: "error",
    source: "provider",
    code: err.code,
    message: PROVIDER_EVENT_MESSAGES[err.kind] ?? "The AI provider refused a request.",
  };
}

const DEADLINE_ERROR = "Ran out of time before finishing; it continues on the next attempt";
const OVERRUN_ERROR = "Did not stop when its time ran out; it was handed back to the queue";

/**
 * Decide what happens to a job whose handler threw.
 *
 * @param aborted true when the worker had already told the job to stop (its time ran out)
 */
export function planFailure(err: unknown, job: { id: string; attempts: number }, aborted: boolean): FailurePlan {
  const fail = (reason: FailureReason, event: FailureEvent | null, pausePaidBackground = false): FailurePlan => ({
    reason,
    retry: false,
    delaySeconds: 0,
    error: jobErrorText(err),
    event,
    pausePaidBackground,
  });
  // Running out of time is not a failure of the work: the job goes straight back to the queue
  // (unless the error itself asks for a wait) and nothing is reported to the operator.
  const outOfTime = (): FailurePlan => ({
    reason: "deadline",
    retry: true,
    delaySeconds: requestedDelaySeconds(err) ?? 0,
    error: DEADLINE_ERROR,
    event: null,
    pausePaidBackground: false,
  });
  const again = (reason: FailureReason): FailurePlan => ({
    reason,
    retry: true,
    delaySeconds: retryDelaySeconds(err, job.attempts, job.id),
    error: jobErrorText(err),
    event: null,
    pausePaidBackground: false,
  });

  if (err instanceof ProviderError) {
    if (err.isBilling) return fail("provider_billing", providerEvent(err), true);
    if (!err.retryable) return fail("provider_fatal", providerEvent(err));
    // "aborted" is the provider client reporting that we cancelled the request ourselves.
    if (aborted || err.kind === "aborted") return outOfTime();
    return again("retryable");
  }
  if (err instanceof AppError) {
    // A handler that says "never retry" is believed even when its time was up.
    if (!err.retryable) return fail("fatal", null);
    return aborted ? outOfTime() : again("retryable");
  }
  return aborted ? outOfTime() : again("unexpected");
}

/** The plan for a job that kept running after it was told to stop. */
export function planOverrun(): FailurePlan {
  return {
    reason: "overrun",
    retry: true,
    delaySeconds: OVERRUN_RETRY_SECONDS,
    error: OVERRUN_ERROR,
    event: {
      level: "warn",
      source: "jobs",
      code: "job_overran",
      message: "A job did not stop when its time ran out. It was handed back to the queue.",
    },
    pausePaidBackground: false,
  };
}

/** How one finished attempt is counted in the worker's summary. */
export type JobOutcome = "done" | "retried" | "failed" | "lost";

/**
 * Count a failed attempt by what intel.fail_job answered: `queued` means it will be tried again,
 * `failed` means it is over (never retried, or out of attempts), no answer means the job was no
 * longer ours to settle (its lease was lost or the row is gone).
 */
export function outcomeOfFailure(status: string | null): JobOutcome {
  if (status === "queued") return "retried";
  if (status === "failed") return "failed";
  return "lost";
}

/* ------------------------------------------------------------------------------------------------
 * Operator holds
 * ---------------------------------------------------------------------------------------------- */

/** What the operator is holding back right now (the same three inputs intel.claim_jobs takes). */
export type Holds = {
  /** Hold background jobs that spend money. */
  paid: boolean;
  /** Hold every background job. */
  background: boolean;
  /** Hold the background jobs of these agents. */
  lenses: readonly string[];
};

function quoted(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/**
 * The holds as PostgREST `or` filters (all of them must match) selecting jobs that are NOT held.
 * Mirrors the conditions inside intel.claim_jobs, so "is ready work left?" asks the same question
 * the next claim would.
 */
export function holdFilters(holds: Holds): string[] {
  if (holds.background) return ["background.eq.false"];
  const filters: string[] = [];
  if (holds.paid) filters.push("background.eq.false,paid.eq.false");
  if (holds.lenses.length > 0) filters.push(`background.eq.false,lens.is.null,lens.not.in.(${holds.lenses.map(quoted).join(",")})`);
  return filters;
}
