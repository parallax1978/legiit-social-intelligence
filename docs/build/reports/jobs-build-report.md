# Job queue, worker and scheduler: build report

Final report of the build of `src/lib/jobs`, 2026-12-11. The layer has not had its independent review yet.

src/lib/jobs/{queue,registry,worker,scheduler,index,policy}.ts
src/lib/jobs/handlers/*.ts (16 placeholders: FatalError "This job type is not available yet", code handler_missing)
tests/unit/jobs-backoff.test.ts
tests/integration/jobs.test.ts

## Exports (index.ts re-exports them with ./types)
queue.ts: enqueue<K extends JobKind>(kind: K, payload: JobPayloads[K], opts?: EnqueueOptions): Promise<string>; enqueueMany(items: readonly EnqueueItem[]): Promise<string[]>; cancelJobsForRun(runId: string): Promise<number>; hasLiveJobForRun(runId: string): Promise<boolean>; countLiveJobs(filter?: LiveJobFilter): Promise<number>; retryDeadJob(jobId: string): Promise<{ requeued: true } | { requeued: false; reason: "not_found" | "not_failed" | "already_queued" }>; kickWorker(): void; requestWorkerRun(): Promise<boolean>.
registry.ts: getHandler<K extends JobKind>(kind: K): Promise<JobHandler<K>>; isJobKind(value: unknown): value is JobKind; parsePayload<K extends JobKind>(kind: K, raw: unknown): JobPayloads[K].
worker.ts: runWorker(opts: { budgetMs: number; workerId?: string; handlers?: HandlerOverrides; maxJobs?: number; timing?: Partial<WorkerTiming> }): Promise<WorkerSummary>.
scheduler.ts: runSchedulerTick(now: Date, hooks?: SchedulerHooks, opts?: { onlyAgents?: readonly string[] }): Promise<SchedulerTick>; agentTickKey(agentKey: string): string; startAgentRun(agentKey: string, refs?: AgentRunRefs): Promise<string>; finishAgentRun(agentRunId: string, status: AgentRunStatus, summary?, costUsd?, error?): Promise<void>; markAgentRun(agentKey: string, status: AgentRunStatus, summary, costUsd: number, error?, refs?): Promise<void>.
policy.ts (pure): WORKER_TIMING, BACKOFF, backoffSeconds(attempt, jobId), retryDelaySeconds(err, attempt, jobId), planFailure(err, job, aborted): FailurePlan, planOverrun(), mayClaim, jobStopTimes, outcomeOfFailure, holdFilters.

## Checks run (on the final files)
- npx tsc --noEmit: exit 0, no errors in any file.
- npx eslint src/lib/jobs tests/unit/jobs-backoff.test.ts tests/integration/jobs.test.ts: exit 0, no output.
- npx vitest run tests/unit/jobs-backoff.test.ts: 44 passed, 0 failed.
- npx vitest run --config vitest.integration.config.mts tests/integration/jobs.test.ts: 51 passed, 0 failed, 0 skipped.
- Mutation check, run before the last four integration tests were added: 17 single-line breakages of my sources (conditional schedule update, holds, running limit, 75 s cutoff, abort and give-up timers, lease extension, pause-once, moreWork filters, others) each failed the suite; sources restored byte-identical.
- psql before and after: intel.jobs 0, settings 0, system_events 0, audit_log 0, agent_runs 0, agents 12 unchanged.

## Deviations from the brief
- enqueue without a priority: background gets 100, everything else 20 (not the SQL default 100).
- Optional test-isolation knobs: runWorker maxJobs and timing; runSchedulerTick third parameter onlyAgents. Defaults equal the brief.
- Payloads are zod-checked in registry.ts before a handler runs (invalid: failed, code invalid_payload). A new job kind needs entries in LOADERS and PAYLOADS.
- A job of an unknown kind is retried, not failed.
- Every non-retryable ProviderError (billing, auth, not_configured, invalid_request, model_unavailable) writes one error event, source "provider", code provider_<kind>. The billing pause runs once per invocation, is skipped when already paused, keeps the preset label.
- Deadline abort: requeued with delay 0, still consuming an attempt. A handler ignoring the stop signal is handed back 3 s before its deadline and retried after 30 s (warn event job_overran).
- moreWork is false when remaining work is held by a pause, the system is at maxRunningJobs, or the queue cannot be read.
- The scheduler does not kick the worker. skipped holds pause notes and failures; only failures become events. startAgentRun throws; finishAgentRun and markAgentRun never do.

## Unverified / stubbed
- All 16 handlers are placeholders. The worker-to-registry path was tested with a mocked handler module.
- kickWorker/requestWorkerRun: stubbed fetch only; /api/worker/run does not exist yet.
- No real 300 s invocation: the 330 s lease and 10 s margin are covered by pure unit tests and shortened integration timings. Two workers were raced in one process, not across processes.
- The uncapped production configuration ran only with later claims intercepted.
- Worker tests skip themselves when other tests' jobs are claimable or running slots are short.
- The billing test sets the stored policy pause for under a second, restores it and deletes its own audit row.

## Changes needed in files I do not own
1. src/lib/settings/store.ts, patchPolicy: getPolicy({ fresh: true }) hides read errors and returns defaults, so a patch after a failed read stores defaults over the operator's policy. Read strictly there.
2. Lead's routes: /api/worker/run checks authorization: Bearer <CRON_SECRET>, calls runWorker({ budgetMs }) below maxDuration (about 285 s) and kicks again when summary.moreWork. The cron route calls runSchedulerTick, then kicks. Inside after(), use after(() => requestWorkerRun()): kickWorker() returns before the request has left.
3. Optional, tests/support/drain.ts: call parsePayload before handlers, as the worker does.
