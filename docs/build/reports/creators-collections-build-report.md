CREATORS AND COLLECTIONS BUILD REPORT (phase 4)

1. FILES WRITTEN (34 source files and 1 spec, about 4,200 lines; no file outside my list was touched)
Pages: src/app/(app)/creators/page.tsx; src/app/creators/[handle]/{layout,page,not-found,error}.tsx; src/app/rankings/{layout,page}.tsx; src/app/(app)/saved/page.tsx; src/app/(app)/watchlists/page.tsx; src/app/(app)/watchlists/[id]/{page,not-found}.tsx; src/app/api/app/creators/reports/[id]/route.ts.
Components: src/components/creators/{actions,action-helpers,clock,data,labels,tags}.ts and {CreatorParts,PublicFrame,RankingsTable,ReportProgress,ReportSections,forms}.tsx; src/components/saved/actions.ts and {FindingSummary,SaveByLinkForm,SavePostToggle,SavedItemCard,SavedItemControls}.tsx; src/components/watchlists/{actions,seen}.ts and {MarkSeen,forms}.tsx.
Test: tests/e2e/creators-collections.spec.ts.
Not created: src/app/(app)/creators/verify. Verification lives in /rankings#join, and a /creators/verify route would shadow an X handle named "verify".

2. EXPORTS
Server actions, each (prev: FormState, formData: FormData) => Promise<FormState>:
- creators: requestReportAction, refreshReportAction, watchCreatorAction, startVerificationAction, confirmVerificationAction, leaveRankingsAction
- saved: saveByLinkAction, updateSavedItemAction, removeSavedItemAction
- watchlists: createWatchlistAction, renameWatchlistAction, deleteWatchlistAction, addCreatorAction, addTopicAction, removeWatchItemAction
Two more: savePostAction(postId: string) and unsavePostAction(postId: string), each returning Promise<ToggleResult>.
Route: GET /api/app/creators/reports/[id] returns {id, handle, status, stage, error, completedAt}. It answers 404 when the report is not the caller's, and revalidates the creator-page and rankings tags once a report is complete.
Server-only data: loadPublicCreator(handle): Promise<PublicCreatorView | null> ('use cache', tagged); loadRankings(): Promise<RankingList>; prebuiltCreatorHandles(limit = 50): Promise<string[]>; ownReportsFor(actor, handle): Promise<CreatorReportSummary[]>.
Pure helpers: currentTime(); freshUntil(completedAt, hours); parseSeen(value); lastVisit(value, listId, now); recordVisit(value, listId, at); creatorPageTag(handle); count, perWeek, signed; GRADE_WORDS and the report status labels.
Components:
- report: ReportBody({report, postActions?}) and its sections GradeSummary, MeasuredStats, DimensionMeters, AssessmentSection, TopPosts, Limitations
- creator page: CreatorHeader, IndependenceNote({handle}), PublicCreatorSections, CreatorHistory, ReportProgress({reportId, handle, initial})
- creator forms: CreatorLookupForm, WatchCreatorForm, JoinRankings, LeaveRankingsButton
- saved: SavePostToggle({postId, initiallySaved}), SavedItemCard({item, noteMax}), SaveByLinkForm
- watchlists: CreateWatchlistForm, RenameWatchlistForm, DeleteWatchlistButton, AddCreatorForm, AddTopicForm, RemoveItemButton, MarkSeen({listId, seenAt})

3. CHECKS (real counts)
- npx tsc --noEmit (whole project): 0 errors.
- npx eslint on all my files: 0 errors, 0 warnings.
- Playwright, tests/e2e/creators-collections.spec.ts, desktop 1440 and Pixel 7:
  - Run A: 16 passed, 0 failed.
  - Run B: 9 passed, 1 failed, 6 not run. The shared dev server died mid-run: its log says it was killed by SIGKILL, likely out of memory. The failure is net::ERR_CONNECTION_REFUSED.
  - The server has not come back and I may not restart it, so the second clean run is still outstanding.
  - Earlier runs failed on test problems, all fixed: text duplicated by the hidden previous route, clicks landing before hydration, and the shared sign-in limits.
- Manual Playwright checks at 375 and 1440 px, light and dark, on every page: no console errors.
- curl while signed out: /creators, /saved, /watchlists, /rankings and /creators/<unknown> all answer 200. The unknown handle shows the not-found page with noindex.
- Cleanup: every account, creator, post, job and rate-limit row from my runs was deleted; none are left.
- No unit tests were written (seen.ts and labels.ts are covered only through e2e).

4. UNVERIFIED OR LEFT OUT
- The visitor public creator page was seen only after I set creators.is_public = true by hand on my own test creator.
- A successful rankings listing was never exercised, because demo bios never contain the code. Only the "we didn't find the code" path was tested.
- The "New since your last visit" markers were never seen across a real 30-minute gap. The seen.ts logic was checked by reading it only.
- A report's in-progress state was seen only briefly, because demo reports finish in about 3 seconds.
- Platforms other than X are labelled "In development" and offer no reports.

5. ASSUMPTIONS ABOUT OTHER LAYERS
- The (app) layout gates sign-in; my pages still call requireActor themselves.
- The functions I call behave as typed, and someone else's row comes back as null or not found:
  - creators: requestCreatorReport, getCreatorReport, listCreatorReports, getPublicCreator, listPublicCreators, listRankings, listMyRankings, start/confirmVerification, leaveRankings, getCreatorHistory
  - collections: src/lib/saved and src/lib/watchlists
- getWatchlist(actor, id, {now, since}) works out what is new since the last visit; I pass in the last visit time.
- /topics/<slug> and /research/<id> exist (other engineers' pages).
- The Today helpers displayableEvidence, stripRefs, evidenceLevelLabel and evidenceSummary are imported unchanged.
- Collections interfaces: nothing looked wrong. The gaps are the missing functions listed in section 6.

6. CHANGES NEEDED IN FILES I DON'T OWN
- MarketingHeader: signed out at 375 px, "Sign in" and "Create free account" make the page 420 px wide. Let the buttons wrap, or hide one on small screens.
- MarketingHeader and MarketingFooter: the "Creator check" link goes to /creators, which needs an account. Point visitors to /rankings or /signup instead.
- src/lib/creators:
  - add listMyReportsForHandle(actor, handle); today I scan up to 5 pages of 100 from listCreatorReports;
  - add a way for a creator to make their page public; nothing sets is_public today.
- src/lib/watchlists: store each customer's last visit per watchlist. Today I use a per-browser cookie, li_wl_seen, with path /watchlists.
- Drafts in the library link to /research/<sessionId> with no anchor to the draft itself. A stable URL for each draft would fix this.
- /signup has no ?next= parameter, so a visitor who signs up from a creator page lands on /welcome instead.
- (app) layout: every signed-out request logs "Could not validate instant ... NEXT_REDIRECT" from SignedInGate. It does no harm but floods the log.
- Test environment: off Vercel, clientIp returns "unknown", so every local visitor shares one set of limits:
  - 30 sign-ins per 15 minutes;
  - 5 new accounts per hour;
  - so e2e suites running in parallel block each other.
  My spec creates the profile before the first sign-in (as today.spec.ts does) and retries when the answer is "busy" or "too many attempts". A higher local policy would help.
