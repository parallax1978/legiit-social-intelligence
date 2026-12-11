import "server-only";
import { runAgentTick } from "@/lib/agents/system";
import type { JobHandler } from "@/lib/jobs/types";

/** "agent.tick": one system agent's scheduled tick (src/lib/agents/system). */
export const handle: JobHandler<"agent.tick"> = async (payload, ctx) => {
  const now = new Date();
  const outcome = await runAgentTick(payload.agent, { policy: ctx.policy, now, job: ctx.job, signal: ctx.signal });
  return { agent: outcome.agent, status: outcome.status, summary: outcome.summary, costUsd: outcome.costUsd ?? 0 };
};
