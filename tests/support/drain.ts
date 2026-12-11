/**
 * Test helper: run a test's OWN queued jobs to completion, in-process.
 *
 * Integration tests share one database and one job table. The real worker (`runWorker`) claims
 * whatever is ready, so a test that used it would run — and break — other tests' jobs. This
 * helper claims only the jobs that match the filter it is given, calls their handlers directly,
 * and settles them through the same database functions the worker uses.
 *
 * Never call `runWorker` from an engine test. Use this.
 */
import { describeError, isRetryable } from "@/lib/errors";
import { getHandler } from "@/lib/jobs/registry";
import type { JobContext, JobHandler, JobKind, JobPayloads } from "@/lib/jobs/types";
import { getPolicy } from "@/lib/settings/store";
import type { Tables } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";

type JobRow = Tables<"jobs">;

export type DrainOptions = {
  /** Jobs of these research runs. */
  runIds?: string[];
  /** Jobs queued on behalf of these users (includes runs they start later). */
  userIds?: string[];
  /** Background sweeps of these topics: follows the runs created for them. */
  topicIds?: string[];
  /** Jobs whose dedupe key starts with this text. */
  dedupePrefix?: string;
  /** Extra matcher over a queued job (for payload-based ownership). */
  match?: (job: JobRow) => boolean;
  /** Run only these kinds; every other matching job stays queued. */
  kinds?: JobKind[];
  /** Replace handlers (for example a stub for a step another module owns). */
  handlers?: Partial<{ [K in JobKind]: JobHandler<K> }>;
  /** Stop after this many job executions (default 300). */
  maxJobs?: number;
  /** Jobs run side by side (default 1). Use 4 in at least one test per suite to exercise races. */
  concurrency?: number;
  /** Also run jobs scheduled for later (retries with a delay, delayed emails). Default true. */
  ignoreDelay?: boolean;
  /** Milliseconds a handler is told it has (default 240000). */
  budgetMs?: number;
};

export type DrainResult = {
  ran: number;
  done: number;
  retried: number;
  failed: number;
  byKind: Record<string, number>;
  /** Matching jobs still queued when draining stopped (kinds filtered out, or maxJobs reached). */
  left: number;
  errors: { kind: string; error: string }[];
};

const WORKER = `test-drain-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

async function sweepRunIds(topicIds: string[]): Promise<string[]> {
  if (topicIds.length === 0) return [];
  const rows = unwrapRows(await svc().from("research_runs").select("id").eq("origin", "agent").in("topic_id", topicIds), "find sweep runs");
  return rows.map((r) => r.id);
}

function payloadField(job: JobRow, key: string): string | null {
  const payload = job.payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const value = (payload as Record<string, unknown>)[key];
    return typeof value === "string" ? value : null;
  }
  return null;
}

async function matching(opts: DrainOptions): Promise<JobRow[]> {
  const runIds = new Set([...(opts.runIds ?? []), ...(await sweepRunIds(opts.topicIds ?? []))]);
  const userIds = new Set(opts.userIds ?? []);
  const topicIds = new Set(opts.topicIds ?? []);
  const queued = unwrapRows(await svc().from("jobs").select("*").eq("status", "queued").order("priority", { ascending: true }).order("run_at", { ascending: true }).limit(1000), "list queued jobs");
  const now = Date.now();
  return queued.filter((job) => {
    if (opts.ignoreDelay === false && new Date(job.run_at).getTime() > now) return false;
    if (job.run_id && runIds.has(job.run_id)) return true;
    if (job.user_id && userIds.has(job.user_id)) return true;
    const payloadRun = payloadField(job, "runId");
    if (payloadRun && runIds.has(payloadRun)) return true;
    const payloadUser = payloadField(job, "userId");
    if (payloadUser && userIds.has(payloadUser)) return true;
    const payloadTopic = payloadField(job, "topicId");
    if (payloadTopic && topicIds.has(payloadTopic)) return true;
    if (opts.dedupePrefix && job.dedupe_key && job.dedupe_key.startsWith(opts.dedupePrefix)) return true;
    return opts.match ? opts.match(job) : false;
  });
}

async function claim(job: JobRow): Promise<JobRow | null> {
  const rows = unwrapRows(
    await svc()
      .from("jobs")
      .update({
        status: "running",
        locked_by: WORKER,
        locked_until: new Date(Date.now() + 10 * 60_000).toISOString(),
        attempts: job.attempts + 1,
        started_at: job.started_at ?? new Date().toISOString(),
      })
      .eq("id", job.id)
      .eq("status", "queued")
      .eq("attempts", job.attempts)
      .select("*"),
    "claim test job",
  );
  return rows[0] ?? null;
}

async function execute(job: JobRow, opts: DrainOptions, result: DrainResult): Promise<void> {
  const kind = job.kind as JobKind;
  result.ran++;
  result.byKind[kind] = (result.byKind[kind] ?? 0) + 1;
  const controller = new AbortController();
  const started = Date.now();
  const budget = opts.budgetMs ?? 240_000;
  const ctx: JobContext = {
    job: {
      id: job.id,
      kind,
      attempts: job.attempts,
      maxAttempts: job.max_attempts,
      runId: job.run_id,
      userId: job.user_id,
      lens: job.lens,
      background: job.background,
      paid: job.paid,
    },
    policy: await getPolicy({ fresh: true }),
    signal: controller.signal,
    remainingMs: () => Math.max(budget - (Date.now() - started), 0),
    extendLease: async () => {},
    isLastAttempt: job.attempts >= job.max_attempts,
  };
  try {
    const override = opts.handlers?.[kind] as JobHandler | undefined;
    const handler = override ?? ((await getHandler(kind)) as JobHandler);
    const output = await handler(job.payload as JobPayloads[JobKind], ctx);
    unwrap(await svc().rpc("complete_job", { p_id: job.id, p_worker: WORKER, p_result: (output ?? null) as never }), "complete test job");
    result.done++;
  } catch (err) {
    const retry = isRetryable(err);
    const status = unwrap(
      await svc().rpc("fail_job", { p_id: job.id, p_worker: WORKER, p_error: describeError(err), p_retry: retry, p_delay_seconds: 0 }),
      "fail test job",
    );
    if (status === "queued") result.retried++;
    else {
      result.failed++;
      result.errors.push({ kind, error: describeError(err) });
    }
  }
}

/**
 * Run matching jobs until none are left (jobs enqueued by handlers are picked up as they appear).
 * At least one of runIds / userIds / topicIds / dedupePrefix / match must be given.
 */
export async function drainJobs(opts: DrainOptions): Promise<DrainResult> {
  if (!opts.runIds?.length && !opts.userIds?.length && !opts.topicIds?.length && !opts.dedupePrefix && !opts.match) {
    throw new Error("drainJobs needs a filter: it must only ever run the calling test's own jobs");
  }
  const result: DrainResult = { ran: 0, done: 0, retried: 0, failed: 0, byKind: {}, left: 0, errors: [] };
  const maxJobs = opts.maxJobs ?? 300;
  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const allowed = opts.kinds ? new Set<string>(opts.kinds) : null;

  for (;;) {
    const ready = (await matching(opts)).filter((job) => !allowed || allowed.has(job.kind));
    if (ready.length === 0 || result.ran >= maxJobs) break;
    const batch = ready.slice(0, Math.min(concurrency, maxJobs - result.ran));
    const claimed = (await Promise.all(batch.map(claim))).filter((j): j is JobRow => j !== null);
    if (claimed.length === 0) continue;
    await Promise.all(claimed.map((job) => execute(job, opts, result)));
  }
  result.left = (await matching(opts)).length;
  return result;
}

/** Remove every job that matches (test clean-up). */
export async function deleteJobs(opts: Pick<DrainOptions, "runIds" | "userIds" | "dedupePrefix">): Promise<void> {
  const db = svc();
  if (opts.runIds?.length) unwrap(await db.from("jobs").delete().in("run_id", opts.runIds), "delete test jobs");
  if (opts.userIds?.length) unwrap(await db.from("jobs").delete().in("user_id", opts.userIds), "delete test jobs");
  if (opts.dedupePrefix) unwrap(await db.from("jobs").delete().like("dedupe_key", `${opts.dedupePrefix}%`), "delete test jobs");
}
