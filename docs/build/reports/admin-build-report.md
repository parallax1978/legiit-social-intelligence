# Admin build report: operator console, cron, worker and health

## Files written
- `src/lib/admin/`: types, guard, policy-fields, cost-math, config-status, audit-text, health-rules, clock (pure); heartbeat, holds, health, costs, queue, agents, customers, data, controls, overview, entry, scheduler-hooks (server-only).
- `src/app/admin/`: layout.tsx, actions.ts, and the pages page.tsx (Overview), costs, controls, agents, queue, customers, data, health.
- `src/components/admin/`: AdminFrame (AdminGate, GateFallback, PageFallback), AdminNav, ActionForm, PolicySectionForm, bits.
- Routes: `src/app/api/cron/tick/route.ts`, `src/app/api/worker/run/route.ts`, `src/app/api/health/route.ts`.
- `vercel.json`: one daily cron, `0 5 * * *`.
- `src/lib/settings/store.ts`: strict read (`readForUpdate`, throws `policy_read_failed`) in `patchPolicy` and also `applyPreset`, where a failed read would otherwise reset the pauses.
- Tests: `tests/unit/admin-{policy-fields,cost-math,rules,routes}.test.ts` and `tests/integration/admin.test.ts`.

## Main exports
Every data function asserts an operator (admin, confirmed email, session) and otherwise throws `AdminNotFoundError`.
- **Views:** `getOverview`, `getCostReport`, `getControls`, `listAgents`, `getQueue` (all `(actor, now)`); `listCustomers(actor, now, page)`; `getData(actor, now, {topicStatus?, removals?})`; `getHealth(actor, now, opts?)`.
- **Changes** (each writes an audit row):
  - `applyPresetAsOperator(actor, preset)`, `setPause(actor, pause, value)`, `savePolicySection(actor, section, get)`
  - `setAgentPaused`, `setAgentEnabled` and `setAgentInterval(actor, key, value, now)`; `runAgentNow(actor, key, now)`
  - `retryJob(actor, jobId)`, `stopRun(actor, runId, now)`
  - `grantAllowance(actor, {userId, kind, amount}, now)`
  - `setTopicActive(actor, topicId, active, now)`, `releaseQuarantinedPost(actor, postId, now)`
  - `recheckProviderKey(actor, now)`
- **Server actions:** 13 `(previous, formData) => Promise<ActionResult>`; each calls `requireAdmin()` again, then `refresh()` on success.
- **Entry points:**
  - `isAuthorized(header, secret?)`: SHA-256 digests compared with `timingSafeEqual`.
  - `runTick(now)` and `runWorkerInvocation(startedAt)`.
  - `WORKER_BUDGET_MS = 280_000`.
  - `schedulerHooks()` now wires `planSweeps` and `recoverRuns` (it reports requeued + closed as "recovered").
- **Pure helpers:** `parseSectionForm`, `validatePatch`, `policyChanges`, `costWindow`, `projectNext30Days`, `summariseFailed`, `describeConfig`, health rules.

**Routes:**
- **Cron tick:** GET and POST; `maxDuration` 300. It answers 401 without the secret, runs `runSchedulerTick`, then calls `after(requestWorkerRun)`.
- **Worker:** returns 202 straight away and runs one worker in `after()`. It chains one more run when `moreWork` is set.
- **Health:** returns `{ok}` only, with status 200 or 503.

## Checks run (real results)
- `npx tsc --noEmit`: 0 errors in my files; 7 in others': `tests/unit/auth-security.test.ts` (6) and stale `.next/dev/types/validator.ts` (1, deleted `src/app/auth/confirm/route.ts`).
- `npx eslint` on all my source and test files: clean (exit 0).
- `npx vitest run tests/unit/admin-*.test.ts`: 48/48 passed, twice.
- `npx vitest run --config vitest.integration.config.mts tests/integration/admin.test.ts`: 26/26 passed, twice. No test rows were left afterwards, and the real agents' intervals were back to their earlier values.

**What the tests prove:**
- **Access:** all 21 data and console functions refuse four kinds of non-operator, all 13 actions answer "not found", and nothing changes.
- **Presets:** each preset changes the stored policy, what `getPolicy` returns and the real agents' intervals. Everything is restored afterwards.
- **Pauses:** each pause (paid, all, one agent, switched off) holds exactly its own category under the worker's `holdFilters`. While paused, the scheduler (`onlyAgents`, year 2090) queues nothing for that category. The customer-research pause refuses creator verification.
- **Costs:** the cost report matches 7 inserted ledger rows exactly, by day, model, operation, origin, agent, customer and session. It also checks MTD, unpriced calls, failed calls, reuse, duplicates and the projection. Measured and estimated amounts are kept apart, and no private text appears.
- **Other actions:** retry, stop with refund, grant, topic switch, post release, key-check throttles, heartbeats.
- **Routes:** cron and worker routes refuse a missing or wrong secret. The real `requestWorkerRun` → worker route chain is covered end to end (with a stubbed fetch).

Fix found while testing: the 30-day projection counted quiet days after earlier activity as "no history". It now uses all 7 days.

## Unverified, stubbed or left out
- Pages, layout and components were never rendered (next dev/build forbidden); only type-checked and linted.
- pg_cron was not executed.
- The lens-agent "Run now" path is untested, because it would queue sweeps for shared topics.
- The real Grok key check and the Resend API were not exercised. Email health counts `email_log` only.
- Removal decisions are left out: `src/lib/removals` does not exist. The list is read-only, behind `REMOVAL_DECISIONS_AVAILABLE = false`.

## Assumptions
- `requireAdmin` means isAdmin plus a confirmed email.
- `holdFilters` mirrors `claim_jobs`.
- The bucket names from `cost_breakdown` are as observed.
- Sweeps pick `active` topics.
- `requestWorkerRun` reaches `env.siteUrl()`. Preview deployments behind Vercel protection will refuse it.

## Changes needed in files I don't own
1. `src/lib/limits/usage.ts` `checkAllowance`: `used` is negative after a grant; clamp it with `Math.max(0, used)`.
2. `src/lib/settings/store.ts` `applyPreset`: the results of the agent-interval updates are never checked, so failures are silent.
3. The customer research start (not present yet) must refuse when `pauses.userResearch` is on and call `requestWorkerRun()`. Today only `creators/report.ts` and `creators/verify.ts` check this pause.
4. When `src/lib/removals` lands: add decision actions to `src/app/admin/data/page.tsx` and set the flag in `src/lib/admin/data.ts`. I can do this.
5. `vercel.json`: on Pro, change the schedule to `* * * * *`. Alternatively, keep the daily entry and use pg_cron.

## Every-minute scheduler (Supabase pg_cron + pg_net)
**Credential:** `CRON_SECRET`, a random string you generate, for example with `openssl rand -hex 32`. It authorises the tick and worker routes.
- Enter it in Vercel → Project → Settings → Environment Variables (Production).
- Then run this once in the Supabase SQL editor (Database → Extensions: enable `pg_cron` and `pg_net`):
```sql
select vault.create_secret('<CRON_SECRET>', 'intel_cron_secret');
select cron.schedule('intel-tick', '* * * * *', $$
  select net.http_post(
    url := 'https://<production-domain>/api/cron/tick',
    headers := jsonb_build_object('Authorization', 'Bearer ' ||
      (select decrypted_secret from vault.decrypted_secrets where name = 'intel_cron_secret')),
    timeout_milliseconds := 20000);
$$);
```
- **Check:** `select * from cron.job_run_details order by start_time desc limit 5;`; the Health page shows the last tick.

## Review

Reviewer and fixer pass over the admin layer, 2026-12-11.

### Defects found and fixed
1. **`src/lib/admin/data.ts:226` `releaseQuarantinedPost` could undo removals (privacy/compliance).** The removals module takes posts out with `status = quarantined, status_reason = removal_request`, and quarantines a removed creator's posts. The console listed these as "quarantined posts" and "Release" set them back to `active`. A post already quarantined for integrity, whose creator was later removed, could be released too. **Fix:** a pure rule, `releaseHold` (line 41), refuses `removal_request` posts and posts whose creator is not active or unavailable. The update is conditional on that state. The list leaves removal posts out, and the page shows why a post cannot be released. **Verified:** two new integration tests, plus a mutation run that removed the check: both tests failed, then the file was restored byte-identical.
2. **Removal decisions were missing, although the brief requires them once `src/lib/removals` exists, and it now does.** **Fix:**
   - `decideRemovalRequest` (data.ts:257) calls `resolveRemovalRequest`, which writes the `removal.resolve` audit. Its operator-facing refusals come back as messages.
   - `REMOVAL_DECISIONS_AVAILABLE = true`.
   - `decideRemovalAction` (actions.ts:135).
   - Remove and Reject buttons on /admin/data.
   - The change history describes `removal.resolve`.
   
   **Verified:** reject; remove (the post is taken out and the request is done); repeating a decision is a no-op; the opposite decision, a bad id and a bad decision are refused; the access tests now cover the new function and action.
3. **Silent 1,000-row cap (PostgREST max_rows) made counts too low.** Affected: runs this month and referrals (customers), live jobs and runs in the last 24 h per agent (agents), live jobs per run (queue), and every `cost_breakdown` RPC (runs and accounts). **Fix:** read in pages with the exported `readPages` (costs.ts:62). The breakdowns are ordered by bucket. **Verified:** new `tests/unit/admin-paging.test.ts` (3 tests). The cost integration test still matches the ledger exactly.
4. **The failed-request count was the number of rows read, capped at 10,000.** **Fix:** use the ledger's own count. The new `partial` flag is shown on the page when the cost split covers only part of the rows (costs.ts:272).
5. **A preset could report "in force" while agent schedules kept their old values,** because the store does not check its interval updates. **Fix:** `applyPresetAsOperator(actor, preset, now)` (controls.ts:169) re-reads the schedules and sets any that did not change, strictly. **Verified:** the test simulates a lost update. A mutation run without the fix failed, and the agents' intervals were restored afterwards.
6. **After a refused save, the policy form flipped switches the operator had turned off back to "on".** **Fix:** `PolicySectionForm.tsx:73`. Not rendered; checked by type-check and lint only.
7. **Customers page:** a negative counter after a grant read "Research -2". It now reads "2 extra unused".

### Found, not fixed
- `setPause` and `savePolicySection` decide "already on" and compute the change list from `getPolicy({fresh:true})`. On a database read error that function returns the cache or the defaults. The write itself reads strictly, so nothing wrong is stored, but the "already on/off" message could be wrong during an outage. A fix needs a strict reader exported from the store, and the integration tests' in-memory policy relies on mocking `getPolicy`.
- The lens-agent "Run now" path is still untested: it queues sweeps for shared topics.
- Pages are still not rendered (next dev/build not allowed).

### Changes needed in files I do not own
1. `src/lib/settings/store.ts` `applyPreset`: check each interval update (worked around in the console, as in fix 5). Optionally export the strict reader so the console can use it.
2. `src/lib/limits/usage.ts` `checkAllowance`: clamp `used` at 0 after a grant.
3. Customer research start (not present yet): refuse while `pauses.userResearch` is on, and call `after(() => requestWorkerRun())`.
4. Pre-existing type errors elsewhere: `src/app/(app)/today/research.ts` and `src/lib/jobs/handlers/research-followup.ts` (missing `@/lib/research/sessions` and `followup`).

### Checks run (real results)
- `npx tsc --noEmit`: 2 errors, both in files I do not own (above); 0 in mine.
- `npx eslint` on all owned sources and tests: exit 0.
- `npx vitest run tests/unit/admin-*.test.ts`: 51/51 passed, twice.
- `npx vitest run --config vitest.integration.config.mts tests/integration/admin.test.ts`: 28/28 passed, twice.
- psql afterwards: no test rows left (removal requests, creators, posts, agents, jobs, `post_quarantined` events, ops keys), and no agent interval left at the test value.
