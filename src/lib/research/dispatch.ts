import "server-only";
import { enqueue } from "@/lib/jobs/queue";
import { PRIORITY, type EnqueueOptions, type JobKind, type JobPayloads } from "@/lib/jobs/types";
import type { CallContext, CallOrigin } from "@/lib/xai/types";
import type { Run } from "./runs";

/**
 * How work belonging to a research run is queued and attributed.
 *
 * Every job and every provider call a run causes carries the same facts — who it is for, whether
 * it is customer or background work, which run it belongs to — so the operator's pauses hold the
 * right jobs and every dollar lands on the right line of the cost reports.
 */

type RunRef = Pick<Run, "id" | "origin" | "userId" | "mission">;

/** True for research the system started on its own (topic sweeps). */
export function isBackgroundRun(run: Pick<Run, "origin">): boolean {
  return run.origin === "agent";
}

/** Queue options for any job that belongs to `run`. */
export function jobOptionsFor(run: RunRef, extra: Partial<EnqueueOptions> = {}): EnqueueOptions {
  const background = isBackgroundRun(run);
  const priority = background ? (run.mission?.reason === "onboarding" ? PRIORITY.onboarding : PRIORITY.background) : PRIORITY.customerResearch;
  return {
    priority,
    runId: run.id,
    userId: background ? null : run.userId,
    background,
    paid: true,
    ...extra,
  };
}

/** Enqueue one job for a run. `dedupeKey` is required: every run step must be safe to enqueue twice. */
export async function enqueueRunJob<K extends JobKind>(
  run: RunRef,
  kind: K,
  payload: JobPayloads[K],
  opts: Partial<EnqueueOptions> & { dedupeKey: string },
): Promise<string> {
  return enqueue(kind, payload, jobOptionsFor(run, opts));
}

/** Stable dedupe keys of a run's steps. */
export const runJobKey = {
  plan: (runId: string) => `run:${runId}:plan`,
  search: (runId: string, searchId: string) => `run:${runId}:search:${searchId}`,
  evaluate: (runId: string, round: number, baselinesUsed: number) => `run:${runId}:evaluate:${round}:${baselinesUsed}`,
  baseline: (runId: string, creatorId: string) => `run:${runId}:baseline:${creatorId}`,
  write: (runId: string) => `run:${runId}:write`,
  sweepFinish: (runId: string) => `run:${runId}:sweep-finish`,
  lens: (runId: string, lens: string) => `run:${runId}:lens:${lens}`,
} as const;

const ORIGIN: Record<Run["origin"], CallOrigin> = {
  user: "user",
  agent: "agent",
  api: "api",
  mcp: "mcp",
  extension: "extension",
  admin: "admin",
};

/** Attribution for a provider call made on behalf of `run` (written to the cost ledger). */
export function callContextFor(
  run: Pick<Run, "id" | "origin" | "userId">,
  job: { id: string; lens?: string | null } | null,
  signal?: AbortSignal,
  lens?: string | null,
): CallContext {
  return {
    origin: ORIGIN[run.origin],
    userId: isBackgroundRun(run) ? null : run.userId,
    runId: run.id,
    jobId: job?.id ?? null,
    lens: lens ?? job?.lens ?? null,
    signal,
  };
}
