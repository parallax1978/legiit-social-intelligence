Feed data build report (brief c.md)

FILES WRITTEN (all new; nothing else touched)
- src/lib/feed/today.ts, state.ts, topics.ts, public.ts, listing.ts
- tests/unit/feed-order.test.ts (22 tests), tests/integration/feed.test.ts (19 tests)
- docs/build/reports/feed-data-build-report.md

EXPORTED FUNCTIONS
today.ts
- getToday(actor: Actor, opts?: { now?: Date }): Promise<TodayView>
- pure: groupOfKind(kind), freshnessWeight(finding, now), feedWeight(finding, now), compareForFeed(now), arrangeFindings(findings, { cap, now, perTopic?, perCreator? }), arrangeGroups(findings, now), newestConfirmation(groups), utcDay(now), briefFindingIds(content), filterBrief(content, keep): DailyBriefContent | null
- loadGroupCandidates(scope, now): Promise<Finding[]>; constants FEED_GROUPS, GROUP_KINDS, GROUP_CAPS
state.ts
- markSeen(actor, ids, opts?: { now? }): Promise<{ marked: number }>
- dismissFinding(actor, id, opts?): Promise<boolean>; restoreFinding(actor, id): Promise<boolean>
- touchLastSeen(actor, opts?): Promise<boolean>
- helpers: isSeen(seenAt, now), applyState(...), loadFindingState(actor, ids), currentFindingIds(ids, now, { topicIds? }), currentDismissedIds(actor, now, { topicIds? })
topics.ts
- listMyTopics(actor, opts?): Promise<MyTopic[]>
- addTopic(actor, text: unknown, opts?): Promise<AddTopicResult> ({status:"followed", topic, alreadyFollowing, research:"started"|"recent"|"not_started"} | {status:"queued"})
- followTopicById(actor, topicId, opts?): Promise<AddTopicResult> (for suggestion picks; active topics only)
- removeTopic(actor, topicId): Promise<boolean>
- suggestTopics(actor, opts?: { limit? }): Promise<TopicSuggestion[]>
- submitInterests(actor, text: unknown, opts?): Promise<{ queued: true }>
- skipOnboarding(actor): Promise<void>
- helpers: classifyTopicInput, topicStatusOf, topicsBeingResearched, topicStatuses, topicAdditionsBucket, onboardingJobKey, TOPIC_MESSAGES, MAX_FOLLOWED_TOPICS
public.ts
- getHomepageExamples(opts?: { now?, limit? }): Promise<Finding[]>
- getPublicTopic(slug, opts?: { now? }): Promise<PublicTopicPage | null> ({ topic, findings (grouped), examples: EvidenceItem[], related, stats { postsMeasured, creators: number|null, updatedAt } })
- listPublicTopics(opts?: { limit?, cursor?, now? }): Promise<PublicTopicList> ({ items: {id, slug, name, description, findings, updatedAt}[], nextCursor })
- pure: selectHomepageExamples, homepageWorthy, publicFinding, latestTime, shortDescription, encode/decodeTopicCursor
listing.ts
- listFeed(actor, filter?: { topicId?, kinds?, since?, limit?, cursor? }, opts?): Promise<{ items: Finding[]; nextCursor: string | null }>
- getFeedItem(actor, findingId, opts?): Promise<Finding | null>
- encodeFeedCursor, decodeFeedCursor, afterCursorFilter

Errors are ResearchError: invalid_input (bad text, limits on topics, bad cursor/kinds), allowance_reached (10 additions/day), not_found (topic not followed and not public, inactive topic for followTopicById).

CHECKS RUN (real results)
- npx tsc --noEmit: no errors (whole project).
- npx eslint on all 7 of my source/test files: clean.
- npx vitest run tests/unit/feed-order.test.ts: 22/22 passed, run twice.
- npx vitest run --config vitest.integration.config.mts tests/integration/feed.test.ts: first run 2 failures caused by wrong test expectations (a seen finding correctly yields its slot to an unseen one); expectations fixed, then 19/19 passed on two consecutive runs. After the runs, psql confirmed no leftover test topics, users, creators, jobs or rate-limit rows.
- Integration coverage: groups/caps/≤2 standouts per creator/statuses ready-researching-queued/warmingUp/no-topics library fallback; seen stays "new" 24h, markSeen never moves seen_at, ≤100 ids, non-current ids ignored; dismiss survives rediscovery via upsertFinding, restore; touchLastSeen hourly; brief with dismissed/expired refs dropped, 2-day fallback, B never gets A's brief; isolation of saved/seen/dismissed/topics; listFeed not_found for unfollowed private topic, keyset paging without repeats, kinds/since filters; addTopic short subject → follow + exactly one sweep job, deduped repeat, identifying refusals, 12-topic and 10/day limits, free text → topics.resolve job with the text only in the job payload (marker absent from topics and system_events); submitInterests bounds; skipOnboarding keeps completed; suggestions exclude candidates/followed; homepage only worthy standouts from public topics; getPublicTopic null for non-public, measured stats, no private fields; listPublicTopics paging and bad cursor.

NOT VERIFIED / LEFT OUT
- No stubs or TODOs. The homepage "[] when nothing qualifies" case is asserted only when the shared DB holds no other worthy public standouts (otherwise skipped inside the test); the pure selection is unit-tested.
- Sweep assertions adapt to live policy (pauses/active lenses) read at test time; on this DB sweeps were on.
- No caching: getPublicTopic calls loadTopicEvidence, which writes assessments; page/route layer should cache it (ISR/revalidate) and cache the homepage.
- Removal decisions: public surfaces defensively drop findings whose evidence posts or creators are not active; nothing beyond that.

ASSUMPTIONS ABOUT OTHER LAYERS
- Scope checks (read/write) happen at the route layer; feed functions trust the Actor.
- Pages call touchLastSeen and markSeen (for what was actually shown) themselves.
- Free-text topic additions reuse the onboarding job topics.resolve with payload {userId, text}, dedupeKey topics:<userId>, PRIORITY.onboarding.
- listUserTopics (corpus) is used for follows; it reads via svc but filters by userId.

CHANGES NEEDED IN FILES I DO NOT OWN
1. src/lib/feed/store.ts countFindingsByTopic: .limit(5000) is silently capped at 1000 by PostgREST max_rows, so counts can be low for big topic sets; page the query or use a grouped count RPC/view.
2. src/lib/agents/onboarding.ts resolveOnboarding: when called from addTopic free text it overwrites profiles.business_context with that text and can follow beyond 12 topics; it should cap at MAX_FOLLOWED_TOPICS (12, exported from feed/topics.ts) and only set business_context for onboarding submissions (e.g. a payload flag {source:"add_topic"}).
3. src/lib/limits: add a named bucket for topic additions (currently `topics:add:user:<id>` built in feed/topics.ts) and include it in accountBucketNames so account deletion removes it.
4. src/lib/feed/store.ts listFindings: add keyset (cursor) support; listing.ts queries findings directly to page by (last_confirmed_at desc, score desc, id asc).
5. tests/support/drain.ts deleteJobs: supports runIds/userIds/dedupePrefix only; a jobIds option would make cleanup of topic-keyed jobs more exact (I use dedupePrefix sweep:<topicId>).

## Review

DEFECTS FOUND AND FIXED
1. src/lib/feed/topics.ts:130 (topicStatuses → countCurrentFindings): topic status ("ready") and finding counts came from store.countFindingsByTopic, which reads rows and is capped at 1,000 by PostgREST max_rows. A scratch check (old vs new helper, 1,000 findings on one topic and 1 on another) gave OLD 1000/undefined and NEW 1000/1. So a topic with findings showed as "queued", and listMyTopics counts were low. Fix: one exact head-count per topic, 6 at a time. New integration test "counts every topic's findings exactly, even past the API's 1,000-row cap" (it inserts 1,001 rows that cannot be read and deletes them afterwards).
2. src/lib/feed/today.ts:333/352 (loadBrief): the briefing's dismissal filter came from currentDismissedIds, which covers only followed topics and only the newest 1,000 dismissals. A finding the customer dismissed on a topic they no longer follow stayed in their briefing. Fix: read the customer's state (actor.db) for exactly the referenced ids. The briefing test now dismisses a finding on an unfollowed topic and puts it in the briefing; the line is dropped.
3. src/lib/feed/topics.ts:301/406 (queueDescription, used by addTopic free text and submitInterests): while a topics.resolve job was live, a second description was merged into it by the dedupe key and lost. The customer was still told "queued", and a daily addition was used up. Fix: check the live job first. The same text gives "queued" and uses no unit. Different text raises ResearchError("too_many_running", TOPIC_MESSAGES.busy), with no unit used and no text stored. Tested: one job holds the original payload, the bucket count stays at 1, and the marker never reaches topics or system_events.
4. Limits that were NaN or not finite disabled caps or broke queries: suggestTopics (topics.ts:443, related list without a cap), selectHomepageExamples/getHomepageExamples (public.ts:109/160, more than 6 examples), listPublicTopics (public.ts:381) and listFeed (listing.ts:132, `limit=NaN` reached PostgREST). Fix: fall back to the default and clamp. Tested by a unit test (NaN still gives 6) and an integration test (listFeed with NaN gives the default page).
5. src/lib/feed/topics.ts:290 (countFollowed): read private user_topics rows through svc(). It now reads them through actor.db, filtered by actor.userId, as common.md requires.

FOUND, NOT FIXED
- loadBrief returns null when today's briefing has nothing left after filtering, instead of falling back to an older one. That is defensible (an older briefing names older findings), so I left it.
- On public pages, a creator_to_watch finding with no evidence posts is not checked against the creator's removal status. This is a stopgap until removal decisions exist.
- The homepage "[] when nothing qualifies" check is still conditional, because the shared database may hold other public standouts. The pure selection is unit-tested.

CHANGES NEEDED IN FILES I DO NOT OWN
- The builder's items 2, 3, 4 and 5 still stand (onboarding.ts: cap follows at 12 and do not overwrite business_context for add-topic text; limits: name the topic-additions bucket and add it to accountBucketNames; store.listFindings keyset; drain.deleteJobs jobIds).
- Item 1 (store.countFindingsByTopic, row cap) is confirmed, and my files no longer use it. The function should still be fixed (page it, or count per topic) for any other caller.
- tsc reports `src/app/(app)/today/actions.ts(17,63): Cannot find module './research'`. That file belongs to another layer and is in progress.

CHECKS RUN (real results)
- npx tsc --noEmit: no errors in my files. The only error is the one above, in a file I do not own.
- npx eslint on my 7 files: clean (exit 0).
- npx vitest run tests/unit/feed-order.test.ts: 22/22 passed, twice.
- npx vitest run --config vitest.integration.config.mts tests/integration/feed.test.ts: 20/20 passed, twice. Afterwards psql showed no leftover feed-* topics, cap findings, test users, live topics:* jobs or topics:add:* rate-limit rows.
