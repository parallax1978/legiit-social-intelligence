import "server-only";
import type { JobHandler } from "@/lib/jobs/types";
import { runBaseline } from "@/lib/research/engine/baseline";
import { heartbeat, loadRun } from "@/lib/research/runs";

/** "research.baseline": compare one creator of the run with their usual results. */
export const handle: JobHandler<"research.baseline"> = async (payload, ctx) => {
  const now = new Date();
  const run = await loadRun(payload.runId);
  if (!run) return { skipped: "not_found" };
  if (run.status !== "running") return { skipped: "not_running" };
  if (run.phase !== "verifying") return { skipped: "not_verifying" };
  await heartbeat(run.id);
  return runBaseline(run, payload.creatorId, ctx, now);
};
