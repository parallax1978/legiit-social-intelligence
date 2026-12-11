import "server-only";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import { jobErrorText } from "./policy";
import { enqueue } from "./queue";
import { PRIORITY } from "./types";

/**
 * The per-minute scheduler tick, and the run history of background agents.
 *
 * A tick only puts work on the queue; it never does the work. It is safe to run late, twice in a
 * row, or twice at the same moment: agent ticks are deduplicated per agent and an agent's schedule
 * only moves forward for the tick that got there first.
 */

/* ------------------------------------------------------------------------------------------------
 * The tick
 * ---------------------------------------------------------------------------------------------- */

export type SchedulerHooks = {
  /** Start the topic sweeps that are due; resolves to how many were queued. Owned by the agents layer. */
  planSweeps?: (now: Date, policy: Policy) => Promise<number>;
  /** Get stalled research runs moving again; resolves to how many were recovered. Owned by the research layer. */
  recoverRuns?: (now: Date) => Promise<number>;
};

export type SchedulerOptions = {
  /**
   * Consider only these agents. Unset in production (every system agent is considered).
   * Tests set it so a tick they run never schedules the real agents in the shared database.
   */
  onlyAgents?: readonly string[];
};

export type SchedulerTick = {
  /** System agents whose tick was scheduled by this call. */
  agentTicks: number;
  sweeps: number;
  recovered: number;
  /** What was due but not done, in plain words: steps held by a pause, and steps that failed. */
  skipped: string[];
};

type DueAgent = { key: string; paid: boolean; interval_minutes: number; next_run_at: string | null };

/** The dedupe key of an agent's tick: at most one live tick per agent. */
export function agentTickKey(agentKey: string): string {
  return `agent:${agentKey}`;
}

/** System agents that are switched on and due at `now`, in their display order. */
async function loadDueAgents(now: Date, only: readonly string[] | undefined): Promise<DueAgent[]> {
  if (only && only.length === 0) return [];
  let query = svc()
    .from("agents")
    .select("key, paid, interval_minutes, next_run_at")
    .eq("category", "system")
    .eq("enabled", true)
    .eq("paused", false)
    .or(`next_run_at.is.null,next_run_at.lte.${now.toISOString()}`);
  if (only) query = query.in("key", [...only]);
  return unwrapRows(await query.order("sort", { ascending: true }).order("key", { ascending: true }), "load due agents");
}

/**
 * Queue one agent's tick and move its schedule forward. Returns true when this call moved the
 * schedule, false when another tick did so at the same moment.
 *
 * The job is queued first: if the process dies in between, the agent is still due and the next
 * tick finds the queued job through its dedupe key instead of adding a second one. Two ticks at
 * the same moment therefore share one job, and only one of them advances the schedule, because
 * the update applies only while `next_run_at` still has the value this tick read.
 */
async function scheduleAgent(agent: DueAgent, now: Date): Promise<boolean> {
  await enqueue(
    "agent.tick",
    { agent: agent.key },
    {
      dedupeKey: agentTickKey(agent.key),
      background: true,
      paid: agent.paid,
      lens: agent.key,
      priority: PRIORITY.background,
      maxAttempts: 2,
    },
  );
  const next = nextRunAfter(agent.next_run_at, agent.interval_minutes, now);
  const update = svc().from("agents").update({ last_run_at: now.toISOString(), next_run_at: next.toISOString() }).eq("key", agent.key);
  const unchanged = agent.next_run_at === null ? update.is("next_run_at", null) : update.eq("next_run_at", agent.next_run_at);
  return unwrapRows(await unchanged.select("key"), "advance an agent's schedule").length === 1;
}

/**
 * The next slot on the agent's own grid: one interval after the slot it was due at, skipping slots
 * already in the past. Counting from the due time (not from when the tick ran) keeps an hourly
 * agent on its hour instead of drifting later with every late tick.
 */
export function nextRunAfter(previous: string | null, intervalMinutes: number, now: Date): Date {
  const step = Math.max(intervalMinutes, 1) * 60_000;
  const due = previous === null ? Number.NaN : Date.parse(previous);
  if (!Number.isFinite(due) || due > now.getTime()) return new Date(now.getTime() + step);
  const missed = Math.floor((now.getTime() - due) / step) + 1;
  return new Date(due + missed * step);
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * One scheduler tick: queue the tick of every system agent that is due, then let the other
 * layers plan topic sweeps and recover stalled research. Never throws: a step that fails is
 * listed in `skipped`, reported to the operator, and tried again on the next tick.
 *
 * Pauses: while all background work is paused nothing background is queued (no agent ticks, no
 * sweeps); while paid background work is paused, agents that spend money are left due and the
 * unpaid ones (digests, housekeeping) still run. Recovery of research always runs.
 *
 * The caller wakes the worker afterwards (`kickWorker`).
 */
export async function runSchedulerTick(now: Date, hooks: SchedulerHooks = {}, opts: SchedulerOptions = {}): Promise<SchedulerTick> {
  const tick: SchedulerTick = { agentTicks: 0, sweeps: 0, recovered: 0, skipped: [] };
  const failed = async (step: string, err: unknown): Promise<void> => {
    const error = jobErrorText(err);
    tick.skipped.push(`${step}: ${error}`);
    await logEvent("error", "scheduler", `The scheduler could not ${step}`, { error }, "scheduler_step_failed");
  };

  try {
    const policy = await getPolicy();

    if (policy.pauses.allBackground) {
      tick.skipped.push("agent ticks and topic sweeps: all background work is paused");
    } else {
      try {
        for (const agent of await loadDueAgents(now, opts.onlyAgents)) {
          if (agent.paid && policy.pauses.allPaidBackground) {
            tick.skipped.push(`${agent.key}: paid background work is paused`);
            continue;
          }
          try {
            if (await scheduleAgent(agent, now)) tick.agentTicks++;
          } catch (err) {
            await failed(`schedule the "${agent.key}" agent`, err);
          }
        }
      } catch (err) {
        await failed("load the agents that are due", err);
      }

      if (hooks.planSweeps) {
        try {
          tick.sweeps = countOf(await hooks.planSweeps(now, policy));
        } catch (err) {
          await failed("plan topic sweeps", err);
        }
      }
    }

    if (hooks.recoverRuns) {
      try {
        tick.recovered = countOf(await hooks.recoverRuns(now));
      } catch (err) {
        await failed("recover stalled research", err);
      }
    }
  } catch (err) {
    await failed("run its tick", err);
  }
  return tick;
}

/* ------------------------------------------------------------------------------------------------
 * Agent run history (intel.agent_runs) and the agent's last status
 * ---------------------------------------------------------------------------------------------- */

export type AgentRunStatus = "ok" | "empty" | "error" | "skipped";

/** Counters and notes of one run, e.g. { searches, posts_new, creators_new, findings_new, findings_updated, note }. */
export type AgentRunSummary = Record<string, unknown>;

export type AgentRunRefs = {
  topicId?: string | null;
  /** The research run this agent run took part in, if any. */
  runId?: string | null;
};

function summaryJson(summary: AgentRunSummary): NonNullable<Json> {
  try {
    const value = JSON.parse(JSON.stringify(summary ?? {})) as Json;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function costOf(costUsd: number): number {
  return Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
}

function errorText(error: string | null | undefined): string | null {
  const text = (error ?? "").replace(/\s+/g, " ").trim();
  return text === "" ? null : text.slice(0, 500);
}

async function recordAgentStatus(agentKey: string, status: AgentRunStatus, error: string | null): Promise<void> {
  unwrap(await svc().from("agents").update({ last_status: status, last_error: status === "error" ? error : null }).eq("key", agentKey), "record agent status");
}

/**
 * Open a run for an agent and return its id for `finishAgentRun`. Also stamps the agent's
 * "last ran" time. Throws when the row cannot be written: nothing has been spent yet, so the
 * job simply runs again.
 */
export async function startAgentRun(agentKey: string, refs: AgentRunRefs = {}): Promise<string> {
  const now = new Date().toISOString();
  const row = unwrapOne(
    await svc()
      .from("agent_runs")
      .insert({ agent: agentKey, topic_id: refs.topicId ?? null, run_id: refs.runId ?? null, status: "running", started_at: now })
      .select("id")
      .single(),
    "start agent run",
  );
  unwrap(await svc().from("agents").update({ last_run_at: now }).eq("key", agentKey), "stamp agent run");
  return row.id;
}

/**
 * Close a run opened with `startAgentRun` and record the outcome on the agent.
 * `error` must be safe to show an operator (no customer text). Never throws: by the time a run
 * finishes its work is done, and failing here would only make that work run again.
 */
export async function finishAgentRun(
  agentRunId: string,
  status: AgentRunStatus,
  summary: AgentRunSummary = {},
  costUsd = 0,
  error?: string | null,
): Promise<void> {
  try {
    const message = errorText(error);
    const rows = unwrapRows(
      await svc()
        .from("agent_runs")
        .update({ status, summary: summaryJson(summary), cost_usd: costOf(costUsd), error: message, finished_at: new Date().toISOString() })
        .eq("id", agentRunId)
        .select("agent"),
      "finish agent run",
    );
    const agentKey = rows[0]?.agent;
    if (agentKey) await recordAgentStatus(agentKey, status, message);
  } catch (err) {
    await logEvent("warn", "agents", "An agent run could not be recorded", { agentRunId, status, error: describeError(err) }, "agent_run_not_recorded");
  }
}

/**
 * Record a whole run in one call (for work that is quick, or that was skipped): writes the
 * history row and the agent's last status. Never throws.
 */
export async function markAgentRun(
  agentKey: string,
  status: AgentRunStatus,
  summary: AgentRunSummary,
  costUsd: number,
  error?: string | null,
  refs: AgentRunRefs = {},
): Promise<void> {
  try {
    const now = new Date().toISOString();
    const message = errorText(error);
    unwrap(
      await svc().from("agent_runs").insert({
        agent: agentKey,
        topic_id: refs.topicId ?? null,
        run_id: refs.runId ?? null,
        status,
        summary: summaryJson(summary),
        cost_usd: costOf(costUsd),
        error: message,
        started_at: now,
        finished_at: now,
      }),
      "record agent run",
    );
    // A skipped run did no work, so it does not count as the agent having run.
    const stamp = status === "skipped" ? {} : { last_run_at: now };
    unwrap(await svc().from("agents").update({ ...stamp, last_status: status, last_error: status === "error" ? message : null }).eq("key", agentKey), "record agent status");
  } catch (err) {
    await logEvent("warn", "agents", "An agent run could not be recorded", { agent: agentKey, status, error: describeError(err) }, "agent_run_not_recorded");
  }
}
