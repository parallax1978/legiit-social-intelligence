CREATOR INTELLIGENCE — BUILD REPORT (brief d.md)

FILES WRITTEN
- src/lib/creators/types.ts (pure: zod report schemas, view types), grade.ts (pure), handles.ts (pure)
- src/lib/creators/report.ts, history.ts, public.ts, rankings.ts, verify.ts (server-only)
- src/lib/jobs/handlers/creator-report.ts (placeholder body replaced)
- tests/unit/creator-grade.test.ts, tests/integration/creators.test.ts
- docs/build/reports/creators-build-report.md

EXPORTED FUNCTIONS
- handles: parseHandle(input: unknown): string|null; profileLink(handle); handleLikePattern(handle)
- grade: computeCreatorStats(StatsInput): CreatorStats; measureFollowerChange(history, windowDays); gradeFromStats(stats, {minSample}): {dimensions, score, grade, reason}; scoreDimensions; letterFor; enforceAssessment(draft: GradeDraft, {evidence, support}): {assessment|null, removed}; removePrivateClaims/removePromises/claimsPrivateData; statsForWriting; supportForReport; reportLimitations; publicGradeSummary; WORDING_UNAVAILABLE
- report: requestCreatorReport(actor: Actor|null, {handle, via}, opts {ip?, now?}): Promise<{reportId, reused}>; runCreatorReport(reportId, ctx: JobContext): Promise<{status: "complete"|"failed"|"skipped"; reason?}>; getCreatorReport(viewer: Actor|null, reportId, opts {now?}): Promise<CreatorReportView|null>; listCreatorReports(actor, {limit?, cursor?}): Promise<CreatorReportList>; notFoundMessage(handle); visitorReportBucket(ip)
- history: getCreatorHistory(actor, handle): Promise<CreatorHistoryView>
- public: getPublicCreator(handle, opts {now?}): Promise<PublicCreatorView|null>; listPublicCreators({limit?, cursor?}): Promise<PublicCreatorList>
- rankings: listRankings({topicId?, limit?, cursor?}): Promise<RankingList>; listMyRankings(actor); leaveRankings(actor, handle, opts?): Promise<{handle, removed: true}>; rankingPosition(creatorId); upsertRankingEntry(...); refreshRankingEntry(creatorId, {grade, score, now}); handlesUnderRemoval(handles); isUnderRemoval(handle)
- verify: verificationCode(userId, handle): "LI-" + 8 symbols (HMAC-SHA256 with env.appSecret(), alphabet without 0/O/1/I); bioContainsCode(bio, code); startVerification(actor, handle): Promise<{handle, code, instructions}>; confirmVerification(actor, handle, opts {topicId?, now?}): Promise<{handle, listed, message, reportId}>

BEHAVIOUR NOTES
- Timeline read uses maxPosts 20, maxTurns 5 (live validation). Library reused instead when a reliable baseline is fresh and ≥8 measured posts are in the window; one profile read only when followers are unknown and the profile is stale.
- Each paid step is persisted in creator_reports.report (progress object with an owner token for compare-and-set) before the next one; retries resume without repeating paid calls. Retryable error → report requeued and error rethrown; last attempt / non-retryable → failed with safe message + allowance returned (same UTC day only). Wording failure on the last attempt → complete without assessment + limitation. Billing errors during wording still complete the report, then rethrow so the worker pauses paid background work.
- Removed/quarantined accounts are refused at request and never analysed.

CHECKS RUN (real results)
- npx tsc --noEmit: 0 errors in my files. The repo had unrelated errors in others' in-progress files (src/app/email/unsubscribe/route.ts, src/lib/agents/system/*, tests/integration/accounts.test.ts).
- npx eslint src/lib/creators src/lib/jobs/handlers/creator-report.ts tests/unit/creator-grade.test.ts tests/integration/creators.test.ts: clean.
- npx vitest run tests/unit/creator-grade.test.ts: 20/20 passed, twice in a row.
- npx vitest run --config vitest.integration.config.mts tests/integration/creators.test.ts: 10/10 passed, twice in a row (request→job→complete with schema/cost/allowance; reuse + free copy; privacy incl. RLS-bound clients and public page; library reuse + history + pagination; visitor per-IP limit/24h/not listed; unknown account → failed + refund; wording failure on last attempt with a single timeline read; idempotency with concurrent runs; rankings: code required, wrong code changes nothing, 3 checks/day, quarantine/removal request hide, only submitter leaves).
- psql after the runs: zero leftover test rows (creators, reports, ranking entries, jobs, rate-limit buckets, auth users).

NOT VERIFIED / LEFT OUT
- No real provider call (no xAI key; fake provider only). The fake's prose can claim "standouts" when none exist; code removes what_works without proven/emerging evidence, private-data claims, promises and unsupported figures, but cannot judge prose meaning beyond that.
- Not tested: stale-running takeover path, billing-during-wording path, enqueue-failure path, IPv6 visitors, rankings topic filter. extendLease is a no-op under drainJobs.
- rankingPosition reads all entries ranked above (up to 10,000): fine for voluntary rankings, not for very large lists.
- No routes/UI (not my files).

ASSUMPTIONS ABOUT OTHER LAYERS
- creators.is_public is maintained by housekeeping (b2); public.ts also applies creatorIsSubstantial and removal checks itself.
- removal_requests.reference (e2) holds any form parseHandle accepts (handle, @handle, profile link); matched exactly after parsing; open and done requests hide an account.
- ranking_entries has no customer read grant, so listMyRankings uses the service client filtered by submitted_by.
- While a visitor report is in progress, its hashed daily-limit bucket (one-way HMAC, never the address) is kept in the report row for same-visitor dedupe and refunds.

CHANGES NEEDED IN FILES I DON'T OWN
1. Every route/API/MCP/extension handler calling requestCreatorReport or confirmVerification must pass the visitor IP (clientIp(headers)) for anonymous requests and call after(() => requestWorkerRun()) so the queued job starts.
2. src/lib/auth/flows.ts line ~1033 (account deletion): creator_reports are set to requested_by null, which makes a deleted customer's report younger than 24h look like a visitor report (readable by id, reusable for visitors). Change to delete those rows, or update({ requested_by: null, requested_via: "agent" }) — agent rows are excluded from visitor reads and reuse.
3. src/lib/limits/rate.ts accountBucketNames: add `verify-bio:user:${userId}` (optional; buckets are purged after two days anyway).

## Review

DEFECTS FOUND AND FIXED
1. src/lib/creators/report.ts:536 (settleAbandoned, new) + :305, :331, :927, :984. A report could stay queued/running for ever. When a job's lease expires on its last attempt, claim_jobs parks it as "dead" without calling the handler again. An operator can also cancel a job. In both cases nothing failed the report: the allowance was never returned, the page kept saying "in progress", and the in-progress check gave the customer (or visitor) the same stuck report on every later request, so they could never get a new one for that handle. Fix: a queued/running report older than 5 minutes (the gap between insert and enqueue) with no live job (dedupe key `creator-report:<id>` in queued/running) is marked failed with compare-and-set, its allowance (or the visitor's daily report) is returned once, and the event is logged. This runs from the in-progress checks, getCreatorReport and listCreatorReports (now accepts `now?`). Verified by a new integration test: job marked dead → listed as failed, refunded once, a new request starts afresh and completes. It fails on the old code.
2. report.ts:382 reuseFreshReport. It read the 10 newest complete rows for the handle and looked for the requester's own copy among them. Copies keep their source's completed_at, so with more than 10 newer or tied rows (a popular handle) the own copy was missed and a new copy was inserted on every request, which duplicated the customer's list. Fix: the own report (through actor.db) and the visitor-readable report are looked up with their own filters. Verified by a new test: 12 newer rows, Bob asks twice and keeps one copy. It fails deterministically on the old code.
3. src/lib/creators/rankings.ts:50 handlesUnderRemoval. One `ilike *handle*` query was cut off at 500 rows. A short handle matches many references, so the request that names it could be missed, and the account then stayed in the rankings and on its public page. psql confirmed: with 1,100 decoys, the real request was not in the first 500. Fix: an exact match on the stored "@handle" form, then loose matches read page by page (1,000 per page, capped at 50 pages). New test: 1,100 decoys, then "@handle" and a profile link each hide the account.
4. src/lib/creators/verify.ts:177. The creator report was requested before the ranking entry was written. A report that completed in between found no entry to update, and the upsert then wrote the old empty grade, so the account stayed off the rankings until a later report. Fix: upsert first, then request the report. If the returned report is already finished (a fresh one reused), the current grade is read back, and the message no longer says "being prepared". An unexpected error from the request is logged and the listing still stands. Not deterministically testable without hooks. Verified by reading the code, and the existing ranking test still passes.
5. src/lib/creators/grade.ts:704. When usual results were unknown, the limitation said "rest on 0 comparable posts", which shows an unknown as zero. It now says the usual results are not known yet. Unit test extended.
6. report.ts:510 and :553. A failed visitor report kept the hashed daily-limit bucket on the row indefinitely. It is now dropped once the refund is done.

FOUND, NOT FIXED
- A failure between a paid call and saving its result (for example a database error during the timeline ingest) repeats that paid call on retry. Fixing it would mean storing the raw provider outcome. This is rare, and the cost is recorded both times.
- Two simultaneous first requests by the same customer for the same handle can both consume an allowance and create two reports. There is no unique constraint to prevent it.
- rankingPosition still reads up to 10,000 entries ranked above.
- The timeline cap is the constant 20 posts / 5 turns, matching research/engine/baseline.ts, not policy.research.standard.maxTurnsPerSearch.

CHANGES NEEDED IN FILES I DON'T OWN (unchanged from the build report)
- src/lib/auth/flows.ts:1076 still runs `update({ requested_by: null })`. The FK `on delete set null` does the same thing. Delete those rows before deleting the user, or set requested_via "agent". Until then, a deleted customer's report younger than 24 hours can be opened by its id and reused for visitors. Report contents are public data.
- Routes must pass clientIp for visitors and call requestWorkerRun after queueing. Optional: add `verify-bio:user:<id>` to accountBucketNames.

CHECKS (real results)
- npx tsc --noEmit: 0 errors in owned files. There are 5 errors elsewhere: extension/lib/x-urls.js (2), src/app/(app)/today/research.ts (2 missing modules), tests/integration/system-agents.test.ts (1).
- npx eslint on owned files: clean.
- Unit tests (creator-grade): 20/20 passed, twice.
- Integration tests (creators): 11/11 passed, twice.
- psql afterwards: 0 leftover test creators, reports, removal requests or users.
