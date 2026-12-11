import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { requestWorkerRun, runSchedulerTick, runWorker, type SchedulerTick, type WorkerSummary } from "@/lib/jobs";
import { recordHeartbeat } from "./heartbeat";
import { schedulerHooks } from "./scheduler-hooks";

/**
 * The operational entry points behind /api/cron/tick and /api/worker/run: who may call them, and
 * what one call does. The route files only translate this to HTTP.
 */

/**
 * Time one worker invocation may use. Both routes allow 300 seconds (the Vercel Hobby maximum);
 * the worker stops claiming 75 seconds before this budget ends and aborts jobs 10 seconds before
 * it, which leaves room for the heartbeat and the follow-up wake-up inside the same invocation.
 */
export const WORKER_BUDGET_MS = 280_000;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * True when the Authorization header carries `Bearer <CRON_SECRET>`. Compared in constant time;
 * always false when no secret is configured.
 */
export function isAuthorized(authorization: string | null, secret: string | null = env.cronSecret()): boolean {
  if (!secret || !authorization) return false;
  const match = /^\s*bearer\s+(\S+)\s*$/i.exec(authorization);
  if (!match) return false;
  return timingSafeEqual(digest(match[1]), digest(secret));
}

/** What a scheduler tick reports back (counts only). */
export type TickSummary = { agentTicks: number; sweeps: number; recovered: number; held: number; failedSteps: number };

export function summariseTick(tick: SchedulerTick): TickSummary {
  const held = tick.skipped.filter((s) => s.endsWith("is paused")).length;
  return { agentTicks: tick.agentTicks, sweeps: tick.sweeps, recovered: tick.recovered, held, failedSteps: tick.skipped.length - held };
}

/** One scheduler tick plus its heartbeat. Never throws; null when the tick itself could not run. */
export async function runTick(now: Date): Promise<TickSummary | null> {
  try {
    const summary = summariseTick(await runSchedulerTick(now, schedulerHooks()));
    await recordHeartbeat("scheduler", now, summary);
    return summary;
  } catch (err) {
    await logEvent("error", "cron", "The scheduler tick failed", { error: describeError(err) }, "cron_tick_failed");
    return null;
  }
}

/**
 * One worker invocation: run ready jobs for up to WORKER_BUDGET_MS, record the heartbeat, and
 * when ready work is left ask for the next invocation (never a second worker in this one).
 * Never throws.
 */
export async function runWorkerInvocation(startedAt: Date): Promise<WorkerSummary | null> {
  let summary: WorkerSummary;
  try {
    summary = await runWorker({ budgetMs: WORKER_BUDGET_MS });
  } catch (err) {
    const error = describeError(err);
    await recordHeartbeat("worker", startedAt, { error: true });
    await logEvent("error", "worker", "The worker invocation failed", { error }, "worker_invocation_failed");
    return null;
  }
  await recordHeartbeat("worker", new Date(startedAt.getTime() + summary.elapsedMs), {
    claimed: summary.claimed,
    done: summary.done,
    retried: summary.retried,
    failed: summary.failed,
    elapsedMs: summary.elapsedMs,
    moreWork: summary.moreWork,
  });
  if (summary.moreWork) await requestWorkerRun();
  return summary;
}
