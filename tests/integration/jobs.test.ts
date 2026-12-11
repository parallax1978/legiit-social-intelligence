import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { FatalError, ProviderError, RetryableError } from "@/lib/errors";
import { backoffSeconds } from "@/lib/jobs/policy";
import { cancelJobsForRun, countLiveJobs, enqueue, enqueueMany, hasLiveJobForRun, retryDeadJob } from "@/lib/jobs/queue";
import { agentTickKey, finishAgentRun, markAgentRun, runSchedulerTick, startAgentRun, type SchedulerHooks } from "@/lib/jobs/scheduler";
import { PRIORITY, type EnqueueOptions, type JobContext, type JobHandler, type WorkerSummary } from "@/lib/jobs/types";
import { runWorker, type WorkerOptions } from "@/lib/jobs/worker";
import { resolvePolicy, type Policy } from "@/lib/settings/policy";
import { clearPolicyCache, getPolicy, patchPolicy } from "@/lib/settings/store";
import type { Json, Tables } from "@/lib/supabase/database.types";
import { svc } from "@/lib/supabase/service";

/**
 * The job system against the local database.
 *
 * This database is shared with every other integration test, and a real worker takes whatever
 * is ready. So that a worker started here can never run somebody else's job:
 *   - every job of this file is an "email.send" job with a template starting "test-<suffix>",
 *     queued ahead of everything else (priority -1000);
 *   - every worker is told how many jobs it may take (`maxJobs`), which is never more than the
 *     number of this file's jobs that are ready at that moment;
 *   - before a worker starts, the queue is checked for jobs of other tests; if there are any,
 *     the test is skipped instead of taking the risk.
 * Agents are this file's own rows too; the real agents and their schedules are never touched.
 */

// The settings store is wrapped, not replaced: calls go to the real implementation unless a test
// swaps in a policy. Pauses can then be tested without changing the stored operator policy that
// every other test reads. (The billing test does change it, on purpose, and puts it back.)
vi.mock("@/lib/settings/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/store")>();
  return { ...actual, getPolicy: vi.fn(actual.getPolicy), patchPolicy: vi.fn(actual.patchPolicy) };
});

// One job kind gets a handler of this file's own in the place where the registry looks for it, so
// that a worker without test handlers (as in production) can be watched loading it. Whatever the
// real handler of that kind does is never run here.
vi.mock("@/lib/jobs/handlers/creator-report", () => ({
  handle: async (payload: { reportId: string }) => ({ loadedFrom: "registry", reportId: payload.reportId }),
}));

type JobRow = Tables<"jobs">;
type AgentRow = Tables<"agents">;
type SettingsRow = Tables<"settings">;
type EmailHandler = JobHandler<"email.send">;

const db = svc();
const suffix = randomUUID().slice(0, 8);
const TAG = `jobs-test-${suffix}`;
/** Ahead of every real priority (the lowest real one is 10). */
const FIRST = -1000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
/**
 * The scheduler tests live in the year 2090: an agent that is "due" there is not due for any
 * real scheduler tick another test may run in the meantime.
 */
const FUTURE = Date.UTC(2090, 0, 1, 12, 0, 0);

const realGetPolicy = vi.mocked(getPolicy).getMockImplementation() ?? getPolicy;
const realPatchPolicy = vi.mocked(patchPolicy).getMockImplementation() ?? patchPolicy;

/** Ids of every job this file created. */
const mine = new Set<string>();
/** Keys of every agent row this file created. */
const myAgents: string[] = [];
/** Set while a test may have left the stored operator policy changed. */
let policyToRestore: { before: SettingsRow | null; since: string } | null = null;
let workers = 0;

function emailPayload(label: string) {
  return { template: `test-${suffix}-${label}`, userId: null, to: null, data: { label } };
}

async function add(label: string, opts: EnqueueOptions = {}): Promise<string> {
  const id = await enqueue("email.send", emailPayload(label), { priority: FIRST, ...opts });
  mine.add(id);
  return id;
}

/** Insert a job row as it is, for rows `enqueue` would never produce. */
async function insertRaw(kind: string, payload: NonNullable<Json>): Promise<string> {
  const { data, error } = await db.from("jobs").insert({ kind, payload, priority: FIRST }).select("id").single();
  expect(error).toBeNull();
  if (!data) throw new Error("job not inserted");
  mine.add(data.id);
  return data.id;
}

async function job(id: string): Promise<JobRow> {
  const { data, error } = await db.from("jobs").select("*").eq("id", id).single();
  expect(error).toBeNull();
  if (!data) throw new Error(`job ${id} not found`);
  return data;
}

async function setJob(id: string, fields: Partial<JobRow>): Promise<void> {
  const { error } = await db.from("jobs").update(fields).eq("id", id);
  expect(error).toBeNull();
}

async function eventsFor(jobId: string) {
  const { data, error } = await db.from("system_events").select("*").eq("detail->>jobId", jobId).order("id", { ascending: true });
  expect(error).toBeNull();
  return data ?? [];
}

function ms(timestamp: string | null | undefined): number {
  return timestamp ? new Date(timestamp).getTime() : Number.NaN;
}

function sleep(msToWait: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(msToWait, 0)));
}

/**
 * Jobs of other tests. `claimable`: a worker started now could take them (ready, ready within
 * two minutes, or held by a lease that is about to end). `busy`: being worked on elsewhere, so
 * they count against the number of jobs that may run at once.
 */
async function foreignJobs(): Promise<{ claimable: number; busy: number }> {
  const soonMs = Date.now() + 2 * MINUTE;
  const { data, error } = await db
    .from("jobs")
    .select("id, status, locked_until")
    .or(`and(status.eq.queued,run_at.lte.${new Date(soonMs).toISOString()}),status.eq.running`)
    .limit(1000);
  expect(error).toBeNull();
  const foreign = (data ?? []).filter((row) => !mine.has(row.id));
  const claimable = foreign.filter((row) => row.status === "queued" || !(ms(row.locked_until) > soonMs)).length;
  return { claimable, busy: foreign.length - claimable };
}

/**
 * Skip the calling test unless the shared queue is quiet: a worker must not touch the jobs of
 * other tests, and it needs `slots` free running slots to give a meaningful result.
 */
async function requireQuietQueue(skip: (note?: string) => unknown, slots = 8): Promise<void> {
  const { claimable, busy } = await foreignJobs();
  const limit = (await realGetPolicy()).queue.maxRunningJobs;
  if (claimable > 0) {
    console.warn(`[jobs.test] ${claimable} job(s) of other tests are waiting in the shared queue; skipping a worker test rather than risk running them`);
    skip(`${claimable} job(s) of other tests are claimable`);
  }
  if (busy + slots > limit) {
    console.warn(`[jobs.test] ${busy} job(s) of other tests are running; skipping a worker test that needs ${slots} of the ${limit} running slots`);
    skip(`${busy} job(s) of other tests are running`);
  }
}

/** Jobs of other tests are never run by our handlers: one that slips through goes straight back to the queue. */
function guarded(handler: EmailHandler): EmailHandler {
  return async (payload, ctx) => {
    if (!mine.has(ctx.job.id)) throw new RetryableError("Not a job of this test", { delaySeconds: 0 });
    return handler(payload, ctx);
  };
}

/** Run a real worker that may take at most `maxJobs` jobs: never more than this test has ready. */
function work(handler: EmailHandler, maxJobs: number, extra: Partial<WorkerOptions> = {}): Promise<WorkerSummary> {
  return runWorker({ budgetMs: 120_000, workerId: `${TAG}-w${++workers}`, maxJobs, handlers: { "email.send": guarded(handler) }, ...extra });
}

/**
 * The worker must report "no more work" when all that is left is held back or finished.
 * (If another test queued a job in the meantime, "more work" is the right answer and proves nothing.)
 */
async function expectNoMoreWork(summary: WorkerSummary): Promise<void> {
  if (summary.moreWork && (await foreignJobs()).claimable > 0) return;
  expect(summary.moreWork).toBe(false);
}

type RpcAnswer = { data: unknown; error: { message: string; code?: string } | null };

/**
 * Answer some calls to database functions ourselves (to play a lost connection or an empty
 * queue). `answer` returns what the call resolves to, or undefined to let the real call through.
 * Restore with `mockRestore()` on the returned spy.
 */
function interceptRpc(answer: (fn: string, args: Record<string, unknown>) => RpcAnswer | undefined) {
  // rpc() is generic over every database function; a pass-through cannot be given that type.
  const real = db.rpc.bind(db) as unknown as (fn: string, args?: object, options?: object) => unknown;
  const replaced = (fn: string, args?: object, options?: object): unknown => {
    const ours = answer(fn, { ...args });
    return ours === undefined ? real(fn, args, options) : Promise.resolve(ours);
  };
  return vi.spyOn(db, "rpc").mockImplementation(replaced as unknown as typeof db.rpc);
}

/** Run `body` while the worker and the scheduler see a changed policy. Nothing is stored. */
async function withPolicy<T>(change: (policy: Policy) => Policy, body: () => Promise<T>): Promise<T> {
  const pretend = change(await realGetPolicy({ fresh: true }));
  vi.mocked(getPolicy).mockImplementation(async () => pretend);
  try {
    return await body();
  } finally {
    vi.mocked(getPolicy).mockImplementation(realGetPolicy);
  }
}

async function storedPolicy(): Promise<SettingsRow | null> {
  const { data, error } = await db.from("settings").select("*").eq("key", "policy").maybeSingle();
  expect(error).toBeNull();
  return data;
}

function withoutPaidPause(value: Json | undefined): string {
  const policy = resolvePolicy(value ?? null);
  return JSON.stringify({ ...policy, pauses: { ...policy.pauses, allPaidBackground: false } });
}

/**
 * Put the stored operator policy back the way it was before a test paused paid background work,
 * and remove the audit entries that pause left. If nobody else changed the policy meanwhile, the
 * row is restored exactly (or removed when there was none); otherwise only the pause this test
 * caused is taken back. Returns how many audit entries were removed.
 */
async function restoreStoredPolicy(before: SettingsRow | null, since: string): Promise<number> {
  const current = await storedPolicy();
  if (current) {
    if (withoutPaidPause(current.value) === withoutPaidPause(before?.value)) {
      if (before) await db.from("settings").upsert(before);
      else await db.from("settings").delete().eq("key", "policy");
    } else {
      const live = resolvePolicy(current.value);
      const wasPaused = resolvePolicy(before?.value ?? null).pauses.allPaidBackground;
      await db
        .from("settings")
        .update({ value: { ...live, pauses: { ...live.pauses, allPaidBackground: wasPaused } } })
        .eq("key", "policy");
    }
  }
  clearPolicyCache();
  policyToRestore = null;

  // The automatic pause is recorded in the audit trail with no actor and exactly these sections.
  const { data } = await db.from("audit_log").select("id, detail").eq("action", "policy.update").eq("target", "policy").is("actor_user_id", null).gte("created_at", since);
  const ids = (data ?? []).filter((row) => JSON.stringify(row.detail) === JSON.stringify({ sections: ["preset", "pauses"] })).map((row) => row.id);
  if (ids.length > 0) await db.from("audit_log").delete().in("id", ids);
  return ids.length;
}

async function addAgent(label: string, fields: Partial<AgentRow> = {}): Promise<string> {
  const key = `test-${suffix}-${label}`;
  const { error } = await db.from("agents").insert({
    key,
    name: `Test agent ${label}`,
    description: "Created by tests/integration/jobs.test.ts",
    // Never "lens": other tests run the lens agents that are switched on.
    category: "system",
    sort: 9000,
    // Far in the future unless a test says otherwise, so no scheduler tick ever sees it as due.
    next_run_at: "2099-01-01T00:00:00.000Z",
    ...fields,
  });
  expect(error).toBeNull();
  myAgents.push(key);
  return key;
}

async function agent(key: string): Promise<AgentRow> {
  const { data, error } = await db.from("agents").select("*").eq("key", key).single();
  expect(error).toBeNull();
  if (!data) throw new Error(`agent ${key} not found`);
  return data;
}

async function tickJobs(keys: string[]): Promise<JobRow[]> {
  const { data, error } = await db.from("jobs").select("*").in("dedupe_key", keys.map(agentTickKey)).order("created_at", { ascending: true });
  expect(error).toBeNull();
  return data ?? [];
}

/** A moment in the scheduler tests' own time, `offsetMs` away from their "now". */
function at(offsetMs: number): string {
  return new Date(FUTURE + offsetMs).toISOString();
}

async function cleanUp(): Promise<void> {
  // Whatever a test did to the settings store the worker sees: back to the real one.
  vi.mocked(getPolicy).mockReset();
  vi.mocked(getPolicy).mockImplementation(realGetPolicy);
  vi.mocked(patchPolicy).mockReset();
  vi.mocked(patchPolicy).mockImplementation(realPatchPolicy);
  if (policyToRestore) await restoreStoredPolicy(policyToRestore.before, policyToRestore.since);
  const ids = [...mine];
  if (ids.length > 0) {
    await db.from("system_events").delete().in("detail->>jobId", ids);
    await db.from("jobs").delete().in("id", ids);
    mine.clear();
  }
  if (myAgents.length > 0) {
    await db.from("jobs").delete().in("dedupe_key", myAgents.map(agentTickKey));
    await db.from("agent_runs").delete().in("agent", myAgents);
    await db.from("agents").delete().in("key", myAgents);
    myAgents.length = 0;
  }
}

afterEach(cleanUp);

afterAll(async () => {
  await cleanUp();
  // Events written by this file's workers and scheduler ticks that are not tied to one job.
  await db.from("system_events").delete().like("detail->>worker", `${TAG}%`);
  await db.from("system_events").delete().like("detail->>error", `%${TAG}%`);
});

/* ------------------------------------------------------------------------------------------------
 * Queue
 * ---------------------------------------------------------------------------------------------- */

describe("enqueue", () => {
  it("stores a job with the documented defaults", async () => {
    const before = Date.now();
    const id = await enqueue("email.send", emailPayload("defaults"), { runAt: new Date(before + HOUR) });
    mine.add(id);
    const row = await job(id);
    expect(row).toMatchObject({
      kind: "email.send",
      status: "queued",
      payload: emailPayload("defaults"),
      // Not background, no explicit priority: the interactive priority.
      priority: PRIORITY.interactive,
      attempts: 0,
      max_attempts: 3,
      paid: true,
      background: false,
      dedupe_key: null,
      run_id: null,
      user_id: null,
      lens: null,
      locked_by: null,
      locked_until: null,
      result: null,
      error: null,
      started_at: null,
      finished_at: null,
    });
    expect(ms(row.run_at)).toBe(before + HOUR);
  });

  it("stores every option, and gives background work the background priority by default", async () => {
    const runId = randomUUID();
    const userId = randomUUID();
    const id = await enqueue("email.send", emailPayload("options"), {
      runAt: new Date(Date.now() + HOUR),
      dedupeKey: `${TAG}:options`,
      runId,
      userId,
      lens: `test-${suffix}-lens`,
      paid: false,
      background: true,
      maxAttempts: 5,
    });
    mine.add(id);
    expect(await job(id)).toMatchObject({
      priority: PRIORITY.background,
      dedupe_key: `${TAG}:options`,
      run_id: runId,
      user_id: userId,
      lens: `test-${suffix}-lens`,
      paid: false,
      background: true,
      max_attempts: 5,
    });

    const explicit = await add("explicit-priority", { runAt: new Date(Date.now() + HOUR), background: true, priority: PRIORITY.onboarding });
    expect((await job(explicit)).priority).toBe(PRIORITY.onboarding);
  });

  it("returns the live job for a dedupe key, and allows a new one once that job is over", async () => {
    const key = `${TAG}:dedupe`;
    const later = new Date(Date.now() + HOUR);
    const first = await add("first", { dedupeKey: key, runAt: later });
    expect(await add("second", { dedupeKey: key, runAt: later })).toBe(first);

    // Many at once: still one job.
    const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => add(`burst-${i}`, { dedupeKey: key, runAt: later })));
    expect(new Set(burst)).toEqual(new Set([first]));
    const live = await db.from("jobs").select("id, payload").eq("dedupe_key", key);
    expect(live.data).toHaveLength(1);
    // The first payload is kept; a duplicate enqueue changes nothing.
    expect(live.data?.[0]?.payload).toEqual(emailPayload("first"));

    // Still the same job while it is being worked on.
    await setJob(first, { status: "running", locked_by: `${TAG}-holder`, locked_until: new Date(Date.now() + HOUR).toISOString(), attempts: 1 });
    expect(await add("while-running", { dedupeKey: key, runAt: later })).toBe(first);

    // Finished: the key is free again.
    await setJob(first, { status: "done", locked_by: null, locked_until: null, finished_at: new Date().toISOString() });
    const next = await add("after-done", { dedupeKey: key, runAt: later });
    expect(next).not.toBe(first);
    expect(await job(next)).toMatchObject({ status: "queued", dedupe_key: key, payload: emailPayload("after-done") });
    expect(await add("again", { dedupeKey: key, runAt: later })).toBe(next);

    // A job that failed for good or was cancelled frees its key as well.
    await setJob(next, { status: "failed", finished_at: new Date().toISOString() });
    const third = await add("after-failed", { dedupeKey: key, runAt: later });
    await setJob(third, { status: "cancelled", finished_at: new Date().toISOString() });
    const fourth = await add("after-cancelled", { dedupeKey: key, runAt: later });
    expect(new Set([first, next, third, fourth]).size).toBe(4);

    // Jobs without a key are never merged.
    expect(await add("no-key", { runAt: later })).not.toBe(await add("no-key", { runAt: later }));
  });

  it("enqueues several jobs of different kinds in order", async () => {
    const runId = randomUUID();
    const later = new Date(Date.now() + HOUR);
    const ids = await enqueueMany([
      { kind: "email.send", payload: emailPayload("many-1"), opts: { runAt: later, runId, priority: FIRST } },
      { kind: "research.plan", payload: { runId }, opts: { runAt: later, runId, dedupeKey: `${TAG}:many-plan` } },
      { kind: "email.send", payload: emailPayload("many-3"), opts: { runAt: later, runId, priority: FIRST } },
      // Same key as the second: the same job comes back in its place.
      { kind: "research.plan", payload: { runId }, opts: { runAt: later, runId, dedupeKey: `${TAG}:many-plan` } },
    ]);
    for (const id of ids) mine.add(id);
    expect(ids).toHaveLength(4);
    expect(ids[3]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(3);
    expect((await job(ids[0])).payload).toEqual(emailPayload("many-1"));
    expect(await job(ids[1])).toMatchObject({ kind: "research.plan", payload: { runId } });
    expect((await job(ids[2])).payload).toEqual(emailPayload("many-3"));
    expect(await enqueueMany([])).toEqual([]);
    expect(await countLiveJobs({ runId })).toBe(3);
  });

  it("asks again when the database cannot say which job holds a dedupe key", async () => {
    // intel.enqueue_job answers without an id when the job that held the key finished at that very moment.
    const later = new Date(Date.now() + HOUR);
    const noId: RpcAnswer = { data: null, error: null };
    let calls = 0;
    const once = interceptRpc((fn) => {
      if (fn !== "enqueue_job") return undefined;
      calls++;
      return calls === 1 ? noId : undefined;
    });
    try {
      const id = await add("enqueue-again", { runAt: later, dedupeKey: `${TAG}:again` });
      expect(calls).toBe(2);
      expect(await job(id)).toMatchObject({ status: "queued", dedupe_key: `${TAG}:again` });
    } finally {
      once.mockRestore();
    }

    // It does not ask forever.
    calls = 0;
    const never = interceptRpc((fn) => {
      if (fn !== "enqueue_job") return undefined;
      calls++;
      return noId;
    });
    try {
      const attempt = enqueue("email.send", emailPayload("enqueue-never"), { runAt: later, dedupeKey: `${TAG}:never` });
      await expect(attempt).rejects.toMatchObject({ code: "enqueue_failed", retryable: true });
      expect(calls).toBe(3);
    } finally {
      never.mockRestore();
    }

    // A database error is passed on to the caller.
    const broken = interceptRpc((fn) => (fn === "enqueue_job" ? { data: null, error: { message: `connection lost ${TAG}`, code: "08006" } } : undefined));
    try {
      await expect(enqueue("email.send", emailPayload("enqueue-broken"), { runAt: later })).rejects.toThrow(`enqueue job: connection lost ${TAG}`);
    } finally {
      broken.mockRestore();
    }
    const { data: stray } = await db.from("jobs").select("id").in("dedupe_key", [`${TAG}:never`]);
    expect(stray).toEqual([]);
  });
});

describe("questions about the queue", () => {
  it("cancels only the waiting jobs of a run", async () => {
    const runId = randomUUID();
    const otherRun = randomUUID();
    const later = new Date(Date.now() + HOUR);
    const waiting = await add("cancel-waiting", { runId, runAt: later });
    const retrying = await add("cancel-retrying", { runId, runAt: later });
    const running = await add("cancel-running", { runId, runAt: later });
    const finished = await add("cancel-finished", { runId, runAt: later });
    const elsewhere = await add("cancel-elsewhere", { runId: otherRun, runAt: later });
    await setJob(retrying, { attempts: 1, error: "RetryableError: earlier failure" });
    await setJob(running, { status: "running", attempts: 1, locked_by: `${TAG}-holder`, locked_until: new Date(Date.now() + HOUR).toISOString() });
    await setJob(finished, { status: "done", finished_at: new Date().toISOString() });

    expect(await hasLiveJobForRun(runId)).toBe(true);
    expect(await countLiveJobs({ runId })).toBe(3);
    expect(await countLiveJobs({ runId, state: "queued" })).toBe(2);
    expect(await countLiveJobs({ runId, state: "running" })).toBe(1);

    expect(await cancelJobsForRun(runId)).toBe(2);
    expect(await cancelJobsForRun(runId)).toBe(0);

    for (const id of [waiting, retrying]) {
      const row = await job(id);
      expect(row.status).toBe("cancelled");
      expect(row.finished_at).not.toBeNull();
    }
    // A job that is already running is left to notice by itself that its run has ended.
    expect((await job(running)).status).toBe("running");
    expect((await job(finished)).status).toBe("done");
    expect((await job(elsewhere)).status).toBe("queued");

    expect(await hasLiveJobForRun(runId)).toBe(true);
    await setJob(running, { status: "done", locked_by: null, locked_until: null });
    expect(await hasLiveJobForRun(runId)).toBe(false);
    expect(await hasLiveJobForRun(otherRun)).toBe(true);
    expect(await hasLiveJobForRun(randomUUID())).toBe(false);
    expect(await countLiveJobs({ runId })).toBe(0);
  });

  it("counts live jobs by kind, owner, agent and kind of work", async () => {
    const runId = randomUUID();
    const userId = randomUUID();
    const lens = `test-${suffix}-count`;
    const later = new Date(Date.now() + HOUR);
    await add("count-1", { runId, userId, runAt: later });
    await add("count-2", { runId, runAt: later, background: true, lens });
    const done = await add("count-3", { runId, userId, runAt: later });
    await setJob(done, { status: "done" });
    const [plan] = await enqueueMany([{ kind: "research.plan", payload: { runId }, opts: { runId, runAt: later } }]);
    mine.add(plan);

    expect(await countLiveJobs({ runId })).toBe(3);
    expect(await countLiveJobs({ runId, kind: "email.send" })).toBe(2);
    expect(await countLiveJobs({ runId, kind: ["email.send", "research.plan"] })).toBe(3);
    expect(await countLiveJobs({ runId, kind: "creator.report" })).toBe(0);
    expect(await countLiveJobs({ userId })).toBe(1);
    expect(await countLiveJobs({ lens })).toBe(1);
    expect(await countLiveJobs({ runId, background: true })).toBe(1);
    expect(await countLiveJobs({ runId, background: false })).toBe(2);
    expect(await countLiveJobs({ runId, state: "running" })).toBe(0);
    expect(await countLiveJobs()).toBeGreaterThanOrEqual(3);
  });

  it("gives a failed or dead job a fresh start on request", async () => {
    const later = new Date(Date.now() + HOUR);
    expect(await retryDeadJob(randomUUID())).toEqual({ requeued: false, reason: "not_found" });

    const waiting = await add("retry-waiting", { runAt: later });
    expect(await retryDeadJob(waiting)).toEqual({ requeued: false, reason: "not_failed" });
    const done = await add("retry-done", { runAt: later });
    await setJob(done, { status: "done" });
    expect(await retryDeadJob(done)).toEqual({ requeued: false, reason: "not_failed" });

    for (const status of ["failed", "dead"] as const) {
      const id = await add(`retry-${status}`, { runAt: later });
      const finishedAt = new Date(Date.now() - MINUTE).toISOString();
      await setJob(id, { status, attempts: 3, error: "Error: it broke", finished_at: finishedAt, result: { partial: true } });
      const before = Date.now();
      expect(await retryDeadJob(id)).toEqual({ requeued: true });
      const row = await job(id);
      // Ready now and ahead of everything: take it off the shared queue before anything else happens.
      await db.from("jobs").delete().eq("id", id);
      expect(row).toMatchObject({ status: "queued", attempts: 0, finished_at: null, locked_by: null, locked_until: null, result: null });
      // The last error stays visible until the job runs again.
      expect(row.error).toBe("Error: it broke");
      expect(Math.abs(ms(row.run_at) - before)).toBeLessThan(5_000);
    }

    // A newer live job for the same work wins: the old one stays failed.
    const key = `${TAG}:retry-dedupe`;
    const old = await add("retry-old", { runAt: later, dedupeKey: key });
    await setJob(old, { status: "failed", attempts: 3 });
    const newer = await add("retry-newer", { runAt: later, dedupeKey: key });
    expect(newer).not.toBe(old);
    expect(await retryDeadJob(old)).toEqual({ requeued: false, reason: "already_queued" });
    expect(await job(old)).toMatchObject({ status: "failed", attempts: 3 });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Worker
 * ---------------------------------------------------------------------------------------------- */

describe("worker", () => {
  it("runs a job and stores what the handler returned", async ({ skip }) => {
    await requireQuietQueue(skip);
    const runId = randomUUID();
    const userId = randomUUID();
    const id = await add("success", { runId, userId, lens: `test-${suffix}-lens`, maxAttempts: 4 });
    const seen: { payload?: unknown; ctx?: JobContext; remaining?: number; aborted?: boolean } = {};

    const summary = await work(async (payload, ctx) => {
      seen.payload = payload;
      seen.ctx = ctx;
      seen.remaining = ctx.remainingMs();
      seen.aborted = ctx.signal.aborted;
      return { sent: true, count: 3, nested: { when: new Date("2026-12-11T10:00:00Z") } };
    }, 1);

    expect(summary).toMatchObject({ claimed: 1, done: 1, retried: 0, failed: 0 });
    expect(summary.workerId).toContain(TAG);
    expect(summary.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(summary.elapsedMs).toBeLessThan(20_000);
    await expectNoMoreWork(summary);

    expect(seen.payload).toEqual(emailPayload("success"));
    expect(seen.ctx?.job).toEqual({
      id,
      kind: "email.send",
      attempts: 1,
      maxAttempts: 4,
      runId,
      userId,
      lens: `test-${suffix}-lens`,
      background: false,
      paid: true,
    });
    expect(seen.ctx?.isLastAttempt).toBe(false);
    expect(seen.ctx?.policy.queue.workerBatch).toBeGreaterThanOrEqual(1);
    expect(seen.aborted).toBe(false);
    // Budget 120 s: the job is told to stop 10 s before the invocation ends.
    expect(seen.remaining).toBeGreaterThan(100_000);
    expect(seen.remaining).toBeLessThanOrEqual(110_000);

    const row = await job(id);
    expect(row).toMatchObject({ status: "done", attempts: 1, locked_by: null, locked_until: null, error: null });
    expect(row.result).toEqual({ sent: true, count: 3, nested: { when: "2026-12-11T10:00:00.000Z" } });
    expect(row.started_at).not.toBeNull();
    expect(row.finished_at).not.toBeNull();
    expect(await eventsFor(id)).toEqual([]);
  });

  it("loads the handler for a job's kind from the registry", async ({ skip }) => {
    await requireQuietQueue(skip);
    const reportId = `test-${suffix}-report`;
    const [id] = await enqueueMany([{ kind: "creator.report", payload: { reportId }, opts: { priority: FIRST } }]);
    mine.add(id);

    // No test handlers: this is the path every job takes in production.
    const summary = await runWorker({ budgetMs: 120_000, workerId: `${TAG}-w${++workers}`, maxJobs: 1 });

    expect(summary).toMatchObject({ claimed: 1, done: 1, retried: 0, failed: 0 });
    expect(await job(id)).toMatchObject({ kind: "creator.report", status: "done", result: { loadedFrom: "registry", reportId } });
  });

  it("stores nothing for a handler that returns nothing, and survives a result that cannot be stored", async ({ skip }) => {
    await requireQuietQueue(skip);
    const nothing = await add("returns-nothing");
    const odd = await add("returns-odd");
    const huge = await add("returns-huge");
    const summary = await work(async (payload) => {
      if (payload.data.label === "returns-odd") return { big: BigInt(7) };
      if (payload.data.label === "returns-huge") return "x".repeat(150_000);
      return undefined;
    }, 3);
    // The work was done: what could not be kept as a result never turns a job into a failure.
    expect(summary).toMatchObject({ claimed: 3, done: 3, retried: 0, failed: 0 });
    expect(await job(nothing)).toMatchObject({ status: "done", result: null });
    expect(await job(odd)).toMatchObject({ status: "done", result: { note: "The result could not be stored" } });
    expect(await job(huge)).toMatchObject({ status: "done", result: { note: "The result was too large to store", size: 150_002 } });
  });

  it("takes the job with the lower priority number first (10 before 100)", async ({ skip }) => {
    await requireQuietQueue(skip);
    // Start times far in the past: at equal priority these sort ahead of any real job, so the one
    // job this worker may take is always ours.
    const background = await add("priority-100", { priority: PRIORITY.background, runAt: new Date("2000-01-01T00:00:00Z") });
    const customer = await add("priority-10", { priority: PRIORITY.customerResearch, runAt: new Date("2000-01-02T00:00:00Z") });
    expect(PRIORITY.customerResearch).toBe(10);
    expect(PRIORITY.background).toBe(100);
    const order: string[] = [];

    const summary = await work(async (_payload, ctx) => {
      order.push(ctx.job.id);
    }, 1);

    // The background job was queued first and is due earlier, and still waits.
    expect(order).toEqual([customer]);
    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    expect((await job(customer)).status).toBe("done");
    expect(await job(background)).toMatchObject({ status: "queued", attempts: 0 });
    // Ready work was left behind, so the caller is told to start another invocation.
    expect(summary.moreWork).toBe(true);
  });

  it("takes the job that became due first when priorities are equal", async ({ skip }) => {
    await requireQuietQueue(skip);
    const newer = await add("order-newer", { runAt: new Date("2000-01-02T00:00:00Z") });
    const older = await add("order-older", { runAt: new Date("2000-01-01T00:00:00Z") });
    const order: string[] = [];
    await work(async (_payload, ctx) => {
      order.push(ctx.job.id);
    }, 1);
    expect(order).toEqual([older]);
    expect((await job(newer)).status).toBe("queued");
  });

  it("does not take a job before its start time", async ({ skip }) => {
    await requireQuietQueue(skip);
    const future = await add("not-yet", { runAt: new Date(Date.now() + HOUR) });
    const ready = await add("ready-now");
    const ran: string[] = [];
    const summary = await work(async (_payload, ctx) => {
      ran.push(ctx.job.id);
    }, 1);
    expect(ran).toEqual([ready]);
    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    expect(await job(future)).toMatchObject({ status: "queued", attempts: 0 });
    // A job that is not due yet is no reason to start another invocation.
    await expectNoMoreWork(summary);
  });

  it("puts a job back with a later start time when the handler asks for a retry", async ({ skip }) => {
    await requireQuietQueue(skip);
    const asked = await add("retry-asked");
    const backoff = await add("retry-backoff");
    let calls = 0;
    const before = Date.now();

    const summary = await work(async (payload) => {
      calls++;
      if (payload.data.label === "retry-asked") throw new RetryableError("The provider is busy", { delaySeconds: 120 });
      throw new RetryableError("The provider is busy");
    }, 2);
    const after = Date.now();

    expect(calls).toBe(2);
    expect(summary).toMatchObject({ claimed: 2, done: 0, retried: 2, failed: 0 });

    const askedRow = await job(asked);
    expect(askedRow).toMatchObject({ status: "queued", attempts: 1, locked_by: null, locked_until: null, finished_at: null, result: null });
    expect(askedRow.error).toBe("RetryableError: The provider is busy");
    expect(ms(askedRow.run_at)).toBeGreaterThanOrEqual(before + 120_000 - 2_000);
    expect(ms(askedRow.run_at)).toBeLessThanOrEqual(after + 120_000 + 2_000);

    // No delay asked for: the backoff schedule for a first failure (20 s, spread by the job id).
    const backoffRow = await job(backoff);
    expect(backoffRow).toMatchObject({ status: "queued", attempts: 1 });
    const wait = backoffSeconds(1, backoff) * 1000;
    expect(wait).toBeGreaterThanOrEqual(16_000);
    expect(wait).toBeLessThanOrEqual(24_000);
    expect(ms(backoffRow.run_at)).toBeGreaterThanOrEqual(before + wait - 2_000);
    expect(ms(backoffRow.run_at)).toBeLessThanOrEqual(after + wait + 2_000);
    // A retry is routine: nothing is reported to the operator.
    expect(await eventsFor(asked)).toEqual([]);
    expect(await eventsFor(backoff)).toEqual([]);
  });

  it("retries an error nobody classified", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await add("unexpected");
    const summary = await work(async () => {
      throw new TypeError("Cannot read properties of undefined");
    }, 1);
    expect(summary).toMatchObject({ claimed: 1, done: 0, retried: 1, failed: 0 });
    const row = await job(id);
    expect(row).toMatchObject({ status: "queued", attempts: 1, error: "TypeError: Cannot read properties of undefined" });
    expect(ms(row.run_at)).toBeGreaterThan(Date.now() + 10_000);
  });

  it("fails a job for good, without another attempt, on a fatal error", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await add("fatal", { maxAttempts: 5 });
    let calls = 0;
    const summary = await work(async () => {
      calls++;
      throw new FatalError("The draft no longer exists", { code: "draft_missing" });
    }, 1);

    expect(calls).toBe(1);
    expect(summary).toMatchObject({ claimed: 1, done: 0, retried: 0, failed: 1 });
    // Failed with four attempts unused, and it stays that way: a failed job is never claimed again.
    const row = await job(id);
    expect(row).toMatchObject({ status: "failed", attempts: 1, max_attempts: 5, locked_by: null, locked_until: null, result: null });
    expect(row.error).toBe("FatalError: The draft no longer exists");
    expect(row.finished_at).not.toBeNull();
    await expectNoMoreWork(summary);
    expect(await eventsFor(id)).toEqual([]);
  });

  it("stops retrying when the attempts are used up", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await add("exhausted", { maxAttempts: 2 });
    const attempts: { attempt: number; last: boolean }[] = [];
    const handler: EmailHandler = async (_payload, ctx) => {
      attempts.push({ attempt: ctx.job.attempts, last: ctx.isLastAttempt });
      throw new RetryableError("Still busy", { delaySeconds: 0 });
    };

    // First failure: back to the queue, ready at once.
    const first = await work(handler, 1);
    expect(first).toMatchObject({ claimed: 1, done: 0, retried: 1, failed: 0, moreWork: true });
    expect(await job(id)).toMatchObject({ status: "queued", attempts: 1, finished_at: null });

    // Second failure: the handler still asks for a retry, but there is no third attempt.
    const second = await work(handler, 1);
    expect(second).toMatchObject({ claimed: 1, done: 0, retried: 0, failed: 1 });
    expect(attempts).toEqual([
      { attempt: 1, last: false },
      { attempt: 2, last: true },
    ]);
    const row = await job(id);
    expect(row).toMatchObject({ status: "failed", attempts: 2, max_attempts: 2, locked_by: null, locked_until: null });
    expect(row.error).toBe("RetryableError: Still busy");
    expect(row.finished_at).not.toBeNull();
  });

  it("keeps running other jobs when one handler throws", async ({ skip }) => {
    await requireQuietQueue(skip);
    const bad = await add("mixed-bad");
    const good = [await add("mixed-good-1"), await add("mixed-good-2"), await add("mixed-good-3")];
    const summary = await work(async (payload) => {
      if (payload.data.label === "mixed-bad") throw new Error("boom");
      await sleep(50);
      return { ok: payload.data.label };
    }, 4);
    expect(summary).toMatchObject({ claimed: 4, done: 3, retried: 1, failed: 0 });
    for (const id of good) expect((await job(id)).status).toBe("done");
    expect(await job(bad)).toMatchObject({ status: "queued", attempts: 1, error: "Error: boom" });
  });

  it("fails a malformed job at once, without calling the handler", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await insertRaw("email.send", { template: `test-${suffix}-malformed`, note: "customer words that must not be copied" });
    let calls = 0;

    const summary = await work(async () => {
      calls++;
    }, 1);

    expect(calls).toBe(0);
    expect(summary).toMatchObject({ claimed: 1, done: 0, retried: 0, failed: 1 });
    const row = await job(id);
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row.error).toMatch(/payload is not valid/);
    // The fields at fault are named, their contents are not.
    expect(row.error).toMatch(/userId, to, data/);
    expect(row.error).not.toMatch(/customer words/);
  });

  it("leaves a job of a kind it does not know to a later worker", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await insertRaw(`test.unknown-${suffix}`, {});

    const summary = await work(async () => undefined, 1);

    expect(summary).toMatchObject({ claimed: 1, done: 0, retried: 1, failed: 0 });
    const row = await job(id);
    expect(row).toMatchObject({ status: "queued", attempts: 1 });
    expect(row.error).toMatch(/no handler for this job type/);
    expect(ms(row.run_at)).toBeGreaterThan(Date.now() + 10_000);
  });

  it("takes over a job whose worker died, once its lease has expired", async ({ skip }) => {
    await requireQuietQueue(skip);
    const held = await add("lease-held");
    const expired = await add("lease-expired");
    const startedAt = new Date(Date.now() - 400_000).toISOString();
    // Two jobs a worker took and never finished: one lease is still valid, one ran out a minute ago.
    await setJob(held, { status: "running", attempts: 1, locked_by: `${TAG}-dead-worker`, locked_until: new Date(Date.now() + HOUR).toISOString(), started_at: startedAt });
    await setJob(expired, { status: "running", attempts: 1, locked_by: `${TAG}-dead-worker`, locked_until: new Date(Date.now() - MINUTE).toISOString(), started_at: startedAt });
    const seen: number[] = [];

    const summary = await work(async (_payload, ctx) => {
      seen.push(ctx.job.attempts);
      return "recovered";
    }, 1);

    expect(seen).toEqual([2]);
    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    const row = await job(expired);
    expect(row).toMatchObject({ status: "done", attempts: 2, result: "recovered", locked_by: null });
    // The first start time is kept.
    expect(ms(row.started_at)).toBe(ms(startedAt));
    // A valid lease is respected.
    expect(await job(held)).toMatchObject({ status: "running", attempts: 1, locked_by: `${TAG}-dead-worker` });
  });

  it("parks a job as dead when its lease expires on the final attempt, and can revive it", async ({ skip }) => {
    await requireQuietQueue(skip);
    const lost = await add("lease-final", { maxAttempts: 2 });
    const ready = await add("lease-final-sibling");
    await setJob(lost, { status: "running", attempts: 2, locked_by: `${TAG}-dead-worker`, locked_until: new Date(Date.now() - MINUTE).toISOString() });
    const ran: string[] = [];

    const summary = await work(async (_payload, ctx) => {
      ran.push(ctx.job.id);
    }, 1);

    expect(ran).toEqual([ready]);
    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    const dead = await job(lost);
    expect(dead).toMatchObject({ status: "dead", attempts: 2, error: "Lease expired after final attempt" });
    expect(dead.finished_at).not.toBeNull();

    // The operator retries it: a fresh set of attempts, and it runs.
    expect(await retryDeadJob(lost)).toEqual({ requeued: true });
    const revived = await work(async (_payload, ctx) => ({ attempt: ctx.job.attempts }), 1);
    expect(revived).toMatchObject({ claimed: 1, done: 1 });
    expect(await job(lost)).toMatchObject({ status: "done", attempts: 1, result: { attempt: 1 }, error: null });
  });

  it("moves the lease forward when a handler extends it", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await add("extend");
    const seen: { first?: number; shortened?: number; extended?: number; remainingBefore?: number; remainingAfter?: number } = {};

    const summary = await work(async (_payload, ctx) => {
      seen.first = ms((await job(ctx.job.id)).locked_until);
      seen.remainingBefore = ctx.remainingMs();
      // Pretend most of the lease has been used up.
      await setJob(ctx.job.id, { locked_until: new Date(Date.now() + 20_000).toISOString() });
      seen.shortened = ms((await job(ctx.job.id)).locked_until);
      await ctx.extendLease();
      seen.extended = ms((await job(ctx.job.id)).locked_until);
      seen.remainingAfter = ctx.remainingMs();
      return "extended";
    }, 1);

    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    const now = Date.now();
    // A fresh lease is 330 s.
    expect(seen.first).toBeGreaterThan(now + 310_000);
    expect(seen.first).toBeLessThanOrEqual(now + 330_000);
    expect(seen.shortened).toBeLessThan(now + 25_000);
    expect(seen.extended).toBeGreaterThan(now + 310_000);
    expect(seen.extended).toBeLessThanOrEqual(now + 330_000);
    // The invocation ends before the lease does, so extending never gives the job more time than the invocation has.
    expect(seen.remainingBefore).toBeLessThanOrEqual(110_000);
    expect(seen.remainingAfter).toBeLessThanOrEqual(seen.remainingBefore ?? 0);
    expect(seen.remainingAfter).toBeGreaterThan(100_000);
    expect(await job(id)).toMatchObject({ status: "done", result: "extended", locked_until: null });
  });

  it("gives a job more time when its lease, not the invocation, was the limit", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await add("extend-lease-bound");
    const seen: { before?: number; after?: number } = {};
    // A 3 s lease inside a much longer invocation: the lease decides when the job must stop
    // (here: 1 s before the lease ends).
    const summary = await work(
      async (_payload, ctx) => {
        await sleep(600);
        seen.before = ctx.remainingMs();
        await ctx.extendLease();
        seen.after = ctx.remainingMs();
      },
      1,
      { timing: { leaseSeconds: 3, abortMarginMs: 1_000, giveUpMarginMs: 200 } },
    );
    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    expect(seen.before).toBeGreaterThan(900);
    expect(seen.before).toBeLessThanOrEqual(1_400);
    expect(seen.after).toBeGreaterThan(1_700);
    expect(seen.after).toBeLessThanOrEqual(2_000);
    expect((await job(id)).status).toBe("done");
  });

  it("stops a handler whose job was taken over, and does not record its outcome", async ({ skip }) => {
    await requireQuietQueue(skip);
    const taken = await add("taken-extend");
    const finishedLate = await add("taken-complete");
    const seen: { code?: unknown; aborted?: boolean } = {};

    const summary = await work(async (payload, ctx) => {
      // Another worker now holds this job (as after an expired lease).
      await setJob(ctx.job.id, { locked_by: `${TAG}-other-worker` });
      if (payload.data.label === "taken-extend") {
        try {
          await ctx.extendLease();
        } catch (err) {
          seen.code = (err as { code?: unknown }).code;
          seen.aborted = ctx.signal.aborted;
          throw err;
        }
      }
      return "too late";
    }, 2);

    expect(seen).toEqual({ code: "lease_lost", aborted: true });
    // Neither attempt is counted: the jobs belong to the other worker now.
    expect(summary).toMatchObject({ claimed: 2, done: 0, retried: 0, failed: 0 });
    for (const id of [taken, finishedLate]) {
      expect(await job(id)).toMatchObject({ status: "running", locked_by: `${TAG}-other-worker`, result: null, attempts: 1 });
      const events = await eventsFor(id);
      expect(events.map((e) => [e.level, e.source, e.code])).toEqual([["warn", "jobs", "job_lost"]]);
    }
  });

  it("never runs a job twice when two workers start at the same moment", async ({ skip }) => {
    await requireQuietQueue(skip);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push(await add(`race-${i}`));
    const calls = new Map<string, number>();
    const byWorker = new Map<string, Set<string>>();
    let together = 0;
    let mostTogether = 0;

    const handler =
      (worker: string): EmailHandler =>
      async (_payload, ctx) => {
        calls.set(ctx.job.id, (calls.get(ctx.job.id) ?? 0) + 1);
        byWorker.set(worker, (byWorker.get(worker) ?? new Set()).add(ctx.job.id));
        together++;
        mostTogether = Math.max(mostTogether, together);
        await sleep(300);
        together--;
        return worker;
      };

    // Each worker may take four: together exactly this test's eight jobs.
    const [a, b] = await Promise.all([work(handler("a"), 4), work(handler("b"), 4)]);

    expect(ids.map((id) => calls.get(id))).toEqual(ids.map(() => 1));
    expect(a.claimed + b.claimed).toBe(8);
    expect(a.done + b.done).toBe(8);
    expect(a.workerId).not.toBe(b.workerId);
    expect(byWorker.get("a")?.size ?? 0).toBe(a.claimed);
    expect(byWorker.get("b")?.size ?? 0).toBe(b.claimed);
    expect([...(byWorker.get("a") ?? [])].filter((id) => byWorker.get("b")?.has(id))).toEqual([]);
    // Jobs of one invocation run side by side, not one after another.
    expect(mostTogether).toBeGreaterThan(1);
    for (const id of ids) {
      const row = await job(id);
      expect(row).toMatchObject({ status: "done", attempts: 1 });
      expect(["a", "b"]).toContain(row.result);
    }
  });

  it("runs a batch side by side and refills free slots while time remains", async ({ skip }) => {
    await requireQuietQueue(skip);
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await add(`batch-${i}`));
    const batch = (await realGetPolicy({ fresh: true })).queue.workerBatch;
    let together = 0;
    let mostTogether = 0;

    const summary = await work(async () => {
      together++;
      mostTogether = Math.max(mostTogether, together);
      await sleep(200);
      together--;
    }, 6);

    expect(summary).toMatchObject({ claimed: 6, done: 6 });
    // Never more at once than the operator's batch size, and it did use the batch.
    expect(mostTogether).toBe(Math.min(batch, 6));
    for (const id of ids) expect((await job(id)).status).toBe("done");
  });

  it("claims with the operator's settings, keeps looking while jobs run, and ends when nothing is left", async ({ skip }) => {
    await requireQuietQueue(skip);
    const policy = await realGetPolicy({ fresh: true });
    const batch = policy.queue.workerBatch;
    const pausedAgent = await addAgent("claim-paused", { paused: true });
    const disabledAgent = await addAgent("claim-disabled", { enabled: false });
    const activeAgent = await addAgent("claim-active");
    const ids: string[] = [];
    for (let i = 0; i < batch; i++) ids.push(await add(`natural-${i}`));
    const workerId = `${TAG}-w${++workers}`;

    // This worker runs without a job limit, exactly as in production. Its first claim is real and
    // is filled completely by this test's jobs (a full batch, first in line). Every later claim is
    // answered "nothing is ready" without asking the database, so it cannot reach other tests' jobs.
    const claims: Record<string, unknown>[] = [];
    const spy = interceptRpc((fn, args) => {
      if (fn !== "claim_jobs") return undefined;
      claims.push(args);
      return claims.length === 1 ? undefined : { data: [], error: null };
    });
    let summary: WorkerSummary;
    try {
      summary = await runWorker({
        budgetMs: 120_000,
        workerId,
        handlers: {
          "email.send": guarded(async (payload) => {
            // One quick job, the others slower: a slot is free while work is still going on.
            await sleep(payload.data.label === "natural-0" ? 100 : 450);
          }),
        },
        timing: { idlePollMs: 100 },
      });
    } finally {
      spy.mockRestore();
    }

    expect(summary).toMatchObject({ workerId, claimed: batch, done: batch, retried: 0, failed: 0 });
    for (const id of ids) expect((await job(id)).status).toBe("done");
    // The first claim asks for a full batch, with the lease, the limits and the holds the operator set.
    expect(claims[0]).toEqual({
      p_worker: workerId,
      p_limit: batch,
      p_lease_seconds: 330,
      p_max_running: policy.queue.maxRunningJobs,
      p_hold_paid: policy.pauses.allPaidBackground,
      p_hold_background: policy.pauses.allBackground,
      p_held_lenses: expect.arrayContaining([pausedAgent, disabledAgent]),
    });
    expect(claims[0].p_held_lenses).not.toContain(activeAgent);
    // When the quick job is done, the worker asks for exactly the one slot that became free...
    expect(claims[1]).toMatchObject({ p_worker: workerId, p_limit: 1 });
    // ...keeps looking while the other jobs run...
    expect(claims.length).toBeGreaterThanOrEqual(batch > 1 ? 4 : 2);
    for (const claim of claims) {
      expect(claim.p_limit).toBeGreaterThanOrEqual(1);
      expect(claim.p_limit).toBeLessThanOrEqual(batch);
    }
    // ...and ends as soon as a look finds nothing while no job is running: it neither waits for
    // its time to run out nor leaves early (the slow jobs took 450 ms).
    expect(summary.elapsedMs).toBeGreaterThanOrEqual(400);
    expect(summary.elapsedMs).toBeLessThan(5_000);
    await expectNoMoreWork(summary);
  });

  it("tries again when a claim fails, and gives up quietly when claiming keeps failing", async ({ skip }) => {
    await requireQuietQueue(skip);
    const first = await add("claim-retry");
    const outage = async (): Promise<Policy> => {
      throw new Error(`database unreachable ${TAG}`);
    };

    // One failed attempt: the worker waits a moment, tries again and does its work.
    vi.mocked(getPolicy).mockImplementationOnce(outage);
    const recovered = await work(async () => "ok", 1);
    expect(recovered).toMatchObject({ claimed: 1, done: 1, retried: 0, failed: 0 });
    expect(recovered.elapsedMs).toBeGreaterThanOrEqual(900);
    expect(await job(first)).toMatchObject({ status: "done", result: "ok" });

    // Every attempt fails: the invocation ends after three tries instead of spinning until its time is up.
    const second = await add("claim-outage");
    vi.mocked(getPolicy).mockImplementation(outage);
    const stuck = await work(async () => "never", 1);
    vi.mocked(getPolicy).mockImplementation(realGetPolicy);
    // It cannot tell whether work is left, so it does not ask for another invocation.
    expect(stuck).toMatchObject({ claimed: 0, done: 0, retried: 0, failed: 0, moreWork: false });
    expect(stuck.elapsedMs).toBeGreaterThanOrEqual(1_900);
    expect(stuck.elapsedMs).toBeLessThan(10_000);
    expect(await job(second)).toMatchObject({ status: "queued", attempts: 0 });

    // The operator is told each time.
    const ours = [recovered.workerId, stuck.workerId];
    const { data: events } = await db.from("system_events").select("level, source, code, detail").in("detail->>worker", ours).order("id", { ascending: true });
    expect((events ?? []).map((e) => [e.level, e.source, e.code])).toEqual(Array.from({ length: 4 }, () => ["error", "jobs", "claim_failed"]));
    expect(events?.[0]?.detail).toEqual({ worker: recovered.workerId, error: `Error: database unreachable ${TAG}` });
    await db.from("system_events").delete().in("detail->>worker", ours);
  });

  it("writes an outcome again when the database hiccups, and leaves the job to its lease when it cannot", async ({ skip }) => {
    await requireQuietQueue(skip);
    const hiccup = await add("settle-hiccup");
    const unreachable = await add("settle-unreachable");
    const noExtend = await add("settle-no-extend");
    const tries = new Map<string, number>();
    const seen: { code?: unknown; aborted?: boolean } = {};
    const lost: RpcAnswer = { data: null, error: { message: `connection lost ${TAG}`, code: "08006" } };
    const spy = interceptRpc((fn, args) => {
      const key = `${fn}:${String(args.p_id)}`;
      const n = (tries.get(key) ?? 0) + 1;
      tries.set(key, n);
      if (key === `complete_job:${hiccup}`) return n === 1 ? lost : undefined;
      if (key === `complete_job:${unreachable}` || key === `extend_job:${noExtend}`) return lost;
      return undefined;
    });
    let summary: WorkerSummary;
    try {
      summary = await work(async (payload, ctx) => {
        if (payload.data.label === "settle-no-extend") {
          try {
            await ctx.extendLease();
          } catch (err) {
            seen.code = (err as { code?: unknown }).code;
            seen.aborted = ctx.signal.aborted;
            throw err;
          }
        }
        return payload.data.label;
      }, 3);
    } finally {
      spy.mockRestore();
    }

    // The job that could not be settled is counted neither as done nor as failed.
    expect(summary).toMatchObject({ claimed: 3, done: 1, retried: 1, failed: 0 });

    // One failed write: written again, stored.
    expect(tries.get(`complete_job:${hiccup}`)).toBe(2);
    expect(await job(hiccup)).toMatchObject({ status: "done", result: "settle-hiccup" });

    // Three failed writes: the job keeps its lease and runs again when that has expired; the operator is told.
    expect(tries.get(`complete_job:${unreachable}`)).toBe(3);
    expect(await job(unreachable)).toMatchObject({ status: "running", attempts: 1, locked_by: summary.workerId, result: null });
    const events = await eventsFor(unreachable);
    expect(events.map((e) => [e.level, e.source, e.code])).toEqual([["error", "jobs", "settle_failed"]]);
    expect(events[0]?.detail).toMatchObject({ worker: summary.workerId, kind: "email.send", error: `DbError: complete job: connection lost ${TAG}` });

    // A lease that cannot be extended is a reason to stop and try again later, not a lost job.
    expect(tries.get(`extend_job:${noExtend}`)).toBe(3);
    expect(seen).toEqual({ code: "lease_extend_failed", aborted: false });
    expect(await job(noExtend)).toMatchObject({ status: "queued", attempts: 1, error: "RetryableError: The job's lease could not be extended" });
    expect(await eventsFor(noExtend)).toEqual([]);
  });

  it("claims nothing when too little of its time is left", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await add("too-late");
    let calls = 0;
    // 74 s is below the 75 s a job needs to be worth starting.
    const summary = await work(
      async () => {
        calls++;
      },
      1,
      { budgetMs: 74_000 },
    );
    expect(calls).toBe(0);
    expect(summary).toMatchObject({ claimed: 0, done: 0, retried: 0, failed: 0 });
    expect(summary.elapsedMs).toBeLessThan(10_000);
    expect(summary.moreWork).toBe(true);

    // No time at all, or nonsense for a budget: the same, and it still answers.
    for (const budgetMs of [0, -5, Number.NaN]) {
      // No name given: the invocation makes one up.
      const idle = await runWorker({
        budgetMs,
        maxJobs: 1,
        handlers: {
          "email.send": guarded(async () => {
            calls++;
          }),
        },
      });
      expect(idle).toMatchObject({ claimed: 0, done: 0, retried: 0, failed: 0, moreWork: true });
      expect(idle.workerId).toMatch(/^worker-[a-z0-9]+-[0-9a-f]{8}$/);
    }
    expect(calls).toBe(0);
    expect(await job(id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("hands a job that runs out of time back to the queue without treating it as a failure", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await add("deadline");
    const seen: { remaining?: number; abortedAfterMs?: number } = {};
    const started = Date.now();

    // A 2.5 s invocation that tells its jobs to stop 1.5 s before the end, i.e. after 1 s.
    const summary = await work(
      async (_payload, ctx) => {
        seen.remaining = ctx.remainingMs();
        await new Promise<never>((_resolve, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              seen.abortedAfterMs = Date.now() - started;
              reject(ctx.signal.reason);
            },
            { once: true },
          );
        });
      },
      1,
      { budgetMs: 2_500, timing: { claimCutoffMs: 1_500, abortMarginMs: 1_500, giveUpMarginMs: 500 } },
    );

    expect(seen.remaining).toBeGreaterThan(500);
    expect(seen.remaining).toBeLessThanOrEqual(1_000);
    expect(seen.abortedAfterMs).toBeGreaterThanOrEqual(900);
    expect(seen.abortedAfterMs).toBeLessThan(1_900);
    expect(summary).toMatchObject({ claimed: 1, done: 0, retried: 1, failed: 0 });
    expect(summary.elapsedMs).toBeLessThan(2_500);

    const row = await job(id);
    expect(row).toMatchObject({ status: "queued", attempts: 1, locked_by: null });
    expect(row.error).toMatch(/ran out of time/i);
    // Ready again at once, so the next invocation picks it up — and the caller is told to start one.
    expect(ms(row.run_at)).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(summary.moreWork).toBe(true);
    expect(await eventsFor(id)).toEqual([]);
  });

  it("stops waiting for a handler that ignores its stop signal, and returns within its time", async ({ skip }) => {
    await requireQuietQueue(skip);
    const id = await add("overrun");
    let stuck: ReturnType<typeof setTimeout> | undefined;
    let finishedLate = false;
    const started = Date.now();

    // A 3 s invocation: stop signal after 1 s, and after 2 s the worker stops waiting.
    const summary = await work(
      async () => {
        await new Promise((resolve) => {
          stuck = setTimeout(resolve, 3_300);
        });
        finishedLate = true;
        return "too late";
      },
      1,
      { budgetMs: 3_000, timing: { claimCutoffMs: 1_500, abortMarginMs: 2_000, giveUpMarginMs: 1_000 } },
    );
    const elapsed = Date.now() - started;

    try {
      expect(finishedLate).toBe(false);
      expect(elapsed).toBeGreaterThanOrEqual(1_900);
      expect(elapsed).toBeLessThan(3_000);
      expect(summary).toMatchObject({ claimed: 1, done: 0, retried: 1, failed: 0 });
      const row = await job(id);
      expect(row).toMatchObject({ status: "queued", attempts: 1, locked_by: null });
      expect(row.error).toMatch(/did not stop/i);
      // Tried again later, once the stuck attempt is certainly gone.
      expect(ms(row.run_at)).toBeGreaterThan(Date.now() + 20_000);
      const events = await eventsFor(id);
      expect(events.map((e) => [e.level, e.source, e.code])).toEqual([["warn", "jobs", "job_overran"]]);

      // The stuck handler finishing afterwards changes nothing.
      await sleep(3_500 - (Date.now() - started));
      expect(finishedLate).toBe(true);
      await sleep(100);
      expect(await job(id)).toMatchObject({ status: "queued", attempts: 1, result: null });
    } finally {
      clearTimeout(stuck);
    }
  });

  it("holds the background jobs of a switched-off agent, and nothing else", async ({ skip }) => {
    await requireQuietQueue(skip);
    const paused = await addAgent("paused", { paused: true });
    const disabled = await addAgent("disabled", { enabled: false });
    const active = await addAgent("active");
    const heldPaused = await add("lens-held-paused", { background: true, lens: paused });
    const heldDisabled = await add("lens-held-disabled", { background: true, lens: disabled, paid: false });
    const otherAgent = await add("lens-other-agent", { background: true, lens: active });
    const noAgent = await add("lens-none", { background: true });
    // Work a customer asked for is never held by an agent's switch.
    const customer = await add("lens-customer", { background: false, lens: paused });
    const ran: string[] = [];
    const handler: EmailHandler = async (_payload, ctx) => {
      ran.push(ctx.job.id);
    };

    // Two of the three jobs that may run: one is still waiting, and the worker says so.
    const partial = await work(handler, 2);
    expect(partial).toMatchObject({ claimed: 2, done: 2, moreWork: true });
    const summary = await work(handler, 1);

    expect(new Set(ran)).toEqual(new Set([otherAgent, noAgent, customer]));
    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    for (const id of [heldPaused, heldDisabled]) expect(await job(id)).toMatchObject({ status: "queued", attempts: 0, locked_by: null });
    // Held work is not "more work": starting another invocation would achieve nothing.
    await expectNoMoreWork(summary);

    // Switched back on: nothing was lost.
    await db.from("agents").update({ paused: false }).eq("key", paused);
    await db.from("agents").update({ enabled: true }).eq("key", disabled);
    const resumed = await work(handler, 2);
    expect(resumed).toMatchObject({ claimed: 2, done: 2 });
    for (const id of [heldPaused, heldDisabled]) expect((await job(id)).status).toBe("done");
  });

  it("holds paid background jobs while paid background work is paused, and still runs customer work", async ({ skip }) => {
    await requireQuietQueue(skip);
    const paidBackground = await add("pause-paid-background", { background: true, paid: true });
    const unpaidBackground = await add("pause-unpaid-background", { background: true, paid: false });
    const customer = await add("pause-customer", { background: false, paid: true });
    const ran: string[] = [];
    const handler: EmailHandler = async (_payload, ctx) => {
      ran.push(ctx.job.id);
    };

    const [partial, summary] = await withPolicy(
      (policy) => ({ ...policy, pauses: { ...policy.pauses, allPaidBackground: true } }),
      async () => [await work(handler, 1), await work(handler, 1)],
    );

    // After the first of the two jobs that may run, the other is still "more work"; the held one never is.
    expect(partial).toMatchObject({ claimed: 1, done: 1, moreWork: true });
    expect(new Set(ran)).toEqual(new Set([unpaidBackground, customer]));
    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    expect(await job(paidBackground)).toMatchObject({ status: "queued", attempts: 0 });
    await expectNoMoreWork(summary);

    // Pause lifted: the held job runs.
    const resumed = await work(handler, 1);
    expect(resumed).toMatchObject({ claimed: 1, done: 1 });
    expect((await job(paidBackground)).status).toBe("done");
  });

  it("holds every background job while all background work is paused", async ({ skip }) => {
    await requireQuietQueue(skip);
    const paidBackground = await add("all-paid-background", { background: true, paid: true });
    const unpaidBackground = await add("all-unpaid-background", { background: true, paid: false });
    const customer = await add("all-customer", { background: false, paid: true });
    const otherCustomer = await add("all-customer-2", { background: false, paid: false });
    const ran: string[] = [];
    const handler: EmailHandler = async (_payload, ctx) => {
      ran.push(ctx.job.id);
    };

    const [partial, summary] = await withPolicy(
      (policy) => ({ ...policy, pauses: { ...policy.pauses, allBackground: true } }),
      async () => [await work(handler, 1), await work(handler, 1)],
    );

    expect(partial).toMatchObject({ claimed: 1, done: 1, moreWork: true });
    expect(new Set(ran)).toEqual(new Set([customer, otherCustomer]));
    expect(summary).toMatchObject({ claimed: 1, done: 1 });
    for (const id of [paidBackground, unpaidBackground]) expect(await job(id)).toMatchObject({ status: "queued", attempts: 0 });
    await expectNoMoreWork(summary);

    const resumed = await work(handler, 2);
    expect(resumed).toMatchObject({ claimed: 2, done: 2 });
  });

  it("respects the operator's limit on jobs running at once", async ({ skip }) => {
    await requireQuietQueue(skip);
    const first = await add("limit-1");
    const second = await add("limit-2");
    const holder = await add("limit-holder", { runAt: new Date(Date.now() + HOUR) });
    // One job is already being worked on elsewhere, and the operator allows just one more.
    await setJob(holder, { status: "running", attempts: 1, locked_by: `${TAG}-elsewhere`, locked_until: new Date(Date.now() + HOUR).toISOString() });
    const busyElsewhere = await countLiveJobs({ state: "running" });
    const ran: string[] = [];
    let together = 0;
    let mostTogether = 0;

    const summary = await withPolicy(
      (policy) => ({ ...policy, queue: { ...policy.queue, maxRunningJobs: busyElsewhere + 1 } }),
      () =>
        work(async (_payload, ctx) => {
          ran.push(ctx.job.id);
          together++;
          mostTogether = Math.max(mostTogether, together);
          await sleep(300);
          together--;
        }, 2),
    );

    // Both are done in the end, one after the other, although the worker had room for both.
    expect(new Set(ran)).toEqual(new Set([first, second]));
    expect(mostTogether).toBe(1);
    expect(summary).toMatchObject({ claimed: 2, done: 2 });
  });

  it("fails a job on a billing error, tells the operator and pauses paid background work", async ({ skip }) => {
    await requireQuietQueue(skip);
    const since = new Date(Date.now() - 1_000).toISOString();
    const before = await storedPolicy();
    const startPolicy = await realGetPolicy({ fresh: true });
    if (startPolicy.pauses.allPaidBackground) skip("paid background work is already paused in the shared database");
    vi.mocked(patchPolicy).mockClear();

    // From here on the stored operator policy may be changed: cleanUp() puts it back even if an assertion fails.
    policyToRestore = { before, since };
    const billingA = await add("billing-a", { maxAttempts: 4 });
    const billingB = await add("billing-b", { maxAttempts: 4 });
    let calls = 0;

    const summary = await work(async () => {
      calls++;
      await sleep(50);
      throw new ProviderError("billing", "Your team has run out of credits", { status: 402 });
    }, 2);

    // Never retried, although attempts remain.
    expect(calls).toBe(2);
    expect(summary).toMatchObject({ claimed: 2, done: 0, retried: 0, failed: 2 });
    for (const id of [billingA, billingB]) {
      const row = await job(id);
      expect(row).toMatchObject({ status: "failed", attempts: 1, max_attempts: 4, locked_by: null });
      expect(row.error).toBe("ProviderError: Your team has run out of credits");
      expect(row.finished_at).not.toBeNull();

      const events = await eventsFor(id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ level: "error", source: "provider", code: "provider_billing" });
      expect(events[0]?.message).toMatch(/out of credit/i);
      expect(events[0]?.message).toMatch(/on hold/i);
      expect(events[0]?.detail).toMatchObject({ jobId: id, kind: "email.send", attempt: 1, outcome: "failed" });
    }

    // Paused in the stored policy — once, although two jobs failed — and nothing else changed.
    expect(vi.mocked(patchPolicy)).toHaveBeenCalledTimes(1);
    const paused = await realGetPolicy({ fresh: true });
    expect(paused.pauses).toEqual({ ...startPolicy.pauses, allPaidBackground: true });
    expect({ ...paused, pauses: startPolicy.pauses }).toEqual(startPolicy);
    expect(resolvePolicy((await storedPolicy())?.value ?? null).pauses.allPaidBackground).toBe(true);

    // The pause now holds paid background work; customer work goes on.
    const heldBackground = await add("billing-held-background", { background: true, paid: true });
    const customer = await add("billing-customer", { background: false, paid: true });
    const ran: string[] = [];
    const next = await work(async (_payload, ctx) => {
      ran.push(ctx.job.id);
    }, 1);
    expect(ran).toEqual([customer]);
    expect(next).toMatchObject({ claimed: 1, done: 1 });
    expect(await job(heldBackground)).toMatchObject({ status: "queued", attempts: 0 });

    // Another billing failure while already paused: the policy is not written again.
    const billingC = await add("billing-c");
    const again = await work(async () => {
      throw new ProviderError("billing", "Your team has run out of credits", { status: 402 });
    }, 1);
    expect(again).toMatchObject({ claimed: 1, failed: 1 });
    expect(vi.mocked(patchPolicy)).toHaveBeenCalledTimes(1);
    expect((await eventsFor(billingC)).map((e) => e.code)).toEqual(["provider_billing"]);

    // Put the stored policy back; the automatic pause had been written to the audit trail once.
    expect(await restoreStoredPolicy(before, since)).toBe(1);
    expect((await realGetPolicy({ fresh: true })).pauses.allPaidBackground).toBe(false);
    expect((await storedPolicy())?.value ?? null).toEqual(before?.value ?? null);

    // With the pause gone, the held job runs.
    const resumed = await work(async (_payload, ctx) => {
      ran.push(ctx.job.id);
    }, 1);
    expect(resumed).toMatchObject({ claimed: 1, done: 1 });
    expect((await job(heldBackground)).status).toBe("done");
  });

  it("asks the operator to pause by hand when the automatic pause fails", async ({ skip }) => {
    await requireQuietQueue(skip);
    if ((await realGetPolicy({ fresh: true })).pauses.allPaidBackground) skip("paid background work is already paused in the shared database");
    const before = await storedPolicy();
    const id = await add("billing-no-pause");
    vi.mocked(patchPolicy).mockClear();
    vi.mocked(patchPolicy).mockRejectedValueOnce(new Error(`settings unavailable ${TAG}`));

    const summary = await work(async () => {
      throw new ProviderError("billing", "Your team has run out of credits", { status: 402 });
    }, 1);

    // The job is failed all the same.
    expect(summary).toMatchObject({ claimed: 1, done: 0, retried: 0, failed: 1 });
    expect(vi.mocked(patchPolicy)).toHaveBeenCalledTimes(1);
    expect((await job(id)).status).toBe("failed");
    const events = await eventsFor(id);
    expect(events.map((e) => [e.level, e.source, e.code])).toEqual([["error", "provider", "provider_billing"]]);
    expect(events[0]?.message).toMatch(/could not be put on hold automatically/i);
    expect(events[0]?.message).not.toMatch(/is on hold/i);
    const { data: failures } = await db.from("system_events").select("level, source, code, detail").eq("detail->>worker", summary.workerId);
    expect(failures).toEqual([{ level: "error", source: "jobs", code: "pause_failed", detail: { worker: summary.workerId, error: `Error: settings unavailable ${TAG}` } }]);
    await db.from("system_events").delete().eq("detail->>worker", summary.workerId);
    // Nothing was stored.
    expect(await storedPolicy()).toEqual(before);
  });

  it("fails a job and tells the operator when the provider rejects the key or none is configured", async ({ skip }) => {
    await requireQuietQueue(skip);
    const rejected = await add("provider-auth");
    const missing = await add("provider-not-configured");
    const overloaded = await add("provider-overloaded");
    vi.mocked(patchPolicy).mockClear();

    const summary = await work(async (payload) => {
      if (payload.data.label === "provider-auth") throw new ProviderError("auth", "Incorrect API key provided", { status: 401 });
      if (payload.data.label === "provider-not-configured") throw new ProviderError("not_configured", "XAI_API_KEY is not set");
      throw new ProviderError("overloaded", "The model is overloaded", { status: 529, retryAfterSeconds: 45 });
    }, 3);

    expect(summary).toMatchObject({ claimed: 3, done: 0, retried: 1, failed: 2 });
    expect(await job(rejected)).toMatchObject({ status: "failed", attempts: 1, error: "ProviderError: Incorrect API key provided" });
    expect(await job(missing)).toMatchObject({ status: "failed", attempts: 1 });
    expect((await eventsFor(rejected)).map((e) => [e.level, e.source, e.code])).toEqual([["error", "provider", "provider_auth"]]);
    expect((await eventsFor(missing)).map((e) => [e.level, e.source, e.code])).toEqual([["error", "provider", "provider_not_configured"]]);

    // Provider trouble that can pass is retried after the wait the provider asked for, quietly.
    const retried = await job(overloaded);
    expect(retried).toMatchObject({ status: "queued", attempts: 1 });
    expect(ms(retried.run_at)).toBeGreaterThan(Date.now() + 35_000);
    expect(ms(retried.run_at)).toBeLessThan(Date.now() + 50_000);
    expect(await eventsFor(overloaded)).toEqual([]);

    // Only a billing error pauses anything.
    expect(vi.mocked(patchPolicy)).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------------------------------------
 * Scheduler
 * ---------------------------------------------------------------------------------------------- */

describe("scheduler tick", () => {
  it("queues one tick for every due system agent and moves its schedule forward", async () => {
    const now = new Date(FUTURE);
    // Never ran: due. (The only agent of this file a real tick would see as due too.)
    const due = await addAgent("due", { paid: true, interval_minutes: 45, next_run_at: null });
    const overdue = await addAgent("overdue", { paid: false, interval_minutes: 10, next_run_at: at(-MINUTE) });
    const notYet = await addAgent("not-yet", { next_run_at: at(MINUTE) });
    const paused = await addAgent("paused", { paused: true, next_run_at: at(-MINUTE) });
    const disabled = await addAgent("disabled", { enabled: false, next_run_at: at(-MINUTE) });
    const keys = [due, overdue, notYet, paused, disabled];

    const tick = await runSchedulerTick(now, {}, { onlyAgents: keys });
    expect(tick).toEqual({ agentTicks: 2, sweeps: 0, recovered: 0, skipped: [] });

    const jobs = await tickJobs(keys);
    expect(jobs.map((j) => j.dedupe_key).sort()).toEqual([agentTickKey(due), agentTickKey(overdue)].sort());
    const dueJob = jobs.find((j) => j.dedupe_key === agentTickKey(due));
    const overdueJob = jobs.find((j) => j.dedupe_key === agentTickKey(overdue));
    expect(dueJob).toMatchObject({
      kind: "agent.tick",
      status: "queued",
      payload: { agent: due },
      priority: PRIORITY.background,
      background: true,
      paid: true,
      lens: due,
      max_attempts: 2,
      attempts: 0,
    });
    // Ready for a worker right away.
    expect(ms(dueJob?.run_at)).toBeLessThanOrEqual(Date.now() + 1_000);
    // An unpaid agent's tick is unpaid, so it keeps running while paid work is paused.
    expect(overdueJob).toMatchObject({ paid: false, background: true, lens: overdue, payload: { agent: overdue } });

    const dueRow = await agent(due);
    expect(ms(dueRow.last_run_at)).toBe(now.getTime());
    expect(ms(dueRow.next_run_at)).toBe(now.getTime() + 45 * MINUTE);
    // The schedule keeps its own grid (previous due time plus the interval), so it does not drift.
    expect(ms((await agent(overdue)).next_run_at)).toBe(now.getTime() + 9 * MINUTE);
    // Agents that are not due, paused or switched off are left exactly as they were.
    expect(ms((await agent(notYet)).next_run_at)).toBe(now.getTime() + MINUTE);
    for (const key of [notYet, paused, disabled]) expect((await agent(key)).last_run_at).toBeNull();
    for (const key of [paused, disabled]) expect(ms((await agent(key)).next_run_at)).toBe(now.getTime() - MINUTE);

    // The same minute again: nothing is due any more.
    expect(await runSchedulerTick(now, {}, { onlyAgents: keys })).toEqual({ agentTicks: 0, sweeps: 0, recovered: 0, skipped: [] });

    // Eleven minutes on, the first ticks still waiting in the queue: the schedule moves on, the job is not doubled.
    const later = new Date(now.getTime() + 11 * MINUTE);
    expect(await runSchedulerTick(later, {}, { onlyAgents: keys })).toEqual({ agentTicks: 2, sweeps: 0, recovered: 0, skipped: [] });
    expect(await tickJobs(keys)).toHaveLength(3);
    expect((await tickJobs([overdue])).map((j) => j.id)).toEqual([overdueJob?.id]);
    expect(ms((await agent(overdue)).next_run_at)).toBe(now.getTime() + 19 * MINUTE);
    expect(ms((await agent(notYet)).next_run_at)).toBe(now.getTime() + 361 * MINUTE);
    expect(ms((await agent(due)).next_run_at)).toBe(now.getTime() + 45 * MINUTE);
  });

  it("schedules an agent once when several ticks arrive at the same moment", async () => {
    const key = await addAgent("race", { interval_minutes: 30, next_run_at: at(-MINUTE) });
    const now = new Date(FUTURE);

    const ticks = await Promise.all(Array.from({ length: 6 }, () => runSchedulerTick(now, {}, { onlyAgents: [key] })));

    expect(ticks.reduce((sum, t) => sum + t.agentTicks, 0)).toBe(1);
    expect(ticks.flatMap((t) => t.skipped)).toEqual([]);
    expect(await tickJobs([key])).toHaveLength(1);
    expect(ms((await agent(key)).next_run_at)).toBe(now.getTime() + 29 * MINUTE);
  });

  it("queues a new tick once the previous one has finished", async () => {
    const key = await addAgent("again", { interval_minutes: 5, next_run_at: at(-MINUTE) });
    const now = new Date(FUTURE);
    expect((await runSchedulerTick(now, {}, { onlyAgents: [key] })).agentTicks).toBe(1);
    const queued = await tickJobs([key]);
    expect(queued).toHaveLength(1);
    await setJob(queued[0].id, { status: "done", finished_at: new Date().toISOString() });

    // Due again exactly at the end of its interval.
    expect((await runSchedulerTick(new Date(now.getTime() + 5 * MINUTE), {}, { onlyAgents: [key] })).agentTicks).toBe(1);
    expect((await tickJobs([key])).map((j) => j.status)).toEqual(["done", "queued"]);
  });

  it("leaves paid agents due while paid background work is paused, and still runs the unpaid ones", async () => {
    const paid = await addAgent("paid", { paid: true, next_run_at: at(-MINUTE) });
    const unpaid = await addAgent("unpaid", { paid: false, interval_minutes: 60, next_run_at: at(-MINUTE) });
    const now = new Date(FUTURE);

    const tick = await withPolicy(
      (policy) => ({ ...policy, pauses: { ...policy.pauses, allPaidBackground: true } }),
      () => runSchedulerTick(now, {}, { onlyAgents: [paid, unpaid] }),
    );

    expect(tick).toEqual({ agentTicks: 1, sweeps: 0, recovered: 0, skipped: [`${paid}: paid background work is paused`] });
    expect((await tickJobs([paid, unpaid])).map((j) => j.dedupe_key)).toEqual([agentTickKey(unpaid)]);
    // Still due: it runs on the first tick after the pause is lifted.
    const waiting = await agent(paid);
    expect(waiting.last_run_at).toBeNull();
    expect(ms(waiting.next_run_at)).toBe(now.getTime() - MINUTE);
    expect((await runSchedulerTick(now, {}, { onlyAgents: [paid, unpaid] })).agentTicks).toBe(1);
    expect(await tickJobs([paid])).toHaveLength(1);
  });

  it("queues nothing in the background while all background work is paused, but still recovers research", async () => {
    const paid = await addAgent("all-paid", { paid: true, next_run_at: at(-MINUTE) });
    const unpaid = await addAgent("all-unpaid", { paid: false, next_run_at: at(-MINUTE) });
    const now = new Date(FUTURE);
    const planSweeps = vi.fn<NonNullable<SchedulerHooks["planSweeps"]>>(async () => 4);
    const recoverRuns = vi.fn<NonNullable<SchedulerHooks["recoverRuns"]>>(async () => 2);

    const tick = await withPolicy(
      (policy) => ({ ...policy, pauses: { ...policy.pauses, allBackground: true } }),
      () => runSchedulerTick(now, { planSweeps, recoverRuns }, { onlyAgents: [paid, unpaid] }),
    );

    expect(tick).toMatchObject({ agentTicks: 0, sweeps: 0, recovered: 2 });
    expect(tick.skipped).toHaveLength(1);
    expect(tick.skipped[0]).toMatch(/all background work is paused/);
    expect(planSweeps).not.toHaveBeenCalled();
    expect(recoverRuns).toHaveBeenCalledTimes(1);
    expect(await tickJobs([paid, unpaid])).toEqual([]);
    for (const key of [paid, unpaid]) expect(ms((await agent(key)).next_run_at)).toBe(now.getTime() - MINUTE);
  });

  it("hands sweep planning and recovery to the other layers and reports their counts", async () => {
    const now = new Date(FUTURE);
    const planSweeps = vi.fn<NonNullable<SchedulerHooks["planSweeps"]>>(async () => 3);
    const recoverRuns = vi.fn<NonNullable<SchedulerHooks["recoverRuns"]>>(async () => 1);

    const tick = await runSchedulerTick(now, { planSweeps, recoverRuns }, { onlyAgents: [] });

    expect(tick).toEqual({ agentTicks: 0, sweeps: 3, recovered: 1, skipped: [] });
    expect(planSweeps).toHaveBeenCalledTimes(1);
    expect(planSweeps.mock.calls[0]?.[0]).toBe(now);
    expect(planSweeps.mock.calls[0]?.[1].queue.workerBatch).toBeGreaterThanOrEqual(1);
    expect(recoverRuns).toHaveBeenCalledTimes(1);
    expect(recoverRuns).toHaveBeenCalledWith(now);
    // No hooks at all is fine too.
    expect(await runSchedulerTick(now, undefined, { onlyAgents: [] })).toEqual({ agentTicks: 0, sweeps: 0, recovered: 0, skipped: [] });
  });

  it("never throws: a failing step is reported and the rest of the tick still runs", async () => {
    const key = await addAgent("survivor", { interval_minutes: 15, next_run_at: at(-MINUTE) });
    const now = new Date(FUTURE);
    const planSweeps = vi.fn<NonNullable<SchedulerHooks["planSweeps"]>>(async () => {
      throw new Error(`sweep planning broke ${TAG}`);
    });
    const recoverRuns = vi.fn<NonNullable<SchedulerHooks["recoverRuns"]>>(async () => {
      throw new RetryableError(`recovery broke ${TAG}`);
    });

    const tick = await runSchedulerTick(now, { planSweeps, recoverRuns }, { onlyAgents: [key] });

    expect(tick).toEqual({
      agentTicks: 1,
      sweeps: 0,
      recovered: 0,
      skipped: [`plan topic sweeps: Error: sweep planning broke ${TAG}`, `recover stalled research: RetryableError: recovery broke ${TAG}`],
    });
    expect(recoverRuns).toHaveBeenCalledTimes(1);
    expect(await tickJobs([key])).toHaveLength(1);

    const { data: events } = await db.from("system_events").select("*").like("detail->>error", `%${TAG}%`);
    expect((events ?? []).map((e) => [e.level, e.source, e.code])).toEqual([
      ["error", "scheduler", "scheduler_step_failed"],
      ["error", "scheduler", "scheduler_step_failed"],
    ]);
    expect((events ?? []).map((e) => e.message).sort()).toEqual(["The scheduler could not plan topic sweeps", "The scheduler could not recover stalled research"]);
  });
});

describe("agent run history", () => {
  it("opens and closes a run and records the outcome on the agent", async () => {
    const key = await addAgent("history");
    const topicId = randomUUID();
    const runId = randomUUID();
    const before = Date.now();

    const id = await startAgentRun(key, { topicId, runId });
    const open = await db.from("agent_runs").select("*").eq("id", id).single();
    expect(open.data).toMatchObject({ agent: key, status: "running", topic_id: topicId, run_id: runId, finished_at: null, cost_usd: 0, summary: {}, error: null });
    const started = await agent(key);
    expect(ms(started.last_run_at)).toBeGreaterThanOrEqual(before - 1_000);
    expect(started.last_status).toBeNull();
    // The schedule is the scheduler's business: starting a run does not move it.
    expect(ms(started.next_run_at)).toBe(ms("2099-01-01T00:00:00.000Z"));

    await finishAgentRun(id, "ok", { searches: 3, posts_new: 12, findings_new: 2, note: "fine", skip: undefined }, 0.0123);
    const closed = await db.from("agent_runs").select("*").eq("id", id).single();
    expect(closed.data).toMatchObject({ status: "ok", cost_usd: 0.0123, error: null });
    expect(closed.data?.summary).toEqual({ searches: 3, posts_new: 12, findings_new: 2, note: "fine" });
    expect(closed.data?.finished_at).not.toBeNull();
    expect(await agent(key)).toMatchObject({ last_status: "ok", last_error: null });

    // A failed run leaves its reason on the agent; the next good run clears it.
    const failing = await startAgentRun(key);
    await finishAgentRun(failing, "error", { searches: 1 }, 0.002, `The provider   refused\nthe request ${"x".repeat(900)}`);
    const failed = await agent(key);
    expect(failed.last_status).toBe("error");
    expect(failed.last_error).toMatch(/^The provider refused the request x+$/);
    expect(failed.last_error?.length).toBe(500);
    const failedRun = await db.from("agent_runs").select("status, error, cost_usd, topic_id, run_id").eq("id", failing).single();
    expect(failedRun.data).toMatchObject({ status: "error", cost_usd: 0.002, topic_id: null, run_id: null });
    expect(failedRun.data?.error).toBe(failed.last_error);

    await markAgentRun(key, "empty", { note: "nothing new" }, 0);
    expect(await agent(key)).toMatchObject({ last_status: "empty", last_error: null });
    const all = await db.from("agent_runs").select("status, summary, started_at, finished_at").eq("agent", key).order("started_at", { ascending: true });
    expect(all.data?.map((r) => r.status)).toEqual(["ok", "error", "empty"]);
    expect(all.data?.[2]?.summary).toEqual({ note: "nothing new" });
    expect(all.data?.[2]?.finished_at).toBe(all.data?.[2]?.started_at);
  });

  it("records a skipped run without counting it as the agent having run", async () => {
    const key = await addAgent("skipped");
    await markAgentRun(key, "skipped", { note: "paused" }, 0, null, { topicId: randomUUID() });
    expect(await agent(key)).toMatchObject({ last_status: "skipped", last_error: null, last_run_at: null });

    await markAgentRun(key, "error", {}, Number.NaN, "It broke");
    const row = await agent(key);
    expect(row).toMatchObject({ last_status: "error", last_error: "It broke" });
    expect(row.last_run_at).not.toBeNull();
    const runs = await db.from("agent_runs").select("status, cost_usd, error").eq("agent", key).order("started_at", { ascending: true });
    // A cost that is not a number is never stored.
    expect(runs.data).toEqual([
      { status: "skipped", cost_usd: 0, error: null },
      { status: "error", cost_usd: 0, error: "It broke" },
    ]);
  });

  it("does not throw when the run or the agent does not exist", async () => {
    await expect(finishAgentRun(randomUUID(), "ok", {}, 0)).resolves.toBeUndefined();
    const ghost = `test-${suffix}-ghost`;
    myAgents.push(ghost);
    await expect(markAgentRun(ghost, "ok", { note: "no such agent" }, 0)).resolves.toBeUndefined();
    const runs = await db.from("agent_runs").select("status").eq("agent", ghost);
    expect(runs.data).toEqual([{ status: "ok" }]);
  });
});
