SWEEPS AND LENSES BUILD REPORT (brief b1)

FILES WRITTEN (all mine)
New: src/lib/agents/sweep.ts; src/lib/agents/lenses/{shared,index,standouts,momentum,voices,debates,creators,patterns,opportunities}.ts; tests/unit/lenses.test.ts; tests/integration/sweep.test.ts; this report.
Placeholders replaced: src/lib/jobs/handlers/{sweep-start,sweep-finish,lens-analyze}.ts.

EXPORTED FUNCTIONS
sweep.ts:
- planSweeps(now: Date, policy: Policy): Promise<number>
- claimSweepCycle(now: Date, cycleMinutes: number): Promise<boolean>. Compare-and-set on the settings row "sweep_cycle" (SWEEP_CYCLE_KEY).
- countLiveSweeps(): Promise<number>
- lensFinished(runId, lens): Promise<boolean>
- lensStates(runId, lenses): Promise<Map<LensKey, "settled"|"live"|"none">>
- loadLensAgents(keys)
- advanceSweep(runId: string, now: Date): Promise<{ state: "waiting"|"late_started"|"done" }>
- finishSweep(runId: string, policy: Policy, now: Date): Promise<FinishSweepResult>
- sweepQuality(strategy) → { status, quality }
- cleanRelatedSubjects(leads: readonly unknown[], topicName: string, max: number): string[]
lenses/index.ts:
- runLens(lens: LensKey, ctx: LensContext): Promise<LensRunResult>. LensRunResult = {lens, evidenceCount, proposed, created, confirmed, suppressed, rejected, costUsd, note, findingIds}.
Each lens module:
- analyse(ctx: LensContext): Promise<LensOutcome>
Extra helpers exported for tests: momentum.trendPost; debates.cleanPositions and debateSummary; creators.creatorStats and creatorTitle; patterns.toPostAnalysis; opportunities.findingsDigest and passesOriginality.
lenses/shared.ts holds the gates, levels and score used by every lens:
- Gates: selectStandouts, momentumPool/Gate, voicesPool/Gate, debatesPool/Gate, patternsPool/Gate, opportunitiesPool/Gate, selectCreators, creatorsGate.
- Levels and score: standoutLevel, momentumFinding, patternLevel, audienceLevel, creatorLevel, findingScore.
- Text guards: chooseCited, applyWording, guardTitle, guardSummary, isOriginal.
- Drafts and model calls: assembleDraft, draftProblem, callLens.
Handlers: each exports `handle`.

BEHAVIOUR IN BRIEF
- Every lens reads loadTopicEvidence, which re-assesses posts with the live policy and drops unqualified posts.
- Code decides the kind, level, counts and score. The model only writes wording, and only from aliased posts P1..Pn.
- References to unknown posts are removed. Figures without support, internal terms and overclaims are stripped.
- Gates enforce evidence rules:
  - Creators need at least 2 reliable breakouts. Fame alone (a large account with no breakouts) never qualifies.
  - Patterns and momentum need at least 2 creators. A momentum finding also needs 3 or more posts.
  - Standouts are capped at 2 per creator.
  - Opportunities cite only proven or emerging posts and must pass checkOriginality.
- Repeats go through upsertFinding, so a repeat confirms the existing finding instead of creating a new one. Standouts reuse their earlier wording without a model call.
- A failed lens retries. On its last attempt it records an empty pass (which backs off) and the sweep still closes.
- The late lens (opportunities) starts exactly once, after the other lenses have settled.

CHECKS RUN (real results)
- npx tsc --noEmit -p .: no errors in my files. Unrelated errors exist in other engineers' files: src/app/email/unsubscribe/route.ts, src/lib/auth/*, tests/integration/accounts.test.ts, tests/unit/accounts.test.ts, tests/unit/creator-grade.test.ts.
- npx eslint on all my src and test files: exit 0.
- npx vitest run tests/unit/lenses.test.ts, run twice: 33/33 passed both times.
- npx vitest run --config vitest.integration.config.mts tests/integration/sweep.test.ts, run twice: 13/13 passed both times (about 5 s). It covers:
  - Planning: pause, demand, the cycle gate with two simultaneous calls, capacity, and a paused lens.
  - The sweep.start handler.
  - A full sweep at concurrency 4. It produces 12 findings across all seven lenses. The late lens is queued once, after the others. Lens state rows are written.
  - Related subjects and working queries.
  - Privacy checks.
  - A second pass: 0 new findings, 12 confirmed, and no standouts model calls.
  - Lens failure: retry, then an empty pass on the last attempt.
  - An empty topic: no provider calls, backoff, and the run closes.
  - Evidence rules: a famous account without breakouts gets no finding, and one-creator patterns and themes are rejected.
- After the tests, psql on the local DB showed none of my test topics, creators or jobs left. The sweep_cycle row was restored, and the lens agents were left enabled and unpaused.

UNVERIFIED, STUBBED OR LEFT OUT
- Nothing is stubbed.
- No run against the real model (there is no xAI key). Prompts and the parsing of real output have only been exercised through the fake provider.
- The non-retryable ProviderError path (billing/auth) is rethrown to the worker but not tested, because the fake provider cannot produce it.
- The "demonstrated" momentum level (from velocity) is covered by unit tests only.
- The late lens is protected by a check for an existing job row plus an "already finished" guard in the handler. A very narrow race could still queue a duplicate job. That job would exit without effect.
- If a sweep crashes inside the related-topics step and that step is retried, topic_relations.evidence_count can be incremented twice.
- A hidden standout finding causes one repeat model call, whose result is then suppressed.
- I did not call any credential, settings or connector tools.

ASSUMPTIONS ABOUT OTHER LAYERS
- The collection engine moves mission runs to phase "writing" and queues sweep.finish under runJobKey.sweepFinish. I checked this in collect.ts finishCollection and in recover.ts enqueueForPhase.
- Mission collection links posts to the topic with a relevance value, so loadTopicEvidence can see them.
- The worker holds lens.analyze jobs of paused agents rather than dropping them. A paused lens therefore keeps its sweep open, and stall recovery should not fail such runs while those jobs are held.
- The worker pauses paid background work when a handler rethrows a billing ProviderError.
- LensContext has an optional onCost callback, which extends the brief's type.

CHANGES NEEDED IN FILES I DO NOT OWN
- Whoever wires runSchedulerTick (the scheduler/cron route) must pass planSweeps from src/lib/agents/sweep.ts as SchedulerHooks.planSweeps. Until then, no sweep is planned automatically.

## Review

DEFECTS FOUND AND FIXED
1. src/lib/agents/lenses/momentum.ts:99 (new themeVerdict at :52). classifyTrend got up to 24 cited posts, but the finding keeps at most 8. Two effects:
   - The basis sentence ("12 independent creators…") disagreed with independentCreators (8) and with the frozen evidence.
   - The growth check compared that count of up to 24 against an earlier finding's count, which was capped at 8. A theme that had not grown (12 creators then and 12 now) was promoted to "trend / demonstrated".
   Fix: the verdict now uses exactly the frozen evidence. Verified with a unit test (12 creators cited, earlier look 8): the result is now emerging_signal with basis "8 independent creators", where the old input gave demonstrated_growth.
2. src/lib/agents/lenses/standouts.ts. Stored wording was looked up only among active, valid findings, and only the 100 most recent. A post whose standout the operator had hidden therefore went back to the model on every pass: a paid call whose result upsertFinding then suppressed. It also used up one of the 6 slots.
   Fix: stored standouts are now looked up directly by novelty key (post:<id>, in chunks of 100). Hidden posts are excluded before selection. Stored wording in any other state is reused.
   Verified with a new integration test (hide a standout, then sweep again): 0 standouts provider calls, and the finding stays hidden with an unchanged last_confirmed_at. When I temporarily swapped the old logic back in, this test failed (1 call). The file was then restored.
3. standouts.ts draftFor plus a new shared.ts retargetReference. A takeaway was written against its alias in the batch (for example P3) but stored with alias P1. So "[P3]" was dropped, and a "[P1]" that pointed at a different post was kept and pointed at the wrong post. Fix: references are now re-addressed from the source alias to P1, and all others are removed. Unit-tested.
4. shared.ts makeGuard. A number in the subject's own name (for example "10k steps a day" or "1000 true fans") counted as an unsupported figure. Every title that names the subject was then dropped, and creator titles always name it, so those subjects could never get a creator finding. Fix: the topic name is added as text support. Unit test: the title survives, and "10k views" elsewhere is still removed.
5. src/lib/jobs/handlers/lens-analyze.ts:128. When an analysis failed, its agent-run summary recorded evidence as 0 although the count was unknown. It is now null.

FOUND, NOT FIXED
- A crash or retryable error after runLens stored findings but before record_lens_pass makes the retry pay for the lens call again. The window is narrow. Closing it needs a per-run "already stored" marker for lenses that stored nothing, so I left it.
- A billing or auth ProviderError records an empty pass. That applies backoff to the topic for an account problem rather than a quiet subject. The builder chose this deliberately and the brief does not cover it.
- The double topic_relations.evidence_count increment on a crash inside the related-subjects step (noted by the builder) is still there. linkTopics is not idempotent, and I do not own it.
- sweepQuality ignores stopReason whenever a lastDecision exists, as the brief specifies. A time-limited run whose last decision was sufficient closes as "complete".
- selectStandouts' "top tenth" exception can never apply, because isProvenExample already excludes such posts. That is consistent with the binding rule in common.md (standouts need a proven example), so I did not change it.

CHANGES NEEDED IN FILES I DO NOT OWN
- None required. planSweeps is already wired in src/lib/admin/scheduler-hooks.ts, so the builder's last request is satisfied.
- Optional: an idempotent linkTopics variant (keyed by run) would remove the double-count noted above.

CHECKS RUN (real results)
- npx tsc --noEmit -p .: 0 errors in the whole project.
- npx eslint on all owned src and test files: exit 0.
- npx vitest run tests/unit/lenses.test.ts, twice: 36/36 passed both times (33 before, plus 3 new).
- npx vitest run --config vitest.integration.config.mts tests/integration/sweep.test.ts, twice: 14/14 passed both times (13 before, plus 1 new).
- psql afterwards: no sweep-* topics and no live sweep/lens jobs were left behind. The lens agents are all enabled and unpaused. The sweep_cycle row is back in its original state (absent).
