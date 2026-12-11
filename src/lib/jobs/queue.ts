import "server-only";
import { env } from "@/lib/env";
import { FatalError, RetryableError } from "@/lib/errors";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { JOB_KINDS, PRIORITY, type EnqueueOptions, type JobKind, type JobPayloads } from "./types";

/**
 * The durable job queue (table intel.jobs): putting work on it, and the few questions other
 * layers ask about it. Running the work is the worker's business (`worker.ts`).
 *
 * A job row is the source of truth: once `enqueue` has returned, the work survives closed tabs,
 * restarts and failed requests, and the per-minute scheduler makes sure a worker picks it up.
 */

const DEFAULT_MAX_ATTEMPTS = 3;

function asJson(value: unknown): Json {
  // Payloads are plain JSON-serialisable objects built by our own code.
  return JSON.parse(JSON.stringify(value ?? {})) as Json;
}

/**
 * Put one job on the queue and return its id.
 *
 * With `dedupeKey`, only one live (queued or running) job can exist per key: a second enqueue
 * returns the id of the job that is already there, which makes every step safe to enqueue twice.
 * Once that job has finished, the key is free again.
 *
 * Defaults: `paid` true, `background` false, three attempts, due now. Without an explicit
 * priority, background work gets the background priority and everything else the interactive
 * one, so customer-initiated work never waits behind background research by accident.
 */
export async function enqueue<K extends JobKind>(kind: K, payload: JobPayloads[K], opts: EnqueueOptions = {}): Promise<string> {
  if (!(JOB_KINDS as readonly string[]).includes(kind)) {
    throw new FatalError("Cannot enqueue a job of an unknown type", { code: "unknown_job_kind" });
  }
  if (opts.runAt !== undefined && Number.isNaN(opts.runAt.getTime())) {
    throw new FatalError("Cannot enqueue a job with an invalid start time", { code: "invalid_run_at" });
  }
  const background = opts.background ?? false;
  const maxAttempts = opts.maxAttempts === undefined || !Number.isFinite(opts.maxAttempts) ? DEFAULT_MAX_ATTEMPTS : Math.max(1, Math.floor(opts.maxAttempts));
  const args = {
    p_kind: kind,
    p_payload: asJson(payload),
    p_priority: opts.priority ?? (background ? PRIORITY.background : PRIORITY.interactive),
    p_run_at: opts.runAt?.toISOString(),
    p_dedupe_key: opts.dedupeKey ?? undefined,
    p_run_id: opts.runId ?? undefined,
    p_user_id: opts.userId ?? undefined,
    p_lens: opts.lens ?? undefined,
    p_paid: opts.paid ?? true,
    p_background: background,
    p_max_attempts: maxAttempts,
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const id: string | null = unwrap(await svc().rpc("enqueue_job", args), "enqueue job");
    if (id) return id;
    // No id: a live job held the dedupe key when we inserted, and finished before the database
    // could tell us which one. The key is free now, so the next try creates the job.
  }
  throw new RetryableError("The job could not be enqueued", { code: "enqueue_failed" });
}

/** One job to enqueue, with its kind and payload kept together. */
export type EnqueueItem = { [K in JobKind]: { kind: K; payload: JobPayloads[K]; opts?: EnqueueOptions } }[JobKind];

const ENQUEUE_CONCURRENCY = 8;

/**
 * Put several jobs on the queue; returns their ids in the same order.
 * Not atomic: when one fails, earlier ones are already queued. Give the jobs dedupe keys and the
 * whole call is safe to repeat.
 */
export async function enqueueMany(items: readonly EnqueueItem[]): Promise<string[]> {
  const ids: string[] = [];
  for (let start = 0; start < items.length; start += ENQUEUE_CONCURRENCY) {
    const batch = items.slice(start, start + ENQUEUE_CONCURRENCY);
    ids.push(...(await Promise.all(batch.map((item) => enqueue<JobKind>(item.kind, item.payload, item.opts)))));
  }
  return ids;
}

/**
 * Cancel the jobs of a research run that have not started yet. Jobs already running are left
 * alone: their handlers notice the run has ended and exit at their next check.
 * Returns how many jobs were cancelled.
 */
export async function cancelJobsForRun(runId: string): Promise<number> {
  const now = new Date().toISOString();
  const rows = unwrapRows(
    await svc().from("jobs").update({ status: "cancelled", finished_at: now, updated_at: now }).eq("run_id", runId).eq("status", "queued").select("id"),
    "cancel jobs of a run",
  );
  return rows.length;
}

/**
 * True while the queue still holds work for this run: a job waiting (including one waiting out a
 * retry delay) or a job being worked on. A run without one is not going to move by itself.
 */
export async function hasLiveJobForRun(runId: string): Promise<boolean> {
  const rows = unwrapRows(await svc().from("jobs").select("id").eq("run_id", runId).in("status", ["queued", "running"]).limit(1), "check live jobs of a run");
  return rows.length > 0;
}

export type LiveJobFilter = {
  kind?: JobKind | readonly JobKind[];
  runId?: string;
  userId?: string;
  /** Background agent key. */
  lens?: string;
  background?: boolean;
  /** Count jobs that are waiting, jobs being worked on, or both ("live", the default). */
  state?: "queued" | "running" | "live";
};

/** How many live jobs match the filter. With no filter: every live job. */
export async function countLiveJobs(filter: LiveJobFilter = {}): Promise<number> {
  const state = filter.state ?? "live";
  let query = svc()
    .from("jobs")
    .select("id", { count: "exact", head: true })
    .in("status", state === "live" ? ["queued", "running"] : [state]);
  if (filter.kind !== undefined) query = query.in("kind", typeof filter.kind === "string" ? [filter.kind] : [...filter.kind]);
  if (filter.runId !== undefined) query = query.eq("run_id", filter.runId);
  if (filter.userId !== undefined) query = query.eq("user_id", filter.userId);
  if (filter.lens !== undefined) query = query.eq("lens", filter.lens);
  if (filter.background !== undefined) query = query.eq("background", filter.background);
  const result = await query;
  unwrap(result, "count live jobs");
  return result.count ?? 0;
}

export type RetryJobResult =
  | { requeued: true }
  /**
   * `not_found`: no such job. `not_failed`: the job is not in a failed state (it is waiting,
   * running, done or cancelled). `already_queued`: a newer job for the same work is already live.
   */
  | { requeued: false; reason: "not_found" | "not_failed" | "already_queued" };

/**
 * Operator action: give a job that failed for good (status `failed` or `dead`) a fresh set of
 * attempts, starting now. Its last error stays visible until it runs again.
 */
export async function retryDeadJob(jobId: string): Promise<RetryJobResult> {
  const now = new Date().toISOString();
  const result = await svc()
    .from("jobs")
    .update({ status: "queued", attempts: 0, run_at: now, finished_at: null, locked_by: null, locked_until: null, result: null, updated_at: now })
    .eq("id", jobId)
    .in("status", ["failed", "dead"])
    .select("id");
  // Unique violation: another live job already holds this job's dedupe key.
  if (result.error?.code === "23505") return { requeued: false, reason: "already_queued" };
  if (unwrapRows(result, "retry a failed job").length === 1) return { requeued: true };

  const existing = unwrapRows(await svc().from("jobs").select("id").eq("id", jobId).limit(1), "look up a job");
  return { requeued: false, reason: existing.length === 0 ? "not_found" : "not_failed" };
}

/* ------------------------------------------------------------------------------------------------
 * Waking a worker
 * ---------------------------------------------------------------------------------------------- */

/** The worker endpoint answers at once and works in the background, so a short wait is enough. */
const KICK_TIMEOUT_MS = 5_000;

/**
 * Ask the worker endpoint to start an invocation now, and wait until it has answered.
 * Resolves true when the request was accepted. Never rejects: a lost request costs at most a
 * minute, because the per-minute scheduler wakes a worker anyway.
 *
 * Does nothing without a CRON_SECRET (the endpoint could not authorise us) and inside the test
 * runner (tests drive their jobs themselves).
 *
 * In a route handler or server action, pass this to `after()` so the platform keeps the
 * invocation alive until the request has actually left: `after(() => requestWorkerRun())`.
 */
/** Headers for the wake-up call: the cron secret, plus the protection bypass on a protected preview. */
function workerHeaders(secret: string): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${secret}` };
  const bypass = env.protectionBypass();
  if (bypass) headers["x-vercel-protection-bypass"] = bypass;
  return headers;
}

export async function requestWorkerRun(): Promise<boolean> {
  try {
    const secret = env.cronSecret();
    if (!secret || process.env.VITEST) return false;
    const response = await fetch(`${env.siteUrl()}/api/worker/run`, {
      method: "POST",
      headers: workerHeaders(secret),
      cache: "no-store",
      signal: AbortSignal.timeout(KICK_TIMEOUT_MS),
    });
    // Nobody reads the answer: let go of the connection.
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** Fire-and-forget version of `requestWorkerRun`: returns immediately, never throws. */
export function kickWorker(): void {
  void requestWorkerRun();
}
