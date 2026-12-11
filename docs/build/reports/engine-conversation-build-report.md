ENGINE CONVERSATION BUILD REPORT (a2)

FILES WRITTEN
src/lib/research/engine/fallback.ts (pure), src/lib/research/engine/enforce.ts (pure), src/lib/research/engine/synthesize.ts, src/lib/research/sessions.ts, src/lib/research/followup.ts, src/lib/research/content.ts, src/lib/jobs/handlers/research-synthesize.ts, research-followup.ts, content-generate.ts (placeholder bodies replaced; `export const handle: JobHandler<kind>` kept), tests/unit/enforce.test.ts, tests/integration/engine-conversation.test.ts, this report.

EXPORTS
synthesize.ts: synthesizeRun(runId, ctx: JobContext, now: Date): Promise<SynthesizeSummary>
followup.ts: runFollowUp(messageId, ctx, now): Promise<FollowUpSummary>
content.ts: createDraft(actor, CreateDraftInput, {allowanceTaken?, now?}): Promise<{draftId}>; runContent(draftId, ctx, now): Promise<ContentSummary>; getDraft(actor, id); listDrafts(actor, {limit?, cursor?, sessionId?}); deleteDraft(actor, id): Promise<boolean>; loadDraftViews(actor, ids); draftView(row); encodeCursor/decodeCursor; DEFAULT_DRAFT_COUNT
sessions.ts: startResearch(actor, StartResearchInput, {now?, policy?}): Promise<{sessionId, runId, messageId}>; postMessage(actor, sessionId, text, {now?, policy?}): Promise<{messageId}>; getSessionView(actor, id); getRunView(actor, id); runView(run); listSessions(actor, {limit?, cursor?, saved?, status?}); cancelRun(actor, runId, {now?}): Promise<boolean>; renameSession; archiveSession(actor, id, archived); deleteSession(actor, id, {now?}); markRunViewed(actor, runId, {now?}); getAllowances(actor, {now?})
enforce.ts: enforceReport(draft, EnforceContext): {body, unsupported, removed}; finalizeReport(body, {ctx, question, brief, window}): {report, usedFallback}; evidenceMixFor(mode, depth, maxPerCreator); reserveSmallCreators(picked, pool, opts); assertNoLowReach(evidence, allowedAlias); reportSupport; unsupportedFigures; stripUnsupportedFigures; stripUnknownRefs; referencesIn; hasProofWording; cleanFollowups; citesEvidence; isSmallAccount
fallback.ts: noEvidenceReport, codeReport, summaryFromEvidence, codeCaveats, stopSentence, summarizeSetAside, nextQuestions, clip, subjectOf, and the fixed sentences (NO_EVIDENCE_HEADLINE, WRITING_INCOMPLETE, SAMPLES_NOTE, NOT_A_TREND, CODE_SENTENCE)

BEHAVIOUR IN BRIEF
Reports list proven examples (Breakout, High performer) first, then Emerging labelled as early signals, then Discussion labelled as not proof. Low reach posts are never evidence (asserted); a post the customer asked about is shown with its honest label. Confidence, caveats, pattern strength and trend basis are set by code. The figure guard runs on every report, answer, draft, title and rationale. With no usable posts the report is written in code without calling the writer. If the writer fails on its last attempt, the run ends "partial" with a report built from the evidence, never "failed". The report message is posted last (it marks the step as done), so a rerun changes nothing. The email job is delayed 2 minutes, deduplicated, and carries ids only. Follow-ups are answered from the evidence, turned into new research (the follow-up unit is returned) or turned into drafts. A draft that copies a post gets exactly one regeneration; unsupported numbers get a "Check before posting" note.

CHECKS (real output read)
npx tsc --noEmit -p .: 0 errors in the whole project.
npx eslint on all 11 of my files: clean.
npx vitest run tests/unit/enforce.test.ts: 37/37 passed, twice in a row.
npx vitest run --config vitest.integration.config.mts tests/integration/engine-conversation.test.ts: 18/18 passed, twice in a row (5.8s, then 4.4s). These cover all ten required cases: start guard order with nothing consumed, deep and API allowances with give-back on failure, complete report with message, title, context, topic follow and one delayed email, idempotent rerun and crash repair, zero evidence, writer failure, the four follow-up routes, regeneration and the too-close failure with refund, the figures note, a draft built from a finding, isolation, privacy marker, and deleteSession. Afterwards I confirmed by query that none of my rows remained.

UNVERIFIED / LEFT OUT
No xAI key, so nothing has run against the real model. Every path uses the fake provider.
Planning, searching and evaluation are not run in my integration test: fixtures move runs to "writing" by hand.
Paths not covered by integration tests:
- the corrective rewrite for unsupported figures, because the fake writer never produces any (stripping is unit-tested);
- the time-budget "continue later" path;
- post_investigation mode end to end.
The privacy test covers my layer only. Whether the planner copies question words into shared topic names is the planner's responsibility.
No stubs or TODOs.

ASSUMPTIONS ABOUT OTHER LAYERS
- Evaluate: it moves a run to phase "writing" and enqueues research.synthesize {runId} with dedupe runJobKey.write(runId). It sets strategy.lastDecision.sufficient (complete vs partial), stopReason and gaps, and sets strategy.investigation.postId for post_investigation runs.
- Request handlers (REST, MCP, app): they call startResearch, postMessage and createDraft, then wake the worker. They map ResearchError.code and .status to responses; the messages can be shown as written.
- research.plan: it reads the run created by startResearch (run.policy snapshot, notifyOnComplete).
- Email: the researchComplete handler takes {runId}. It should skip runs already viewed (markRunViewed sets viewed_at).
- Message data keys: reply_to, draft_id, run_id; follow-up state lives on the user message's data.
- Session context: context.last_run_id names the report that follow-ups and drafts build on.

CHANGES NEEDED IN FILES I DON'T OWN
1. src/lib/xai/fake.ts: the demo limitation "Demo mode: this report was written by the built-in test provider…" puts the banned word "provider" in report text the customer sees. Reword it, e.g. "Demo mode: this report was written from generated sample posts, not live posts on X." My test skips "Demo mode:" sentences only for this reason.
2. src/lib/research/evidence.ts: findReferences is pure but sits in a server-only module, so enforce.ts carries a copy (referencesIn). Move it to a pure module and import it in both places.
3. API, MCP and UI owners: startResearch has an optional `policy`; deleteSession, cancelRun, markRunViewed and getAllowances take an optional `now`. listSessions defaults to active conversations; pass status "archived" for the archive.
No credentials were needed and none were requested.

## Review

DEFECTS FOUND AND FIXED (each regression test was run against the old code and failed there)
1. src/lib/research/engine/enforce.ts:660 finalizeReport decided "use the evidence fallback?" BEFORE removing unsupported figures. A report whose only cited items lost their titles to the figure check shipped with an answer but nothing citing a post. Now figures are stripped first, then the fallback decision is made. New unit test "decides after the figure check…" (failed on old code).
2. src/lib/research/content.ts:179 deleteDraft on a draft still being written left the assistant "content" reply and the customer's follow-up pending for ever, so the conversation refused every new message ("I'm still working on your last message"). It now closes the reply as failed ("These drafts were deleted before they were finished.") and completes the request. Integration test added.
3. src/lib/research/followup.ts:161 a retry after the content job had already finished (crash between posting the reply and checking the draft) returned "answered" but left both messages pending: the conversation was stuck. New settleContentReply (:369) closes the reply from the draft's state (ready, failed with the job's own note, or deleted); also used by the normal path. Integration test added.
4. src/lib/research/followup.ts:215 when the evidence in hand could not answer (needs_research), the decision was not stored, so a retried job paid for answerFollowUp again. The route is now saved as "research" before research starts. Integration test asserts one paid call across two attempts.
5. src/lib/research/content.ts:474/485 only the first writeContent call had last-attempt handling; any later failure (malformed output, database) on the last attempt left the draft pending for ever and the drafts unit taken. The whole writing step now has one failure path: retry while attempts remain, then mark failed + refund. Integration test added.
6. src/lib/research/sessions.ts:507/516 cancelRun refunded on the phase read BEFORE the cancel; a search starting in between was refunded too. The refund now also requires that no search of the run is running/done/failed. Integration test added.
7. src/lib/research/engine/synthesize.ts:225-248 an exception from enforceReport/finalizeReport (pure code, e.g. a schema violation) escaped and stranded the run in "writing" with no report. Now caught: the code-written evidence report is saved as "partial" with the "could not be completed" limitation. No paid call is repeated. Not reproducible with the fake writer, so it has no test.
8. src/lib/research/engine/enforce.ts:401 a trend citing no usable post was reported as "One creator's result is not a trend…", which is a misleading limitation. It is now dropped like any other unsupported item. Unit test added.
9. Small hardening in content.ts: the item label is now included in the figure check (:542), and Low reach posts are filtered out of a finding's evidence before drafting (:371).
Also added: an integration test for listSessions keyset paging and invalid cursors (it passed before and after the fixes).

FOUND, NOT FIXED
- runContent and synthesize do not persist the writer's output before the later database writes. A database failure after a paid writeContent/writeReport call, followed by a retry, pays again. This is rare, and fixing it needs a storage field this layer does not have.
- Drafts made from a finding always record origin "app" for cost attribution, because CreateDraftInput has no origin. If API/MCP attribution matters, add `origin?` to the input; API/MCP callers would then pass it.
- startResearch with an explicit sessionId does not check whether the conversation is busy (postMessage does). The brief does not require it.

CHANGES NEEDED IN FILES I DON'T OWN
- The fake.ts wording issue in the builder's report has already been fixed in the tree.
- The evidence.ts findReferences duplication still stands.
- deleteDraft can now be called while a draft is pending without leaving a conversation stuck, so API/UI owners need no special handling.

CHECKS (real output)
- npx tsc --noEmit -p .: exit 0, no errors.
- npx eslint on all 11 owned files: exit 0.
- npx vitest run tests/unit/enforce.test.ts: 39/39 passed, twice.
- npx vitest run --config vitest.integration.config.mts tests/integration/engine-conversation.test.ts: 24/24 passed, twice (6.4s, 5.5s).
- Old-code check: with the pre-fix followup.ts, content.ts and cancelRun swapped in, the 5 new integration regressions failed (the deletion test failed as a knock-on effect). The fixed files were then restored.
- By SQL afterwards: no test users, paging sessions or orphaned searches were left.
