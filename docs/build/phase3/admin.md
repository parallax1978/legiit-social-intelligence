YOUR TASK: build the OPERATOR CONSOLE (/admin) and the operational entry points: the scheduler and worker routes that make background work and research actually run in production, and the health endpoint. The admin console is the one place where operational language is allowed. Every control must really change behaviour, and tests must prove it.

READ FIRST, IN FULL: docs/ARCHITECTURE.md (§6, §8, §10, §12), docs/BACKGROUND_AGENTS.md (agents, pauses, intervals), docs/DESIGN_SYSTEM.md (§5 "Admin"), docs/notes/NEXT_CONVENTIONS.md (this Next.js version differs from what you know: read it before writing any page, route or action), docs/notes/VERCEL_NOTES.md (function durations, cron, after()), docs/build/reports/jobs-build-report.md (its last section tells you exactly how the worker and cron routes must behave). Source: src/lib/settings/policy.ts + store.ts (getPolicy, patchPolicy, applyPreset, PRESETS, PRESET_INFO, PRESET_AGENT_INTERVALS), src/lib/jobs (enqueue, runWorker, runSchedulerTick, requestWorkerRun, kickWorker, retryDeadJob, countLiveJobs), src/lib/xai (checkProviderKey, ledger rows in intel.provider_calls, pricing), src/lib/events.ts, src/lib/env.ts (status()), src/lib/auth (requireAdmin, getActor), the migrations defining provider_calls, jobs, agents, agent_runs, system_events, audit_log, settings, removal_requests, research_runs, profiles, user_roles.

YOUR FILES
- src/lib/admin/** (data layer: overview.ts, costs.ts, health.ts, queue.ts, agents.ts, customers.ts, controls.ts, data.ts, types.ts)
- src/app/admin/** (layout with the admin frame, pages and server actions)
- src/components/admin/** (client components for the console)
- src/app/api/cron/tick/route.ts, src/app/api/worker/run/route.ts, src/app/api/health/route.ts
- vercel.json (cron configuration: see "SCHEDULER" below)
- src/lib/settings/store.ts: ONLY the patchPolicy strict-read fix described in jobs-build-report.md ("getPolicy({ fresh: true }) hides read errors…"): a patch must never be applied on top of defaults after a failed read.
- tests/unit/admin-*.test.ts, tests/integration/admin.test.ts

PAGES (all call requireAdmin() first; non-admins get the not-found page; server components; mutations through server actions that re-check requireAdmin and write an audit row with audit())
- Overview: health (every configured service: database, Grok key via checkProviderKey (cached 10 minutes, never on every render), email, scheduler last tick, worker last run), spend today / 7 days / 30 days (measured vs estimated separately), queue depth, failed jobs in the last 24 h, pauses in force, newest warnings/errors.
- Costs: provider-reported vs estimated per day/week/month; by model, operation, origin (customer research / background agent / system), agent, customer (by account, never showing private research text), research session; cost per completed report, per new post, per new creator; search reuse rate (search_ledger reuse vs new); failed-operation cost; a 30-day projection from the last 7 days. Explain each figure in one plain line.
- Controls: the three presets (Balanced, Deep Intelligence, Aggressive Database Growth) with their summaries and what applying one changes; every policy field grouped by section with a plain explanation and its allowed range, edited through forms validated with PolicySchema; the pause switches (all paid background work, all background work, customer research, each agent) prominently at the top; agent intervals. Show who changed what and when (audit_log).
- Agents: each agent with enabled state, interval, last run, next due, last result, cost; run now (enqueue its tick), pause/resume.
- Queue: live jobs by kind and state, oldest waiting, failed/dead jobs with their error code and a "retry" action (retryDeadJob), cancel jobs of a run.
- Customers: accounts (email shown to operators only), created, last seen, research runs and cost this month, allowances used, referral count; grant extra allowance for today; never show the content of private research.
- Data: removal requests (the removal service is built by another engineer in src/lib/removals — read its file if it exists when you start; if it does not exist yet, build the list from intel.removal_requests directly and leave the decision actions for later, reporting it), topics (status, last sweep, findings count; activate/deactivate), quarantined posts if the schema has the notion.
- Health and configuration: env.status() output in plain terms (what is missing and what it disables).

SCHEDULER AND WORKER
- /api/cron/tick: GET and POST; authorised only by `Authorization: Bearer <CRON_SECRET>` (constant-time comparison); calls runSchedulerTick(now), then requests one worker run inside after() as the jobs report describes; returns a small JSON summary; logs failures with logEvent. maxDuration within the plan limit noted in VERCEL_NOTES.
- /api/worker/run: POST (and GET for cron compatibility); same authorisation; runWorker({ budgetMs }) with a budget below the route's maxDuration; when summary.moreWork is true, request another worker run inside after(). Never runs two workers in one invocation.
- vercel.json: one legacy cron entry for /api/cron/tick with a once-a-day schedule (the only schedule guaranteed on every plan: VERCEL_NOTES §2), written so the deployer can change one line when the plan allows more. Document in your report how an external every-minute scheduler is configured instead (Supabase pg_cron + pg_net calling the tick route with the bearer secret), because that is how background work will actually be driven. Set maxDuration 300 on both routes. Customer research must not depend on the cron: when a customer starts research the app kicks the worker (requestWorkerRun); make sure that path works end to end with your worker route.
- /api/health: public, minimal: { ok: boolean } plus nothing that reveals configuration; detailed health only in the admin console.

TESTS (prove each control changes behaviour)
- Applying each preset changes the stored policy and the values engines read (getPolicy).
- Each pause switch: a paused category is not claimed by the worker / not scheduled (use the jobs layer's own functions and test hooks — NEVER call runWorker() or runSchedulerTick() against the shared queue; read tests/integration/jobs.test.ts to see how the jobs engineer isolated such tests and follow the same technique, or test through the pure helpers in src/lib/jobs/policy.ts such as holdFilters/mayClaim).
- Every admin data function and action refuses a non-admin actor; the cron and worker routes refuse a missing or wrong secret.
- Cost aggregation: measured vs estimated never mixed; numbers match inserted ledger rows exactly.

Follow docs/build/phase2/common.md for everything this brief does not override (hard rules, privacy, tests, definition of done, report). Admin pages may use operational words (jobs, queue, model names, provider); customer pages may not.
