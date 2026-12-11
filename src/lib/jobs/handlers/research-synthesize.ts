import "server-only";
import type { JobHandler } from "@/lib/jobs/types";
import { synthesizeRun } from "@/lib/research/engine/synthesize";

/**
 * "research.synthesize": write the report of a customer research run whose collection is done.
 * A run that is not (or no longer) at this step is left alone; a run that was closed by an earlier
 * attempt has its remaining follow-up work (posting the report, the notification) finished once.
 */
export const handle: JobHandler<"research.synthesize"> = async (payload, ctx) => {
  const now = new Date();
  return synthesizeRun(payload.runId, ctx, now);
};
