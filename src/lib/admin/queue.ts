import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { audit } from "@/lib/events";
import { cancelJobsForRun, retryDeadJob, type RetryJobResult } from "@/lib/jobs";
import { refundResearchAllowance } from "@/lib/research/allowance";
import { cancelRunRow, loadRun } from "@/lib/research/runs";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { CUSTOMER_ORIGINS } from "./cost-math";
import { readPages } from "./costs";
import { assertOperator } from "./guard";
import { loadHolds, readyWork } from "./holds";
import type { FailedJobView, LiveRunView, QueueKindRow, QueueView } from "./types";

const FAILED_LIMIT = 60;
const LIVE_RUNS_LIMIT = 40;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** A short error code from a stored job error ("ProviderError: …" → "ProviderError"). */
export function errorCodeOf(error: string | null): string | null {
  if (!error) return null;
  const match = /^([A-Za-z][\w.]{1,40}):\s/.exec(error.trim());
  return match ? match[1] : null;
}

/** Live jobs by kind and state, the oldest waiting job, failed jobs and research runs in progress. */
export async function getQueue(actor: Actor | null, now: Date): Promise<QueueView> {
  assertOperator(actor);
  const policy = await getPolicy({ fresh: true });
  const holds = await loadHolds(policy);

  const [overview, readyAll, readyFree, failedRows, runRows] = await Promise.all([
    svc()
      .rpc("queue_overview")
      .then((r) => unwrapRows(r, "load the queue overview")),
    readyWork(now, null),
    readyWork(now, holds),
    svc()
      .from("jobs")
      .select("id, kind, status, attempts, max_attempts, error, finished_at, updated_at, run_id, lens, background")
      .in("status", ["failed", "dead"])
      .order("updated_at", { ascending: false })
      .limit(FAILED_LIMIT)
      .then((r) => unwrapRows(r, "load failed jobs")),
    svc()
      .from("research_runs")
      .select("id, origin, depth, status, phase, round, topic_id, created_at, heartbeat_at, cost_usd")
      .in("status", ["queued", "running"])
      .order("created_at", { ascending: true })
      .limit(LIVE_RUNS_LIMIT)
      .then((r) => unwrapRows(r, "load live research runs")),
  ]);

  const kinds = new Map<string, QueueKindRow>();
  for (const row of overview) {
    const k = kinds.get(row.kind) ?? { kind: row.kind, queued: 0, running: 0, failed: 0, dead: 0, done24h: 0, cancelled24h: 0, oldestQueuedAt: null };
    const n = Number(row.jobs) || 0;
    if (row.status === "queued") {
      k.queued += n;
      k.oldestQueuedAt = row.oldest;
    } else if (row.status === "running") k.running += n;
    else if (row.status === "failed") k.failed += n;
    else if (row.status === "dead") k.dead += n;
    else if (row.status === "done") k.done24h += n;
    else if (row.status === "cancelled") k.cancelled24h += n;
    kinds.set(row.kind, k);
  }
  const kindRows = [...kinds.values()].sort((a, b) => b.queued + b.running - (a.queued + a.running) || a.kind.localeCompare(b.kind));

  // Live jobs per run, for the runs table.
  const runIds = runRows.map((r) => r.id);
  const liveByRun = new Map<string, number>();
  if (runIds.length > 0) {
    // Read in pages: a single read stops silently at 1,000 rows.
    const jobs = await readPages<{ id: string; run_id: string | null }>(
      (a, b) => svc().from("jobs").select("id, run_id").in("run_id", runIds).in("status", ["queued", "running"]).order("id").range(a, b),
      100_000,
      "count live jobs of runs",
    );
    for (const j of jobs.rows) if (j.run_id) liveByRun.set(j.run_id, (liveByRun.get(j.run_id) ?? 0) + 1);
  }
  // Topic names only for background sweeps: a customer run's topic says what they asked about.
  const sweepTopicIds = [...new Set(runRows.filter((r) => r.origin === "agent" && r.topic_id).map((r) => r.topic_id as string))];
  const topicNames = new Map<string, string>();
  if (sweepTopicIds.length > 0) {
    for (const t of unwrapRows(await svc().from("topics").select("id, name").in("id", sweepTopicIds), "load sweep topics")) topicNames.set(t.id, t.name);
  }

  const failed: FailedJobView[] = failedRows.map((j) => ({
    id: j.id,
    kind: j.kind,
    status: j.status === "dead" ? "dead" : "failed",
    attempts: j.attempts,
    maxAttempts: j.max_attempts,
    code: errorCodeOf(j.error),
    error: j.error,
    finishedAt: j.finished_at ?? j.updated_at,
    runId: j.run_id,
    lens: j.lens,
    background: j.background,
  }));

  const liveRuns: LiveRunView[] = runRows.map((r) => ({
    id: r.id,
    origin: r.origin,
    depth: r.depth,
    status: r.status,
    phase: r.phase,
    round: r.round,
    topic: r.origin === "agent" && r.topic_id ? (topicNames.get(r.topic_id) ?? null) : null,
    createdAt: r.created_at,
    heartbeatAt: r.heartbeat_at,
    costUsd: Number(r.cost_usd) || 0,
    liveJobs: liveByRun.get(r.id) ?? 0,
  }));

  const totals = kindRows.reduce((acc, k) => ({ queued: acc.queued + k.queued, running: acc.running + k.running }), { queued: 0, running: 0 });
  return {
    generatedAt: now.toISOString(),
    kinds: kindRows,
    totals: { ...totals, held: Math.max(readyAll.count - readyFree.count, 0), readyNotHeld: readyFree.count },
    oldestWaiting: readyAll.oldest ? { kind: readyAll.oldest.kind, createdAt: readyAll.oldest.createdAt, runAt: readyAll.oldest.runAt } : null,
    holds: { paid: holds.paid, background: holds.background, lenses: [...holds.lenses] },
    failed,
    liveRuns,
  };
}

/** Queue figures for the Overview: waiting, running, held, failed in the last 24 hours. */
export async function queueSummary(now: Date): Promise<{ waiting: number; running: number; held: number; failed24h: number; oldestWaitingAt: string | null }> {
  const policy = await getPolicy();
  const holds = await loadHolds(policy);
  const since = new Date(now.getTime() - 86_400_000).toISOString();
  const [waiting, running, failed24h, readyAll, readyFree] = await Promise.all([
    svc().from("jobs").select("id", { count: "exact", head: true }).eq("status", "queued"),
    svc().from("jobs").select("id", { count: "exact", head: true }).eq("status", "running"),
    svc().from("jobs").select("id", { count: "exact", head: true }).in("status", ["failed", "dead"]).gte("updated_at", since),
    readyWork(now, null),
    readyWork(now, holds),
  ]);
  unwrap(waiting, "count waiting jobs");
  unwrap(running, "count running jobs");
  unwrap(failed24h, "count failed jobs");
  return {
    waiting: waiting.count ?? 0,
    running: running.count ?? 0,
    held: Math.max(readyAll.count - readyFree.count, 0),
    failed24h: failed24h.count ?? 0,
    oldestWaitingAt: readyAll.oldest?.runAt ?? null,
  };
}

const RETRY_MESSAGES: Record<Exclude<RetryJobResult, { requeued: true }>["reason"], string> = {
  not_found: "That job no longer exists.",
  not_failed: "That job is not in a failed state any more.",
  already_queued: "The same work is already waiting in the queue.",
};

/** Operator action: give a failed or dead job a fresh set of attempts. */
export async function retryJob(actor: Actor | null, jobId: string): Promise<{ ok: boolean; message: string }> {
  assertOperator(actor);
  if (!isUuid(jobId)) return { ok: false, message: "That job no longer exists." };
  const result = await retryDeadJob(jobId);
  if (!result.requeued) return { ok: false, message: RETRY_MESSAGES[result.reason] };
  await audit(actor.userId, "admin.job.retry", jobId, {});
  return { ok: true, message: "The job is back in the queue." };
}

/**
 * Operator action: stop a research run. The run is marked cancelled first (so recovery does not
 * restart it), then its waiting jobs are cancelled; jobs already running notice and stop. A
 * customer whose run is stopped by an operator gets today's allowance unit back.
 */
export async function stopRun(actor: Actor | null, runId: string, now: Date): Promise<{ ok: boolean; message: string; cancelledJobs: number }> {
  assertOperator(actor);
  if (!isUuid(runId)) return { ok: false, message: "That run no longer exists.", cancelledJobs: 0 };
  const run = await loadRun(runId);
  if (!run) return { ok: false, message: "That run no longer exists.", cancelledJobs: 0 };
  const stopped = await cancelRunRow(runId);
  const cancelledJobs = await cancelJobsForRun(runId);
  if (!stopped && cancelledJobs === 0) return { ok: false, message: "That run had already finished.", cancelledJobs };
  if (stopped && CUSTOMER_ORIGINS.includes(run.origin)) await refundResearchAllowance(run, now);
  await audit(actor.userId, "admin.run.stop", runId, { origin: run.origin, cancelledJobs, runWasLive: stopped });
  return { ok: true, message: `Stopped. ${cancelledJobs} waiting job${cancelledJobs === 1 ? "" : "s"} cancelled.`, cancelledJobs };
}
