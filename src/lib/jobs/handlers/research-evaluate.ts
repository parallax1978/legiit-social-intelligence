import "server-only";
import type { JobHandler } from "@/lib/jobs/types";
import { evaluateRun } from "@/lib/research/engine/evaluate";
import { baselinesSettled, heartbeat, loadRun, roundSettled, transition } from "@/lib/research/runs";

/**
 * "research.evaluate": judge, measure, count and decide for the run's current round.
 * Only one worker gets to evaluate a round (compare-and-set into "evaluating"); a retry that finds
 * the run already evaluating this round continues where the last attempt stopped.
 */
export const handle: JobHandler<"research.evaluate"> = async (payload, ctx) => {
  const now = new Date();
  const run = await loadRun(payload.runId);
  if (!run) return { skipped: "not_found" };
  if (run.status !== "running") return { skipped: "not_running" };
  if (run.round !== payload.round) return { skipped: "other_round" };
  const reassess = payload.reassess === true;

  if (run.phase !== "evaluating") {
    const expected = reassess ? "verifying" : "searching";
    if (run.phase !== expected) return { skipped: "not_ready" };
    if (!(await roundSettled(run.id, run.round))) return { skipped: "round_open" };
    if (reassess && !(await baselinesSettled(run.id))) return { skipped: "baselines_open" };
    const moved = await transition(run.id, { phases: [expected], round: run.round }, { phase: "evaluating" });
    if (!moved) return { skipped: "taken" };
  } else if (!(await roundSettled(run.id, run.round))) {
    return { skipped: "round_open" };
  }
  await heartbeat(run.id);
  return evaluateRun({ ...run, phase: "evaluating" }, payload, ctx, now);
};
