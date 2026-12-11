COLLECTIONS BUILD REPORT (brief e1: saved items + watchlists)

FILES WRITTEN (all new; I changed nothing else)
- src/lib/saved/types.ts (pure): kinds, sources, limits, views, customer messages, note/tag normalisation, search tokens, X post-link parsing, keyset cursor encode/decode.
- src/lib/saved/posts.ts (server-only): library lookup, the single paid read of an unknown post, display resolution for saved posts.
- src/lib/saved/index.ts (server-only): public Saved API.
- src/lib/watchlists/types.ts (pure): limits, views, messages, name/handle parsing, grade-summary parsing, activity picking.
- src/lib/watchlists/index.ts (server-only): public Watchlists API.
- tests/unit/collections.test.ts (69 tests), tests/integration/collections.test.ts (30 tests).
- docs/build/reports/collections-build-report.md (this file).

EXPORTED FUNCTIONS
@/lib/saved:
- savePost(actor, { postId?, url?, note?, tags?, source: "app"|"extension"|"api"|"mcp" }, opts?: { now?, call?: Partial<CallContext> }): Promise<SavedItemView>
- saveFinding / saveResearch / saveDraft(actor, id, opts?: { note?, tags?, source?, now? }): Promise<SavedItemView>
- unsave(actor, savedItemId): Promise<void>
- unsaveByTarget(actor, { kind, id }): Promise<boolean>
- updateSavedItem(actor, id, { note?, tags? }, opts?): Promise<SavedItemView>
- getSavedItem(actor, id, opts?): Promise<SavedItemView | null>
- listSaved(actor, { kind?, tag?, q?, limit?, cursor? }, opts?): Promise<{ items, nextCursor }>
- savedState(actor, { postIds?, findingIds?, sessionIds?, draftIds? }): Promise<SavedState> (one read per kind)
- listTags(actor): Promise<{ tag, count }[]>
- countSaved(actor): Promise<number>
- saveReadBucket(userId), originForSource(source), providerConfigured()
- Pure helpers: normalizeNote, normalizeTags, cleanTag, searchTokens, matchesTokens, parseSavedPostUrl, encodeSavedCursor, decodeSavedCursor, clampPageSize, SAVED_LIMITS, SAVED_MESSAGES.
@/lib/watchlists:
- listWatchlists(actor): Promise<WatchlistSummary[]>
- createWatchlist(actor, name, opts?) / renameWatchlist(actor, id, name, opts?): Promise<WatchlistSummary>
- deleteWatchlist(actor, id): Promise<void>
- addCreator(actor, watchlistId, handleOrUrl, opts?: { now?, source?, call? }): Promise<WatchlistItemView>
- addTopic(actor, watchlistId, topicId, opts?): Promise<WatchlistItemView>
- removeItem(actor, watchlistId, itemId, opts?): Promise<void>
- getWatchlist(actor, id, opts?: { now?, since? }): Promise<WatchlistView | null>
- watchReadBucket(userId); pure: normalizeWatchlistName, parseWatchHandle, parseGradeSummary, pickActivity, capPerTopic, WATCHLIST_LIMITS, WATCHLIST_MESSAGES.

CHECKS RUN (real results)
- npx tsc --noEmit -p . : 0 errors in the whole project at the final run.
- npx eslint src/lib/saved src/lib/watchlists tests/unit/collections.test.ts tests/integration/collections.test.ts : clean (exit 0).
- npx vitest run tests/unit/collections.test.ts : 69/69 passed, twice.
- npx vitest run --config vitest.integration.config.mts tests/integration/collections.test.ts : 30/30 passed, twice in a row (about 4-5 s each).
- psql after the runs: no test creators, topics, auth users, saved items, watchlists, rate-limit rows or quarantine events left behind.
The integration tests cover brief items 1-7, plus: the 2,000-item saved limit (checked before any read), the 20/day account lookup limit, blocked posts and creators (no read), provider failure, call origin per source (user/mcp), Low reach labelled and never proof, tie-breaking pagination with identical microsecond timestamps, saves between pages, a fixed number of database requests per page whatever its size, and reads under row-level security (signed-in client) matching the service client.

UNVERIFIED / LEFT OUT
- No test for the undo paths when the research_sessions.is_saved update fails after the saved item was written (and the reverse). The code undoes the change and logs saved_undo_failed / saved_restore_failed, but simulating a mid-call database failure was not practical.
- The saved-item cap (2,000) and the per-list cap (50) are count-then-insert, so two simultaneous saves can go one over. No schema change was allowed.
- A failed read still uses one of the day's 40 reads (taken before the paid call).
- No real-provider run (no key). The fake provider was spied on to attribute unknown posts to a test-owned handle, so cleanup can delete them.
- The fixture classes assume the default qualification policy (no stored policy row). A policy edit made during a run could change the classes; the first test checks this and fails clearly if so.

ASSUMPTIONS ABOUT OTHER LAYERS
- Session actors' db is the RLS client. Signed-in users can read saved_items, watchlists, watchlist_items, research_sessions, research_runs and content_drafts, but not posts, creators, findings or topics. So all shared content is read with svc(), filtered to active rows.
- getPosts, getCreators and listCreatorPosts return only active rows, so set-aside content shows as "no longer available" without its text.
- For unknown posts, fetchPosts is called with handle null so a wrong author cannot be echoed back. Only the requested id is kept, then ingestOutcome(source "thread", discoveredVia "saved") and assessPosts(topicId null) run.
- Unassessed library posts are assessed when saved (no provider call). Unqualified posts are shown labelled "Low reach", proven=false.
- Search (q) matches notes, tags, post text, @handle and display name, plus finding, research and draft titles (slightly more than the brief asks).
- The API layer maps errors via ResearchError.status. All caps (saved items, lists, list items, daily reads/lookups) use "allowance_reached" (429).
- REST "post_id" means a library uuid. X numeric ids should be sent as url.
- Saves of unknown posts are read synchronously, as the brief says. docs/INTERFACES.md still says "schedule one measurement" and should be updated.

CHANGES NEEDED IN FILES I DO NOT OWN
1. src/lib/limits/rate.ts: add buckets.saveRead(userId) = `save-read:user:<id>` and buckets.watchRead(userId) = `watch-read:user:<id>`. Include both in accountBucketNames (or equivalent) so account deletion removes them. My modules currently build these names themselves (saveReadBucket/watchReadBucket); switch to the shared helpers once they exist.
2. src/lib/research/errors.ts (optional): a "limit_reached" code (409/422) would separate count caps from daily allowances. Until then, allowance_reached is used.
3. docs/INTERFACES.md: the unknown-URL save is a synchronous read with a 40/day cap, not a scheduled measurement.
4. Account deletion (auth layer): confirm saved_items, watchlists and watchlist_items cascade from auth.users. The integration tests delete them explicitly before deleting users, so this was not verified.
5. UI/API/MCP/extension layers: call listSaved / savedState / getWatchlist with the session Actor. Pass source "extension"/"api"/"mcp" so read costs are attributed correctly.

## Review

DEFECTS FOUND AND FIXED
1. The operator's pause was ignored. src/lib/saved/posts.ts:162 and src/lib/watchlists/index.ts:252. Reading an unknown post or looking up an unknown account is a paid call the customer starts, but neither checked `policy.pauses.userResearch`, the switch that already holds research, creator reports and bio checks. Both now throw "paused" (503) with a plain sentence (SAVED_MESSAGES.readsPaused, WATCHLIST_MESSAGES.lookupsPaused). The check runs before the daily counter, so no read is used up. Known posts and accounts can still be saved and added.
   Verified: 2 new integration tests. getPolicy is wrapped with vi.mock, so the stored policy is never changed. The tests check that no provider call is made and the counter (peekLimit) is unchanged. Both fail on the original code.
2. Paid reads of posts by accounts that were removed or set aside. The ingestion gate always drops these posts, so the read bought nothing.
   - Before the read (posts.ts:65 and :79, saved/index.ts:232): a link naming such an account is now refused without a read. That handle is untrusted, so it is used only to refuse, never to attribute the post.
   - After the read (posts.ts:212): when the read shows the author or the post is set aside, the customer now gets "That post isn't available." Before, they were told to "try again in a minute", which invited paid retries that could never succeed.
   Verified: a new integration test covers both halves. It fails on the original code, and also when only the after-read branch is disabled.
3. keepRequestedPost read the post id differently from the ingestion gate (posts.ts:118). It preferred `id` over the link and turned numeric ids into text. A 19-digit id loses precision as a number, so a correct post could be thrown away after it was paid for. It now reads the link first, then an id given as text, and ignores numeric ids, as validateCandidates does. This was latent: the real provider sends only links.
   Verified: a new unit test, which fails on the original code.

FOUND, NOT FIXED
- A saved Low reach post carries EvidenceItem.role "discussion". The fixed contract has no Low reach role. Its classification ("unqualified"), classLabel ("Low reach") and proven (false) are correct.
- Two saves of the same unknown post at the same moment can make two paid reads. Preventing this needs a per-post lock, which is a schema change. The daily cap bounds the cost.
- The count-then-insert caps (2,000 items, 10 lists, 50 per list) can go one over in a race, as the builder reported.
- A failed read still uses one of the day's reads. It was paid for, so this is acceptable.
- Watchlist activity reads the newest 40 library posts per creator. If a creator has more posts than that in the 14-day window, an older proven post can be missed. This is a trade-off, left as it is.

CHANGES NEEDED IN FILES I DO NOT OWN
1. src/lib/limits/rate.ts: add the saveRead and watchRead buckets to `buckets` and to accountBucketNames.
2. docs/INTERFACES.md: saving an unknown post reads it straight away (confirmed email, 40 a day), and is refused while customer research is paused.
3. REST API, MCP server and extension:
   - map "paused" to 503;
   - do not auto-retry "unavailable";
   - label saved posts by classLabel, never by evidence.role.
4. Account deletion: saved_items, watchlists and watchlist_items cascade from auth.users (migration 0004). I confirmed this by reading the migration, not with a test.

CHECKS RUN (real results, after the fixes)
- tsc --noEmit -p . : 0 errors in the whole project, run twice. My first run, before any change, showed 2 errors in src/app/(app)/today/research.ts, another layer; they were gone on later runs.
- eslint on the owned files: exit 0, run twice.
- Unit tests: 70/70 passed, run twice.
- Integration tests: 33/33 passed, run twice (about 5–6 s each).
- Against the original posts.ts and watchlists/index.ts, the 3 new integration tests failed. The fixed code was restored and re-run.
- psql after the runs: no test rows were left.
