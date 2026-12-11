import "server-only";
import { sweepJobKey } from "@/lib/agents/requests";
import type { Actor } from "@/lib/auth/actor";
import { audit } from "@/lib/events";
import { PRIORITY, agentTickKey, enqueue } from "@/lib/jobs";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { agentSpend, readPages } from "./costs";
import { assertOperator } from "./guard";
import { AGENT_INTERVAL_MAX, AGENT_INTERVAL_MIN } from "./policy-fields";
import type { AgentView, Spend } from "./types";

type AgentRow = {
  key: string;
  name: string;
  description: string;
  category: string;
  paid: boolean;
  enabled: boolean;
  paused: boolean;
  interval_minutes: number;
  last_run_at: string | null;
  next_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
};

/** Rows read per list below. */
const ROWS_CAP = 200_000;

const AGENT_COLUMNS = "key, name, description, category, paid, enabled, paused, interval_minutes, last_run_at, next_run_at, last_status, last_error";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function loadAgent(key: string): Promise<AgentRow | null> {
  const rows = unwrapRows(await svc().from("agents").select(AGENT_COLUMNS).eq("key", key).limit(1), "load an agent");
  return rows[0] ?? null;
}

/** Topics whose pass for this lens is due at `now` (active, with enough demand). */
async function lensDue(key: string, now: Date, minDemand: number): Promise<{ due: number; nextDueAt: string | null }> {
  const iso = now.toISOString();
  const [active, notDue, next] = await Promise.all([
    svc().from("topics").select("id", { count: "exact", head: true }).eq("status", "active").gte("demand_score", minDemand),
    svc()
      .from("topic_lens_state")
      .select("topic_id, topics!inner(id)", { count: "exact", head: true })
      .eq("lens", key)
      .gt("next_due_at", iso)
      .eq("topics.status", "active")
      .gte("topics.demand_score", minDemand),
    svc()
      .from("topic_lens_state")
      .select("next_due_at, topics!inner(id)")
      .eq("lens", key)
      .gt("next_due_at", iso)
      .eq("topics.status", "active")
      .gte("topics.demand_score", minDemand)
      .order("next_due_at", { ascending: true })
      .limit(1),
  ]);
  unwrap(active, "count active topics");
  unwrap(notDue, "count topics not yet due");
  const nextRow = unwrapRows(next, "find the next due topic")[0];
  return { due: Math.max((active.count ?? 0) - (notDue.count ?? 0), 0), nextDueAt: nextRow?.next_due_at ?? null };
}

/** Every agent with its schedule, last run, activity and 30-day spend. */
export async function listAgents(actor: Actor | null, now: Date): Promise<AgentView[]> {
  assertOperator(actor);
  const policy = await getPolicy();
  const since = new Date(now.getTime() - 86_400_000).toISOString();
  const [agents, spend, live, recent] = await Promise.all([
    svc()
      .from("agents")
      .select(AGENT_COLUMNS)
      .order("sort", { ascending: true })
      .order("key", { ascending: true })
      .then((r) => unwrapRows(r, "load agents")),
    agentSpend(now),
    // Read in pages: a single read stops silently at 1,000 rows.
    readPages<{ id: string; lens: string | null }>(
      (a, b) => svc().from("jobs").select("id, lens").in("status", ["queued", "running"]).not("lens", "is", null).order("id").range(a, b),
      ROWS_CAP,
      "count live agent jobs",
    ).then((r) => r.rows),
    readPages<{ id: string; agent: string }>(
      (a, b) => svc().from("agent_runs").select("id, agent").gte("started_at", since).order("id").range(a, b),
      ROWS_CAP,
      "count recent agent runs",
    ).then((r) => r.rows),
  ]);

  const liveByAgent = new Map<string, number>();
  for (const j of live) if (j.lens) liveByAgent.set(j.lens, (liveByAgent.get(j.lens) ?? 0) + 1);
  const runsByAgent = new Map<string, number>();
  for (const r of recent) runsByAgent.set(r.agent, (runsByAgent.get(r.agent) ?? 0) + 1);

  return Promise.all(
    agents.map(async (a): Promise<AgentView> => {
      const [lastRunRows, lens] = await Promise.all([
        svc()
          .from("agent_runs")
          .select("status, started_at, finished_at, cost_usd, summary")
          .eq("agent", a.key)
          .order("started_at", { ascending: false })
          .limit(1)
          .then((r) => unwrapRows(r, "load an agent's last run")),
        a.category === "lens" ? lensDue(a.key, now, policy.background.minDemand) : Promise.resolve(null),
      ]);
      const last = lastRunRows[0];
      const cost: Spend = spend.get(a.key) ?? { measured: 0, estimated: 0 };
      return {
        key: a.key,
        name: a.name,
        description: a.description,
        category: a.category === "system" ? "system" : "lens",
        paid: a.paid,
        enabled: a.enabled,
        paused: a.paused,
        intervalMinutes: a.interval_minutes,
        lastRunAt: last?.started_at ?? a.last_run_at,
        nextDueAt: a.category === "system" ? a.next_run_at : (lens?.nextDueAt ?? null),
        topicsDue: lens ? lens.due : null,
        lastStatus: last?.status ?? a.last_status,
        lastError: a.last_error,
        lastRun: last
          ? { status: last.status, startedAt: last.started_at, finishedAt: last.finished_at, costUsd: Number(last.cost_usd) || 0, summary: isRecord(last.summary) ? last.summary : {} }
          : null,
        runs24h: runsByAgent.get(a.key) ?? 0,
        liveJobs: liveByAgent.get(a.key) ?? 0,
        cost30Days: cost,
      };
    }),
  );
}

export type AgentActionResult = { ok: boolean; message: string };

/** Operator action: pause or resume one agent. Its waiting jobs are held while it is paused. */
export async function setAgentPaused(actor: Actor | null, key: string, paused: boolean, now: Date): Promise<AgentActionResult> {
  assertOperator(actor);
  const agent = await loadAgent(key);
  if (!agent) return { ok: false, message: "That agent does not exist." };
  if (agent.paused === paused) return { ok: true, message: paused ? `${agent.name} was already paused.` : `${agent.name} was already running.` };
  unwrap(await svc().from("agents").update({ paused, updated_at: now.toISOString() }).eq("key", key), "pause or resume an agent");
  await audit(actor.userId, paused ? "admin.agent.pause" : "admin.agent.resume", key, { agent: key, paused });
  return { ok: true, message: paused ? `${agent.name} is paused. Its waiting work is held.` : `${agent.name} is running again.` };
}

/** Operator action: switch an agent on or off entirely (off is a long-term pause). */
export async function setAgentEnabled(actor: Actor | null, key: string, enabled: boolean, now: Date): Promise<AgentActionResult> {
  assertOperator(actor);
  const agent = await loadAgent(key);
  if (!agent) return { ok: false, message: "That agent does not exist." };
  if (agent.enabled === enabled) return { ok: true, message: enabled ? `${agent.name} was already on.` : `${agent.name} was already off.` };
  unwrap(await svc().from("agents").update({ enabled, updated_at: now.toISOString() }).eq("key", key), "switch an agent on or off");
  await audit(actor.userId, enabled ? "admin.agent.enable" : "admin.agent.disable", key, { agent: key, enabled });
  return { ok: true, message: enabled ? `${agent.name} is switched on.` : `${agent.name} is switched off.` };
}

/**
 * Operator action: change how often an agent runs. For a system agent the next run moves to
 * "last run + new interval" (or stays due now when it never ran).
 */
export async function setAgentInterval(actor: Actor | null, key: string, minutes: number, now: Date): Promise<AgentActionResult> {
  assertOperator(actor);
  if (!Number.isInteger(minutes) || minutes < AGENT_INTERVAL_MIN || minutes > AGENT_INTERVAL_MAX) {
    return { ok: false, message: `Choose between ${AGENT_INTERVAL_MIN} and ${AGENT_INTERVAL_MAX.toLocaleString("en-US")} minutes.` };
  }
  const agent = await loadAgent(key);
  if (!agent) return { ok: false, message: "That agent does not exist." };
  if (agent.interval_minutes === minutes) return { ok: true, message: `${agent.name} already runs every ${minutes} minutes.` };
  const patch: { interval_minutes: number; updated_at: string; next_run_at?: string | null } = { interval_minutes: minutes, updated_at: now.toISOString() };
  if (agent.category === "system" && agent.last_run_at) {
    patch.next_run_at = new Date(Date.parse(agent.last_run_at) + minutes * 60_000).toISOString();
  }
  unwrap(await svc().from("agents").update(patch).eq("key", key), "change an agent's interval");
  await audit(actor.userId, "admin.agent.interval", key, { agent: key, from: agent.interval_minutes, to: minutes });
  return { ok: true, message: `${agent.name} now runs every ${minutes} minutes.` };
}

/**
 * Operator action: run an agent now, outside its schedule.
 *  - System agent: its tick is queued (the same job the scheduler queues; never two at once).
 *  - Lens agent: a sweep of that lens alone is queued for the highest-demand active topics
 *    (as many as one background cycle sweeps, at least one).
 * Refused while the agent, or the kind of work it does, is paused: the job would only wait.
 */
export async function runAgentNow(actor: Actor | null, key: string, now: Date): Promise<AgentActionResult & { jobs: number }> {
  assertOperator(actor);
  const agent = await loadAgent(key);
  if (!agent) return { ok: false, message: "That agent does not exist.", jobs: 0 };
  const policy = await getPolicy({ fresh: true });
  if (!agent.enabled) return { ok: false, message: `${agent.name} is switched off. Switch it on first.`, jobs: 0 };
  if (agent.paused) return { ok: false, message: `${agent.name} is paused. Resume it first.`, jobs: 0 };
  if (policy.pauses.allBackground) return { ok: false, message: "All background work is paused. Lift that pause first.", jobs: 0 };
  if (agent.paid && policy.pauses.allPaidBackground) return { ok: false, message: "Paid background work is paused. Lift that pause first.", jobs: 0 };

  if (agent.category === "system") {
    const jobId = await enqueue(
      "agent.tick",
      { agent: agent.key },
      { dedupeKey: agentTickKey(agent.key), background: true, paid: agent.paid, lens: agent.key, priority: PRIORITY.background, maxAttempts: 2 },
    );
    await audit(actor.userId, "admin.agent.run", key, { agent: key, jobId, at: now.toISOString() });
    return { ok: true, message: `${agent.name} is queued to run now.`, jobs: 1 };
  }

  const limit = Math.max(1, policy.background.topicsPerCycle);
  const topics = unwrapRows(
    await svc().from("topics").select("id").eq("status", "active").order("demand_score", { ascending: false }).order("id", { ascending: true }).limit(limit),
    "choose topics to sweep",
  );
  if (topics.length === 0) return { ok: false, message: "There are no active topics to sweep.", jobs: 0 };
  const jobIds: string[] = [];
  for (const topic of topics) {
    jobIds.push(
      await enqueue(
        "sweep.start",
        { topicId: topic.id, lenses: [agent.key], reason: "manual" },
        { dedupeKey: sweepJobKey(topic.id), background: true, paid: agent.paid, lens: agent.key, priority: PRIORITY.background, maxAttempts: 2 },
      ),
    );
  }
  await audit(actor.userId, "admin.agent.run", key, { agent: key, topics: topics.length, at: now.toISOString() });
  return { ok: true, message: `${agent.name} is queued for ${topics.length} topic${topics.length === 1 ? "" : "s"}. A topic already being swept keeps its current sweep.`, jobs: jobIds.length };
}
