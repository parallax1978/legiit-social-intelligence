import "server-only";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { hasLiveJobForRun } from "@/lib/jobs/queue";
import { enqueueRunJob, runJobKey } from "@/lib/research/dispatch";
import { findStalledRuns, isLive, loadRun, loadRunCreators, loadRunPosts, type Run } from "@/lib/research/runs";
import { enqueueBaseline, enqueueEvaluate, failCollection, fanOutRound, finishCollection } from "./collect";

/**
 * Recovery of research runs whose work stopped (docs/RESEARCH_ENGINE.md §5). Called by the
 * scheduler, never by a job. Every handler is idempotent and every job is queued under the same
 * dedupe key as in normal operation, so recovering a run twice is harmless.
 */

/** A run whose heartbeat is older than this, and that has no live job, is stalled. */
export const STALL_MS = 4 * 60_000;
/** How long a run may take from its start before it is closed. */
export const CUSTOMER_LIMIT_MS = 45 * 60_000;
export const MISSION_LIMIT_MS = 90 * 60_000;

const TIMED_OUT = "This research took too long and was stopped. Please try again.";

/**
 * Queue the job for the run's CURRENT phase. Returns true when a job was queued (or an identical
 * live one already existed).
 */
export async function enqueueForPhase(run: Run): Promise<boolean> {
  if (run.status !== "queued" && run.status !== "running") return false;
  switch (run.phase) {
    case "planning":
      await enqueueRunJob(run, "research.plan", { runId: run.id }, { dedupeKey: runJobKey.plan(run.id) });
      return true;
    case "searching":
      return (await fanOutRound(run, run.round, { includeRunning: true })) > 0;
    case "evaluating":
    case "refining":
      await enqueueEvaluate(run, run.round, { reassess: run.strategy.lastDecision?.action === "verify" });
      return true;
    case "verifying": {
      const open = (await loadRunCreators(run.id)).filter((c) => c.baselineStatus === "pending" || c.baselineStatus === "running");
      if (open.length === 0) {
        await enqueueEvaluate(run, run.round, { reassess: true });
        return true;
      }
      for (const creator of open) await enqueueBaseline(run, creator.creatorId);
      return true;
    }
    case "writing":
      if (run.mission) await enqueueRunJob(run, "sweep.finish", { runId: run.id }, { dedupeKey: runJobKey.sweepFinish(run.id) });
      else await enqueueRunJob(run, "research.synthesize", { runId: run.id }, { dedupeKey: runJobKey.write(run.id) });
      return true;
    default:
      return false;
  }
}

async function hasOnTopicEvidence(runId: string): Promise<boolean> {
  return (await loadRunPosts(runId)).some((row) => row.role === "example" || row.role === "discussion");
}

/**
 * Close a run that ran out of time: to writing with what it has, or failed when it has nothing.
 * A run already handed to writing gets its writing step queued again, until twice its limit.
 */
async function close(run: Run, now: Date, overdueMs: number, limitMs: number): Promise<boolean> {
  if (run.status === "running" && run.phase === "writing") {
    return overdueMs <= limitMs ? enqueueForPhase(run) : failCollection(run, "time_limit", TIMED_OUT, now);
  }
  if (run.status === "running" && (await hasOnTopicEvidence(run.id))) {
    const strategy = { ...run.strategy, stopReason: "time_limit" };
    if (await finishCollection({ ...run, strategy }, { from: [run.phase], strategy })) return true;
  }
  return failCollection(run, "time_limit", TIMED_OUT, now);
}

/** Live runs among `runIds` whose heartbeat (or, before the first one, creation) is older than `staleBefore`. */
async function stalledAmong(runIds: readonly string[], staleBefore: Date): Promise<Run[]> {
  const runs = await Promise.all([...new Set(runIds)].map((id) => loadRun(id)));
  return runs.filter((run): run is Run => run !== null && isLive(run) && (run.heartbeatAt ?? run.createdAt).getTime() < staleBefore.getTime());
}

/**
 * Find stalled runs and set them going again, or close those past their time limit.
 * One run's problem never stops the others. `runIds` limits the check to these runs (an operator
 * recovering one run by hand; tests).
 */
/** Pages examined per pass: slow runs that still hold live jobs must not hide truly stalled ones behind them. */
const STALL_PAGE = 50;
const STALL_PAGES = 10;

async function allStalledRuns(staleBefore: Date): Promise<Run[]> {
  const out: Run[] = [];
  for (let page = 0; page < STALL_PAGES; page++) {
    const batch = await findStalledRuns(staleBefore, STALL_PAGE, page * STALL_PAGE);
    out.push(...batch);
    if (batch.length < STALL_PAGE) break;
  }
  return out;
}

export async function recoverRuns(now: Date, opts: { runIds?: readonly string[] } = {}): Promise<{ requeued: number; closed: number }> {
  const result = { requeued: 0, closed: 0 };
  const staleBefore = new Date(now.getTime() - STALL_MS);
  const stalled = opts.runIds ? await stalledAmong(opts.runIds, staleBefore) : await allStalledRuns(staleBefore);
  for (const run of stalled) {
    try {
      if (await hasLiveJobForRun(run.id)) continue;
      const started = (run.startedAt ?? run.createdAt).getTime();
      const limit = run.mission ? MISSION_LIMIT_MS : CUSTOMER_LIMIT_MS;
      const age = now.getTime() - started;
      if (age > limit) {
        if (await close(run, now, age - limit, limit)) result.closed += 1;
      } else if (await enqueueForPhase(run)) {
        result.requeued += 1;
      }
    } catch (err) {
      await logEvent("error", "research.recover", "A stalled research run could not be recovered", { runId: run.id, error: describeError(err) }, "run_recovery_failed");
    }
  }
  return result;
}
