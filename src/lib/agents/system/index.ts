import "server-only";
import { FatalError } from "@/lib/errors";
import { jobErrorText } from "@/lib/jobs/policy";
import { finishAgentRun, markAgentRun, startAgentRun } from "@/lib/jobs/scheduler";
import type { JobInfo } from "@/lib/jobs/types";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrap } from "@/lib/supabase/service";
import { tick as briefingsTick } from "./briefings";
import { tick as digestsTick } from "./digests";
import { tick as explorerTick } from "./explorer";
import { tick as housekeepingTick } from "./housekeeping";
import { tick as refresherTick } from "./refresher";

/**
 * The system agents and their scheduled tick (job `agent.tick { agent }`).
 *
 * A tick selects work and queues jobs; it does not do long provider work itself. Every tick is
 * recorded in intel.agent_runs (start → finish with status, summary and cost; a failure is
 * recorded as "error" with a short message safe to show an operator, then rethrown so the job
 * system can retry). Pauses are respected here as well as in the queue: a paid agent does nothing
 * while paid background work (or all background work) is paused; the unpaid agents stop only
 * when all background work is paused.
 */

export type AgentTickContext = {
  policy: Policy;
  now: Date;
  /** The job running the tick (null when called directly). */
  job: JobInfo | null;
  signal: AbortSignal;
};

export type AgentTickResult = {
  status: "ok" | "empty" | "skipped";
  /** Counters and short notes for the operator. Never customer text. */
  summary: Record<string, number | string>;
  costUsd?: number;
};

export type SystemAgentKey = "refresher" | "explorer" | "briefings" | "digests" | "housekeeping";

type SystemAgent = { key: SystemAgentKey; paid: boolean; tick: (ctx: AgentTickContext) => Promise<AgentTickResult> };

/** The system agents, with whether their work spends money (as in the agent registry). */
export const SYSTEM_AGENTS: Readonly<Record<SystemAgentKey, SystemAgent>> = {
  refresher: { key: "refresher", paid: true, tick: (ctx) => refresherTick(ctx) },
  explorer: { key: "explorer", paid: true, tick: (ctx) => explorerTick(ctx) },
  briefings: { key: "briefings", paid: true, tick: (ctx) => briefingsTick(ctx) },
  digests: { key: "digests", paid: false, tick: (ctx) => digestsTick(ctx) },
  housekeeping: { key: "housekeeping", paid: false, tick: (ctx) => housekeepingTick(ctx) },
};

export function isSystemAgentKey(value: unknown): value is SystemAgentKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(SYSTEM_AGENTS, value);
}

/** Why an agent must not work right now, or null when it may. Pure. */
export function pauseReason(agent: { paid: boolean; enabled?: boolean; paused?: boolean }, pauses: Policy["pauses"]): string | null {
  if (pauses.allBackground) return "all background work is paused";
  if (agent.paid && pauses.allPaidBackground) return "paid background work is paused";
  if (agent.enabled === false) return "this agent is switched off";
  if (agent.paused) return "this agent is paused";
  return null;
}

export type AgentTickOutcome = AgentTickResult & { agent: SystemAgentKey; agentRunId: string | null };

/**
 * Run one system agent's tick and record it. Unknown agent keys fail for good (FatalError).
 * The agent's switch and paid flag come from the agent registry (intel.agents) when it has a row.
 */
export async function runAgentTick(agentKey: string, ctx: AgentTickContext): Promise<AgentTickOutcome> {
  if (!isSystemAgentKey(agentKey)) throw new FatalError("Unknown system agent", { code: "unknown_agent" });
  const agent = SYSTEM_AGENTS[agentKey];
  const row = unwrap(await svc().from("agents").select("paid, enabled, paused").eq("key", agentKey).maybeSingle(), "load agent");
  const reason = pauseReason({ paid: row?.paid ?? agent.paid, enabled: row?.enabled, paused: row?.paused }, ctx.policy.pauses);
  if (reason) {
    const summary = { note: reason };
    await markAgentRun(agentKey, "skipped", summary, 0);
    return { agent: agentKey, agentRunId: null, status: "skipped", summary };
  }

  const agentRunId = await startAgentRun(agentKey);
  try {
    ctx.signal.throwIfAborted();
    const result = await agent.tick(ctx);
    const costUsd = result.costUsd ?? 0;
    await finishAgentRun(agentRunId, result.status, result.summary, costUsd);
    return { ...result, costUsd, agent: agentKey, agentRunId };
  } catch (err) {
    await finishAgentRun(agentRunId, "error", {}, 0, jobErrorText(err));
    throw err;
  }
}
