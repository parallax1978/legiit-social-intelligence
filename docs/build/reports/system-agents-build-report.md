# System agents build report (b2)

## Files written
New:
- src/lib/agents/refresh.ts
- src/lib/agents/briefing.ts
- src/lib/agents/notify.ts
- src/lib/agents/onboarding.ts
- src/lib/agents/system/{index,refresher,explorer,briefings,digests,housekeeping}.ts
- tests/unit/system-agents.test.ts
- tests/integration/system-agents.test.ts
- this report

Placeholder handler bodies replaced (each keeps `export const handle: JobHandler<kind>` and creates `now` once): src/lib/jobs/handlers/{agent-tick,post-refresh,brief-generate,topics-resolve,email-send}.ts

## Exported functions
- **refresh.ts**
  - `candidateIdentity(c)`
  - `keepRequestedCandidates(candidates, expected)`
  - `reassessUnderMainTopic(postIds, policy, now): Promise<number>`
  - `refreshPosts(postIds, {policy, now, jobId?, signal?}): Promise<RefreshResult>`
- **briefing.ts**
  - `briefJobKey(userId, date)`
  - `selectBriefFindings(findings, previous, max=30)`
  - `enforceBrief(draft, supplied)` returns `{content, findingIds, report}` or null
  - `requestBrief(userId, now): Promise<BriefRequest>`
  - `writeBriefFor(userId, date, ctx): Promise<BriefResult>`
- **notify.ts**
  - `researchEmailKey(runId)`, `digestEmailKey(userId, date)`, `alertEmailKey(userId, findingId)`
  - `composeDigest(input)`
  - `alertsSentToday(userId, now)`
  - `sendNotification(payload: JobPayloads["email.send"], {policy, now}): Promise<NotifyResult>`
- **onboarding.ts**
  - `onboardingTextGate(input)`
  - `acceptableTopics(topics, max=5)`
  - `mergeFocus(existing, summary)`
  - `resolveOnboarding(userId, text, ctx): Promise<OnboardingResult>`
- **system/index.ts**
  - `isSystemAgentKey(v)`
  - `pauseReason(agent, pauses)`
  - `runAgentTick(agentKey, {policy, now, job, signal}): Promise<AgentTickOutcome>`
  - `SYSTEM_AGENTS`
- **system/refresher.ts**
  - `refreshTier`, `prioritiseRefresh`, `refreshChunks`, `refreshJobKey`
  - `selectRefreshPosts(ctx, scope)`
  - `enqueueRefreshJobs(postIds, now)`
  - `tick(ctx, scope)`
- **system/explorer.ts**
  - `casSetting<T>(key, now, change)`
  - `readBudget`, `grantable`
  - `reserveBudget(key, max, wanted, now)`, `releaseBudget`
  - `nameAllowed`
  - `rankDiscovered(candidates, links, parents)`
  - `inheritedDemand(current, strongestParent, minDemand)`
  - `tick(ctx, scope)`
- **system/briefings.ts**
  - `customersDueForBrief(now, scope)`
  - `tick(ctx, scope)`
- **system/digests.ts**
  - `digestDue`, `alertSlotsLeft`, `alertCandidates`, `alertsSince`
  - `queueDigests(ctx, scope)`, `queueAlerts(ctx, scope)`
  - `tick(ctx, scope)`
- **system/housekeeping.ts**
  - `readDaily`, `dailyDue`
  - `refreshTouchedTopics(now, minRelevance, topicIds?)`
  - `refreshTouchedCreators(now, creatorIds?)`
  - `maintainPublicPages(now, scope)`
  - `purgeFinishedJobs(now)`
  - `purgeRateLimits(now)`
  - `scrubFinishedOnboardingJobs()`
  - `tick(ctx, scope)`

Ticks take an optional scope (tests only).

## Checks run (real results)
- **`npx tsc --noEmit`:** no errors in any of my files. 13 errors remain in files I don't own:
  - `.next/dev/types/validator.ts:92`: a stale import of the deleted src/app/auth/confirm/route.ts
  - `tests/integration/accounts.test.ts`: lines 7, 10, 14, 333, 748, 759, 760, 1230
  - `tests/unit/accounts.test.ts`: lines 300, 301
- **`npx eslint`** on all my source and test files: clean.
- **Unit tests** (`tests/unit/system-agents.test.ts`): 28/28 passed, three separate runs.
- **Integration tests** (`tests/integration/system-agents.test.ts`): 19/19 passed in the final two consecutive runs, and in 6 of 6 runs before that.
  - An earlier version was flaky: hex tags in titles ("4259…", "5b…") read as unsupported figures, so the guard rightly dropped the brief. Titles now use a letters-only tag.
- **Clean-up:** after the runs, psql shows no leftover topics, creators, jobs, users, settings, rate limits, briefs, findings, posts or agent runs, and the housekeeping_day row is restored.
  - An earlier version left 9 of my sweep.start jobs; I deleted them and fixed the clean-up.
- **Integration coverage:**
  - agent runs are recorded; a paid agent is skipped while paused and an unpaid one still runs; an unknown agent fails once and is not retried;
  - refresh priority order; a second observation is corroborated and reassessed; a post that is not returned is left unchanged; a recently read post costs no call;
  - explorer budget, demand inherited from parents, and refusal of identifying names;
  - briefs: per-customer isolation, no rewrite of an existing brief, nothing for customers without topics;
  - research-finished email sent once under two concurrent jobs and suppressed for a viewed run, an opted-out customer, an unsubscribed customer or another customer's run (Mailpit);
  - digest hour and opt-in, "nothing new", and the alert cap;
  - onboarding follows topics, does no repeat work on a rerun, and the customer's marker text appears in no shared table;
  - housekeeping changes nothing on a second run, and public-page changes are idempotent.

## Unverified, stubbed or left out
- No stubs or TODOs.
- Fake provider only; real quality and costs unverified.
- Housekeeping's once-a-day global pass (demand decay, global recounts, the global public-page sweep) is held off in tests because the database is shared. Only its scoped helpers are tested.
- **The housekeeping tick in tests does run its global stale-row clean-ups.** These are: expiring findings, deleting jobs finished more than 14 days ago, deleting rate-limit windows older than 2 days, and blanking finished onboarding text. A suite that plants such rows could see them removed.
- intel.purge_rate_limits (0010) is now applied locally, and the RPC path passed. The fallback for a missing function was not exercised after 0010 landed.
- Weekly digests (Monday only) and the briefings / digests / explorer ticks without a scope are covered by unit logic only.

## Assumptions about other layers
- `getAccount` returns null on an auth outage too, so that email is skipped, not retried.
- Email kinds used: `research_complete`, `digest`, `content_alert`. `send.ts` dedupes on `meta.dedupe_key`. Confirmation and recovery emails stay with the security layer.
- The dashboard should call `requestBrief(userId, now)` from `@/lib/agents/briefing` when a customer opens it. One attempt is allowed per customer per day.
- The scheduler enqueues `agent.tick {agent}` for the five system agents.

## Changes needed in files I don't own
1. **src/lib/corpus/ingest.ts:** an observation flagged `author_mismatch` still corroborates the post and creates a claimed creator. It should do neither. refresh.ts filters mismatches first as a workaround.
2. **corpus:** add an "activate topic by id" helper. The explorer currently does a conditional update (`status candidate→active`).
3. **src/lib/auth/profile.ts:**
   - `updateProfile` rejects `actorForUser` actors.
   - `focus` cannot be patched.
   - Onboarding therefore updates the customer's own profile row directly.
4. **src/lib/supabase/database.types.ts:** regenerate it to include `purge_rate_limits(p_max_rows)`. Housekeeping then no longer needs its loose RPC cast.
5. **topics.resolve payload:** it keeps the customer's text until housekeeping blanks it after the job finishes. Better to blank it when the job finishes.
6. **.next/dev/types/validator.ts:** stale; regenerates on the next dev or build.

## Review

I found and fixed six defects. Each fix has a test, and each new test fails when its fix is reverted (mutation-checked).

**Fixed**
1. **An auth outage counted as a missing account.**
   - Files: notify.ts `sendNotification`, briefing.ts `writeBriefFor`, onboarding.ts `resolveOnboarding` and system/digests.ts (account check).
   - These used `getAccount`, which returns null when the auth server cannot be read.
   - What went wrong during an outage:
     - the research-finished email and the day's brief were dropped;
     - the digest was not queued that day;
     - onboarding finished "done", leaving the customer on `pending` with no topics.
   - Fix: these now use `lookupAccount`.
     - "error" raises RetryableError `account_unavailable`.
     - Onboarding is marked `skipped` on its last attempt.
     - Digests stay queued and the send checks the account again.
   - Test: "when the auth server cannot be read".
2. **A customer following a topic that was later merged got no content alerts.** In digests.ts `queueAlerts` and notify.ts `sendContentAlert`, alerts read raw `user_topics` instead of following merges. Both now use `listUserTopics`; the send also accepts a direct follow. Test: "alerts a customer who follows a topic that was later merged…".
3. **Customers who could not be briefed blocked everyone after them.** In briefings.ts `tick`, only the first 100 due customers were tried. Customers refused for too few findings or an earlier attempt used up those places, so everyone after them never got a brief. It now continues until 100 are queued and stops cleanly on abort. Test: "does not let customers who cannot be briefed use up a tick's limit".
4. **A missed digest hour cost everyone that day's digest.** In digests.ts `tick`, a tick that ran just after the digest hour ended skipped the whole day. The scheduler drifts and the queue can be late. A `digest_day` settings marker now allows one catch-up pass later the same UTC day (`digestPass`, and a `catchUp` option on `digestDue`/`queueDigests`). Tests: a unit test, plus "catches up later the same day…, once".
5. **Removal requests written in some forms did not hide the creator page.** In housekeeping.ts `handlesUnderRemoval`, `normalizeHandle` missed `x.com/name` without a scheme and `m.twitter.com/...`, so the creator could still become public. It now uses the creators layer's `parseHandle`. Test: "never keeps a creator page public while someone asked for its removal…".
6. **The onboarding text stayed in the job row until housekeeping ran.** The topics-resolve.ts handler now blanks the customer's text as soon as the job finishes, best effort. The test asserts the finished job holds no copy of the text. Separately, housekeeping uses `PUBLIC_TOPIC_MIN_QUALIFIED_POSTS` instead of a hard-coded 20.

**Found, not fixed (low impact)**
- **Refresher:** a post the provider does not return is asked for again every cycle until it ages out (at most 4 days). That is about 4% of refresh spend, given that live re-reads return 23 of 24 posts. Fixing it needs not-returned ids in the job result plus a back-off.
- **Onboarding retry:** a retry after a crash between `resolveTopics` and "completed" pays for the light-model call again.
- **Onboarding failures other than the provider:** a database failure on the last attempt still leaves the customer on `pending`.
- **Housekeeping recounts:** "touched" is chosen by `updated_at`, which decay and the recount itself both move. So the daily pass recounts up to 2,000 topics and 5,000 creators every day (bounded).
- **At scale:** alert subscribers above 300, and digest subscribers above 2,000 per tick, are never reached. This needs cursor rotation.

**Changes needed in files I do not own**
- **src/lib/jobs/scheduler.ts:** advance `next_run_at` from the previous `next_run_at`, not from `now`, so hourly agents do not drift over hour boundaries.
- The builder's items still stand: ingest `author_mismatch`, a topic-activate helper, `database.types` regeneration.

**Checks (real results)**
- **`npx tsc --noEmit`:** exit 0 with 0 errors. The other files' errors have since been fixed.
- **`npx eslint`** on all 17 of my files: clean.
- **Unit tests:** 29/29 passed in each of two runs.
- **Integration tests:** 24/24 passed in each of two runs.
- **Clean-up:** psql found no leftover test rows.
