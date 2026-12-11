# Provider layer (xAI Grok): build report

Final report of the build of `src/lib/xai`, 2026-12-11. The layer has not had its independent review yet. Live evidence is in `docs/validation`.

## Files (under the repository)
src/lib/xai/client.ts, pricing.ts, ledger.ts, schemas.ts, prompts.ts, grok.ts, fake.ts, ops.ts, index.ts; tests/unit/xai-client.test.ts, xai-ops.test.ts, xai-fake.test.ts.
Uncommitted: my changes to fake.ts; the ops and fake test files are untracked. I ran no git write command, made no live request and touched no file outside this list.

## Exports
- ops.ts: ops: ResearchProvider (demo provider when env.fakeProvider(), otherwise Grok); planResearch, planRefinement, searchPosts, fetchTimeline, fetchPosts, fetchProfile, judgeRelevance, analysePosts, writeReport, routeMessage, answerFollowUp, writeContent, resolveTopics, analyseLens, writeBrief, gradeCreator, each (ctx: CallContext, input) => Promise<OpResult<...>> as typed in ResearchProvider; checkProviderKey(): Promise<{ ok: boolean; detail: string }>; probe(ctx: CallContext, model: string): Promise<OpResult<{ reply: string }>>.
- grok.ts: grokProvider, grokProbe(ctx, model), REASONING_EFFORT, MAX_OUTPUT_TOKENS, effortFor(model, operation).
- fake.ts: fakeProvider, fakeProbe(ctx, model), FAKE_MODEL, configureFake({ latency?, now? }).
- ledger.ts: recordCall(ctx, call): Promise<string>; recordCallOutcome(callId, outcome): Promise<void>; setLedgerWriter(writer | null); buildLedgerRow; newCallId; fingerprint; searchFingerprint.
- pricing.ts: estimateCostUsd(model, usage): number | null; resolveCost; priceFor.
- client.ts: createResponse(request, options?), fetchKeyInfo, XaiError, SseParser, extractors for usage, citations and tool calls, stripCitationMarkup.
- schemas.ts: one output definition (JSON Schema plus validator) per structured output; lintJsonSchema. prompts.ts: one builder per operation.

## Checks, run again just before this report (real output)
- npx tsc --noEmit: exit 0, no errors in any file.
- npx eslint src/lib/xai plus the three test files: exit 0, no findings.
- npx vitest run on the three files, twice in a row: both runs 3 files passed, 302 tests passed, 0 failed (client 85, ops 119, fake 98).

## Changed by someone else while I worked (left in place)
grok.ts and prompts.ts, uncommitted, about 10 lines each: timeline and profile requests no longer send allowed_x_handles (the query names the account; only its own posts are kept); limit-10 and max_id paging instructions; a rule against mixing posts; no follower lookups inside searches. Two assertions in xai-ops.test.ts were changed to match. This departs from my brief ("fetchTimeline uses allowed_x_handles") on the evidence in docs/validation/README.md. I added four tests pinning the new behaviour.

## My changes after reading the live validation (fake.ts and its tests)
- Demo posts carry no follower count; as on the live tool, only the profile of a timeline or profile request does. First-sight classes are therefore production-like: a large account's post looks proven until its history is read; a young small-account post becomes Emerging once its profile is read.
- A post read again returns its original author, text and language, whatever the request claims (in-memory record of 20,000 posts; configureFake() without arguments clears it). After a process restart the text is a stand-in; the numbers still agree.

## Unverified, stubbed or left out
- Live evidence is the lead's, not mine: docs/validation shows planResearch, searchPosts, judgeRelevance and fetchTimeline; docs/validation/after-fixes (untracked, three industries) adds fetchProfile and fetchPosts. All show 0 failed requests and a cost reported by xAI on every request.
- Mocked tests only: planRefinement, analysePosts, writeReport, routeMessage, answerFollowUp, writeContent, resolveTopics, analyseLens, writeBrief, gradeCreator, probe, checkProviderKey, and every error path (429 with Retry-After, credit exhaustion, in-stream errors, timeouts, abort, repair retry).
- Search-type operations have no repair retry: an unreadable answer is returned as unusable, because asking again would bill the searches again. Structured operations retry once, with a second ledger row.
- The client does not retry timeouts or failures after output began; they are marked retryable for the job layer.
- The ledger's database writer has no integration test (unit tests inject a writer). checkProviderKey writes no ledger row. safety_identifier is not sent.
- Demo provider: no failure simulation, token counts null, a post's numbers never change, resolveTopics is a keyword stand-in.
- Reading N posts of history needs maxTurns of at least N/10 rounded up.

## Changes needed in files I do not own
- scripts/live/discovery.ts (lines 82-83 and 649): the DEMO exception that skips the text comparison is no longer needed.
- src/lib/intel/qualify.ts: isProvenExample() returns true for a post without a view count that is classed High performer through the engagement proxy while the author's followers are unknown. docs/HANDOVER.md line 51 says such a post is never a proven example. One of the two should change.
- docs/build/phase2/a1.md: tell engine builders that search results carry no follower counts, in the demo as in production.
