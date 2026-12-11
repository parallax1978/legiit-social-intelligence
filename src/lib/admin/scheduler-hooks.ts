import "server-only";
import { planSweeps } from "@/lib/agents/sweep";
import type { SchedulerHooks } from "@/lib/jobs";
import { recoverRuns } from "@/lib/research/engine/recover";

/**
 * The parts of the scheduler tick that belong to other layers:
 *  - planSweeps (agents layer): queue the topic sweeps that are due;
 *  - recoverRuns (research layer): get stalled research moving again, or close runs past their
 *    time limit. The tick reports both as "recovered": stalled runs that were dealt with.
 */
export function schedulerHooks(): SchedulerHooks {
  return {
    planSweeps,
    recoverRuns: async (now) => {
      const { requeued, closed } = await recoverRuns(now);
      return requeued + closed;
    },
  };
}
