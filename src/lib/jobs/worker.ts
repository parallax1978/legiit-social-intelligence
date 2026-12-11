import "server-only";
import { RetryableError, describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy, patchPolicy } from "@/lib/settings/store";
import type { Json, Tables } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import {
  WORKER_TIMING,
  holdFilters,
  isFinalAttempt,
  jobStopTimes,
  mayClaim,
  outcomeOfFailure,
  planFailure,
  planOverrun,
  type FailurePlan,
  type Holds,
  type JobOutcome,
  type WorkerTiming,
} from "./policy";
import { getHandler, isJobKind, parsePayload } from "./registry";
import type { JobContext, JobHandler, JobKind, WorkerSummary } from "./types";

/**
 * The job worker: one bounded invocation that leases ready jobs, runs them side by side and
 * records what happened to each.
 *
 *   - Jobs are leased with intel.claim_jobs (row locks that skip what another worker holds), so
 *     any number of invocations can run at once without taking the same job.
 *   - Operator pauses are passed to the claim: held jobs simply stay queued.
 *   - Every job gets its own stop signal, fired shortly before its lease or the invocation ends.
 *   - A handler that throws never stops the loop. What it threw decides whether the job is tried
 *     again (see `planFailure` in ./policy).
 *
 * The worker knows nothing about research, agents or email: handlers are loaded on demand
 * through the registry.
 */

type JobRow = Tables<"jobs">;

export type HandlerOverrides = Partial<{ [K in JobKind]: JobHandler<K> }>;

export type WorkerOptions = {
  /** Wall-clock time this invocation may use, in milliseconds. */
  budgetMs: number;
  /** Name written on the jobs this invocation holds. Unique per invocation; generated when omitted. */
  workerId?: string;
  /** Tests: handlers used instead of the registered ones. */
  handlers?: HandlerOverrides;
  /**
   * Stop claiming after this many jobs. Unset in production (the worker takes whatever is ready).
   * Tests set it so a worker they start can never reach past their own jobs in the shared queue.
   */
  maxJobs?: number;
  /** Tests: shorter timing rules. Production uses WORKER_TIMING. */
  timing?: Partial<WorkerTiming>;
};

/** A claim that keeps failing means the database is unreachable: stop asking after this many tries. */
const MAX_CLAIM_FAILURES = 3;
const CLAIM_RETRY_WAIT_MS = 1_000;
/** Upper bound for a wait on running jobs when there is nothing else to do; the loop re-checks after it. */
const RECHECK_MS = 30_000;
/** Results larger than this are not stored on the job row. */
const MAX_RESULT_CHARS = 100_000;
/** A job that becomes ready within this time counts as ready work for the next invocation. */
const READY_SLACK_MS = 2_000;

type PauseResult = "paused" | "already_paused" | "failed";

type Invocation = {
  workerId: string;
  /** Epoch milliseconds at which this invocation must be finished. */
  budgetEnd: number;
  timing: WorkerTiming;
  handlers: HandlerOverrides | undefined;
  /** Put paid background work on hold. Asked many times, done at most once per invocation. */
  holdPaidBackground: () => Promise<PauseResult>;
};

const OVERRAN = Symbol("overran");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Lets the loop sleep until a job finishes (or a time limit passes) without missing a finish. */
class Bell {
  private rung = false;
  private wake: (() => void) | null = null;

  ring(): void {
    this.rung = true;
    this.wake?.();
  }

  wait(maxMs: number): Promise<void> {
    if (this.rung) {
      this.rung = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = null;
        this.rung = false;
        resolve();
      };
      const timer = setTimeout(done, Math.max(maxMs, 0));
      this.wake = done;
    });
  }
}

function resolveTiming(overrides: Partial<WorkerTiming> | undefined): WorkerTiming {
  const timing: WorkerTiming = { ...WORKER_TIMING };
  for (const key of Object.keys(WORKER_TIMING) as (keyof WorkerTiming)[]) {
    const value = overrides?.[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) timing[key] = value;
  }
  // The lease is passed to the database as whole seconds.
  timing.leaseSeconds = Math.max(1, Math.ceil(timing.leaseSeconds));
  return timing;
}

function newWorkerId(): string {
  return `worker-${Date.now().toString(36)}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Run one worker invocation and report what it did. Never throws.
 *
 * `moreWork` is true when jobs a new invocation could start right now were left behind, so the
 * caller can start another one. It is false while everything that is left is held by a pause or
 * the system is already running as many jobs as the operator allows — chaining would only spin.
 */
export async function runWorker(opts: WorkerOptions): Promise<WorkerSummary> {
  const startedAt = Date.now();
  const timing = resolveTiming(opts.timing);
  const budgetMs = Number.isFinite(opts.budgetMs) ? Math.max(opts.budgetMs, 0) : 0;
  const maxJobs = opts.maxJobs === undefined || !Number.isFinite(opts.maxJobs) ? Infinity : Math.max(0, Math.floor(opts.maxJobs));

  let pausing: Promise<PauseResult> | null = null;
  const inv: Invocation = {
    workerId: opts.workerId ?? newWorkerId(),
    budgetEnd: startedAt + budgetMs,
    timing,
    handlers: opts.handlers,
    holdPaidBackground: () => (pausing ??= holdPaidBackground(inv.workerId)),
  };
  const summary: WorkerSummary = { workerId: inv.workerId, claimed: 0, done: 0, retried: 0, failed: 0, elapsedMs: 0, moreWork: false };
  const running = new Set<Promise<void>>();
  const bell = new Bell();
  let claimFailures = 0;

  try {
    for (;;) {
      const claiming = mayClaim(Date.now(), inv.budgetEnd, timing) && summary.claimed < maxJobs && claimFailures < MAX_CLAIM_FAILURES;
      let claimed = 0;
      let claimFailed = false;
      let freeSlots = 0;

      if (claiming) {
        try {
          // The policy is cached for a few seconds, so reading it on every pass is cheap and an
          // operator's pause takes effect on the next claim.
          const policy = await getPolicy();
          freeSlots = policy.queue.workerBatch - running.size;
          if (freeSlots > 0) {
            const holds = await currentHolds(policy);
            const limit = Math.min(policy.queue.workerBatch, freeSlots, maxJobs - summary.claimed);
            // Measured before the request is sent, so our idea of the lease end is never later than the database's.
            const leaseStart = Date.now();
            const rows = await claimJobs(inv, policy, holds, limit);
            claimFailures = 0;
            claimed = rows.length;
            summary.claimed += rows.length;
            for (const row of rows) {
              const task: Promise<void> = runJob(row, policy, leaseStart, inv)
                .then(
                  (outcome) => {
                    if (outcome === "done") summary.done++;
                    else if (outcome === "retried") summary.retried++;
                    else if (outcome === "failed") summary.failed++;
                  },
                  () => undefined, // runJob settles every error itself
                )
                .finally(() => {
                  running.delete(task);
                  bell.ring();
                });
              running.add(task);
            }
          }
        } catch (err) {
          claimFailed = true;
          claimFailures++;
          await logEvent("error", "jobs", "The job worker could not claim jobs", { worker: inv.workerId, error: describeError(err) }, "claim_failed");
        }
      }

      if (running.size === 0) {
        if (claimFailed && claimFailures < MAX_CLAIM_FAILURES) {
          await sleep(CLAIM_RETRY_WAIT_MS);
          continue;
        }
        // Nothing is running and nothing new was taken: this invocation is finished.
        if (claimed === 0) break;
        continue;
      }
      // Wait for a job to finish. While there is room for more work, also look again from time to time.
      await bell.wait(claiming && freeSlots - claimed > 0 ? timing.idlePollMs : RECHECK_MS);
    }
  } catch (err) {
    await logEvent("error", "jobs", "The job worker stopped unexpectedly", { worker: inv.workerId, error: describeError(err) }, "worker_failed");
  }

  await Promise.allSettled([...running]);
  summary.moreWork = await readyWorkRemains();
  summary.elapsedMs = Date.now() - startedAt;
  return summary;
}

/* ------------------------------------------------------------------------------------------------
 * Claiming
 * ---------------------------------------------------------------------------------------------- */

/** What the operator is holding back right now: the two global pauses and every switched-off agent. */
async function currentHolds(policy: Policy): Promise<Holds> {
  const rows = unwrapRows(await svc().from("agents").select("key").or("paused.eq.true,enabled.eq.false"), "load paused agents");
  return {
    paid: policy.pauses.allPaidBackground,
    background: policy.pauses.allBackground,
    lenses: rows.map((row) => row.key),
  };
}

async function claimJobs(inv: Invocation, policy: Policy, holds: Holds, limit: number): Promise<JobRow[]> {
  return unwrapRows(
    await svc().rpc("claim_jobs", {
      p_worker: inv.workerId,
      p_limit: limit,
      p_lease_seconds: inv.timing.leaseSeconds,
      p_max_running: policy.queue.maxRunningJobs,
      p_hold_paid: holds.paid,
      p_hold_background: holds.background,
      p_held_lenses: [...holds.lenses],
    }),
    "claim jobs",
  );
}

/**
 * True when a new invocation would find something to do right now: a job that is ready (or was
 * abandoned by a worker that died) and not held by a pause, while the system is below the number
 * of jobs the operator allows to run at once.
 */
async function readyWorkRemains(): Promise<boolean> {
  try {
    const policy = await getPolicy();
    const holds = await currentHolds(policy);
    const now = Date.now();
    let waiting = svc().from("jobs").select("id").eq("status", "queued").lte("run_at", new Date(now + READY_SLACK_MS).toISOString());
    let abandoned = svc().from("jobs").select("id").eq("status", "running").lt("locked_until", new Date(now).toISOString());
    for (const filter of holdFilters(holds)) {
      waiting = waiting.or(filter);
      abandoned = abandoned.or(filter);
    }
    const busy = svc().from("jobs").select("id", { count: "exact", head: true }).eq("status", "running").gte("locked_until", new Date(now).toISOString());
    const [waitingResult, abandonedResult, busyResult] = await Promise.all([waiting.limit(1), abandoned.limit(1), busy]);
    if (waitingResult.error || abandonedResult.error || busyResult.error) return false;
    const ready = waitingResult.data.length > 0 || abandonedResult.data.length > 0;
    return ready && (busyResult.count ?? 0) < policy.queue.maxRunningJobs;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Running one job
 * ---------------------------------------------------------------------------------------------- */

async function runJob(row: JobRow, policy: Policy, leaseStart: number, inv: Invocation): Promise<JobOutcome> {
  const { timing } = inv;
  const controller = new AbortController();
  let leaseEnd = leaseStart + timing.leaseSeconds * 1000;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  let giveUpTimer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let giveUp: () => void = () => undefined;
  const overran = new Promise<typeof OVERRAN>((resolve) => {
    giveUp = () => resolve(OVERRAN);
  });

  const stopTimes = () => jobStopTimes(leaseEnd, inv.budgetEnd, timing);
  const arm = () => {
    clearTimeout(abortTimer);
    clearTimeout(giveUpTimer);
    if (finished) return;
    const { abortAt, giveUpAt } = stopTimes();
    const now = Date.now();
    abortTimer = setTimeout(() => controller.abort(), Math.max(abortAt - now, 0));
    giveUpTimer = setTimeout(giveUp, Math.max(giveUpAt - now, 0));
  };

  try {
    if (!isJobKind(row.kind)) {
      // Possibly a job from a newer deployment: leave it for a worker that knows the kind.
      const noHandler = new RetryableError("This version of the application has no handler for this job type", { code: "handler_unknown" });
      return await settleFailure(row, planFailure(noHandler, row, false), noHandler, inv);
    }

    const ctx: JobContext = {
      job: {
        id: row.id,
        kind: row.kind,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        runId: row.run_id,
        userId: row.user_id,
        lens: row.lens,
        background: row.background,
        paid: row.paid,
      },
      policy,
      signal: controller.signal,
      remainingMs: () => Math.max(stopTimes().abortAt - Date.now(), 0),
      extendLease: async () => {
        const sentAt = Date.now();
        let extended: boolean | null;
        try {
          extended = await persist(async () =>
            unwrap(await svc().rpc("extend_job", { p_id: row.id, p_worker: inv.workerId, p_lease_seconds: timing.leaseSeconds }), "extend job lease"),
          );
        } catch (err) {
          throw new RetryableError("The job's lease could not be extended", { code: "lease_extend_failed", cause: err });
        }
        if (!extended) {
          // Another worker may be running this job by now: stop this attempt.
          controller.abort();
          throw new RetryableError("This job is no longer held by this worker", { code: "lease_lost" });
        }
        leaseEnd = sentAt + timing.leaseSeconds * 1000;
        arm();
      },
      isLastAttempt: isFinalAttempt(row.attempts, row.max_attempts),
    };

    arm();
    const work = invoke(row.kind, row.payload, ctx, inv.handlers);
    const first = await Promise.race([
      work.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      overran,
    ]);

    if (first === OVERRAN) {
      // The handler ignored its stop signal. Stop waiting for it; whatever it does from here on
      // cannot settle the job any more, because the job is handed back first.
      controller.abort();
      return await settleFailure(row, planOverrun(), null, inv);
    }
    if (first.ok) return await settleSuccess(row, first.value, inv);
    return await settleFailure(row, planFailure(first.error, row, controller.signal.aborted), first.error, inv);
  } catch (err) {
    // Reached only when the outcome could not be written. The job keeps its lease until it
    // expires and is then taken again; handlers are idempotent for exactly this case.
    await logEvent(
      "error",
      "jobs",
      "A job's outcome could not be recorded; it runs again once its lease expires",
      { jobId: row.id, kind: row.kind, worker: inv.workerId, error: describeError(err) },
      "settle_failed",
    );
    return "lost";
  } finally {
    finished = true;
    clearTimeout(abortTimer);
    clearTimeout(giveUpTimer);
  }
}

/** Check the payload, find the handler (a test override first, then the registry) and run it. */
async function invoke<K extends JobKind>(kind: K, rawPayload: unknown, ctx: JobContext, overrides: HandlerOverrides | undefined): Promise<unknown> {
  const payload = parsePayload(kind, rawPayload);
  const override: JobHandler<K> | undefined = overrides?.[kind];
  const handler = override ?? (await getHandler(kind));
  return handler(payload, ctx);
}

/* ------------------------------------------------------------------------------------------------
 * Recording the outcome
 * ---------------------------------------------------------------------------------------------- */

/** Writing an outcome is worth a few tries: losing it means the whole job runs again. */
async function persist<T>(write: () => Promise<T>): Promise<T> {
  let failure: unknown;
  for (const waitMs of [0, 300, 1_500]) {
    if (waitMs > 0) await sleep(waitMs);
    try {
      return await write();
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
}

/** The handler's return value as JSON for the job row. A value that cannot be stored never fails the job. */
function resultJson(value: unknown): Json {
  if (value === undefined || value === null) return null;
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return null;
    if (text.length > MAX_RESULT_CHARS) return { note: "The result was too large to store", size: text.length };
    return JSON.parse(text) as Json;
  } catch {
    return { note: "The result could not be stored" };
  }
}

async function settleSuccess(row: JobRow, value: unknown, inv: Invocation): Promise<JobOutcome> {
  const stored = await persist(async () =>
    unwrap(await svc().rpc("complete_job", { p_id: row.id, p_worker: inv.workerId, p_result: resultJson(value) }), "complete job"),
  );
  if (stored) return "done";
  await reportLost(row, inv);
  return "lost";
}

async function settleFailure(row: JobRow, plan: FailurePlan, thrown: unknown, inv: Invocation): Promise<JobOutcome> {
  const status: string | null = await persist(async () =>
    unwrap(
      await svc().rpc("fail_job", { p_id: row.id, p_worker: inv.workerId, p_error: plan.error, p_retry: plan.retry, p_delay_seconds: plan.delaySeconds }),
      "fail job",
    ),
  );
  // The database decides: a retry is only granted while attempts remain.
  const outcome = outcomeOfFailure(status);

  const line = `[jobs] ${row.kind} ${row.id} attempt ${row.attempts}/${row.max_attempts}: ${plan.reason}, ${outcome}${outcome === "retried" ? ` in ${plan.delaySeconds}s` : ""} (${plan.error})`;
  if (plan.reason === "unexpected") console.error(line, thrown instanceof Error ? `\n${thrown.stack ?? ""}` : "");
  else if (plan.reason === "deadline") console.info(line);
  else console.warn(line);

  const paused = plan.pausePaidBackground ? await inv.holdPaidBackground() : null;
  if (plan.event) {
    const note =
      paused === null
        ? ""
        : paused === "failed"
          ? " Paid background research could not be put on hold automatically: pause it in the admin console."
          : " Paid background research is on hold until it is switched back on in the admin console.";
    await logEvent(
      plan.event.level,
      plan.event.source,
      `${plan.event.message}${note}`,
      {
        jobId: row.id,
        kind: row.kind,
        attempt: row.attempts,
        maxAttempts: row.max_attempts,
        runId: row.run_id,
        lens: row.lens,
        background: row.background,
        outcome,
        error: plan.error,
      },
      plan.event.code,
    );
  }
  if (outcome === "lost") await reportLost(row, inv);
  return outcome;
}

async function reportLost(row: JobRow, inv: Invocation): Promise<void> {
  await logEvent(
    "warn",
    "jobs",
    "A job finished after this worker had lost it; its outcome was not recorded",
    { jobId: row.id, kind: row.kind, worker: inv.workerId },
    "job_lost",
  );
}

/**
 * Hold every paid background job: the provider account cannot pay for them. Customer research
 * keeps running, and the operator sees why in the system events.
 */
async function holdPaidBackground(workerId: string): Promise<PauseResult> {
  try {
    const current = await getPolicy({ fresh: true });
    if (current.pauses.allPaidBackground) return "already_paused";
    // The preset name is passed along so that pausing does not relabel the operator's policy as "custom".
    await patchPolicy({ preset: current.preset, pauses: { allPaidBackground: true } }, null);
    return "paused";
  } catch (err) {
    await logEvent(
      "error",
      "jobs",
      "Paid background research could not be paused automatically after a billing error",
      { worker: workerId, error: describeError(err) },
      "pause_failed",
    );
    return "failed";
  }
}
