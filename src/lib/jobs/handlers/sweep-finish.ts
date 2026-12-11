import "server-only";
import { finishSweep } from "@/lib/agents/sweep";
import type { JobHandler } from "@/lib/jobs/types";

/**
 * "sweep.finish": collection of a sweep is over (phase "writing"). Records related subjects and
 * working queries, then queues one analysis job per lens (src/lib/agents/sweep.ts). Quietly does
 * nothing for a run that is not a running sweep in that phase.
 */
export const handle: JobHandler<"sweep.finish"> = async (payload, ctx) => {
  const now = new Date();
  return finishSweep(payload.runId, ctx.policy, now);
};
