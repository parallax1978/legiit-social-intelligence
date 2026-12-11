import "server-only";
import type { JobHandler } from "@/lib/jobs/types";
import { planRun } from "@/lib/research/engine/plan";
import { beginRun, heartbeat, loadRun } from "@/lib/research/runs";

/**
 * "research.plan": understand the question and queue the first round of searches.
 * A run that is not (or no longer) at this step is left alone.
 */
export const handle: JobHandler<"research.plan"> = async (payload, ctx) => {
  const now = new Date();
  await beginRun(payload.runId);
  const run = await loadRun(payload.runId);
  if (!run) return { skipped: "not_found" };
  if (run.status !== "running") return { skipped: "not_running" };
  const atStart = run.phase === "planning" && run.round === 0;
  const queuing = run.phase === "searching" && run.round === 1;
  if (!atStart && !queuing) return { skipped: "past_planning" };
  await heartbeat(run.id);
  return planRun(run, ctx, now);
};
