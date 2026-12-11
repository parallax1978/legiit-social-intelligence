
YOUR TASK: build the DATA behind the Intelligence dashboard and the public pages — the read models that answer "What should I know and create today?" for one customer, the customer's topic list and onboarding hand-off, per-customer state on findings (seen, dismissed), and the public selections (homepage examples, public topic pages, the feed listing used by the REST API and MCP server). No pages or components: another phase renders what you return.

READ ALSO, IN FULL: docs/BACKGROUND_AGENTS.md (§1, §5, §6 are your specification), docs/INTERFACES.md, docs/notes/LEGACY_AUDIT.md §7 (the previous application's feed and research disagreed and its pages were thin — rules for you). Source: src/lib/feed/types.ts (TodayView, Finding, DailyBriefContent — FIXED), src/lib/feed/store.ts (listFindings, getFindings, getFinding, countFindingsByTopic, rowToFinding), src/lib/feed/substance.ts; src/lib/research/evidence.ts (loadTopicEvidence, pickEvidence, buildEvidenceItems); src/lib/corpus (listUserTopics, followTopic, unfollowTopic, resolveTopic, identifyingReference, cleanTopicName, getTopic, getTopicBySlug, listTopics, bumpDemand); src/lib/agents/requests.ts (requestSweep); src/lib/auth/actor.ts and profile.ts; src/lib/limits (takeLimit, buckets, hashForBucket); src/lib/jobs/queue.ts + types.ts; supabase/migrations/0002_corpus.sql (topics, topic_relations, user_topics), 0003_research.sql (research_runs — to see live background runs per topic), 0004_intelligence.sql (findings, daily_briefs, user_finding_state, saved_items).

YOUR FILES
- src/lib/feed/today.ts, state.ts, topics.ts, public.ts, listing.ts
- tests/unit/feed-order.test.ts, tests/integration/feed.test.ts

A. today.ts
- export async function getToday(actor: Actor, opts?: { now?: Date }): Promise<TodayView>
  · topics: listUserTopics(actor.userId) → each { id, slug, name, status }: "ready" when the topic has current findings (countFindingsByTopic); "researching" when a background run for it is live (research_runs with origin 'agent', mission topic_id = the topic, status queued/running); otherwise "queued".
  · brief: the customer's ready daily_briefs row for today's UTC date, else the latest ready one from the last 2 days, else null. Validate content with DailyBriefContentSchema; drop `know`/`create` references to findings that no longer exist or that the customer dismissed. (Requesting a new briefing is NOT done here — the page does that with another module.)
  · findings: listFindings for the customer's topic ids (limit 150), minus dismissed ones; attach `seen` and `saved` (user_finding_state, saved_items kind 'finding'); split into the six groups of TodayView (standouts; momentum = emerging_topic + trend; patterns; voices = audience_voice + debate; opportunities; creators). Order inside a group with a pure, unit-tested function: unseen before seen; then score weighted by freshness (full weight for the first 24 hours after last_confirmed_at, decaying to half by the kind's validity period); ties by last_confirmed_at. Caps per group: 6, 6, 5, 6, 5, 4. Variety rule: within one group at most 2 items per topic until every topic with items is represented, and at most 2 standouts by the same creator.
  · "New" means first shown to this customer within the last day: `seen` is false while user_finding_state.seen_at is null or younger than 24 hours.
  · warmingUp: the customer follows at least one topic, no topic is "ready", and at least one is "researching" or "queued".
  · No topics at all: return the strongest current findings across the library (listFindings without topic filter, by score), same grouping and caps, topics: [] — the page labels this as "popular right now".
  · freshAsOf: the newest lastConfirmedAt among what is returned, or null.
  · Consistency rule: this function NEVER re-ranks posts or re-classifies anything. Findings carry frozen evidence written under the one qualification engine; you only select and order findings.
- Private reads (user_topics, daily_briefs, user_finding_state, saved_items) go through actor.db and are filtered by actor.userId.

B. state.ts
- markSeen(actor, findingIds: string[], opts?): upsert seen_at = now only where it is null (never move it); at most 100 ids per call; ignore ids that are not current findings.
- dismissFinding(actor, findingId, opts?) / restoreFinding(actor, findingId): dismissed findings stay dismissed until restored.
- touchLastSeen(actor, opts?): set profiles.last_seen_at = now only when it is null or older than 1 hour (one cheap conditional update).

C. topics.ts — the customer's subjects (demand-driven: nobody maintains lists)
- listMyTopics(actor, opts?): followed topics with status (as in getToday), finding counts, and how they were added.
- addTopic(actor, text, opts?): a short subject (≤ 6 words, ≤ 60 chars, passes identifyingReference/cleanTopicName) is resolved directly with resolveTopic({ … origin "user_demand" }, { activate: true }) and followed (source "manual"); then requestSweep(topicId, "onboarding") so the dashboard fills. Longer free text is handed to the onboarding job instead: enqueue topics.resolve { userId, text } (dedupeKey `topics:<userId>`, PRIORITY.onboarding, userId). Limits: at most 12 followed topics per customer; at most 10 additions per day per customer (takeLimit). Errors are customer-safe ("That looks like a name or a link — describe a subject instead, for example 'email marketing for online shops'.").
- removeTopic(actor, topicId): unfollowTopic. suggestTopics(actor, opts?): up to 8 active topics related to the ones they follow (topic_relations) or, with none, the most-followed active topics — never candidates, never topics they already follow.
- submitInterests(actor, text, opts?): onboarding answer (3–1500 chars) → enqueue topics.resolve as above; returns { queued: true }. skipOnboarding(actor): set profiles.onboarding_status 'skipped' unless it is already 'completed' (use the profile module if it offers this; otherwise one conditional update on the customer's own row). The customer's words are private: they go only into the job payload and the profile — never into a topic, an event or a log line.

D. public.ts — public, signed-out surfaces (no Actor; never returns anything private)
- getHomepageExamples(opts?: { now?: Date; limit?: number }): Promise<Finding[]> — recent standout findings from PUBLIC topics whose evidence post passes standoutIsHomepageWorthy (src/lib/feed/substance.ts); at most 6, at most 1 per creator and 2 per topic; newest strong ones first. Returns [] when nothing is good enough (the page then hides the section — never pad with weak posts, never invent).
- getPublicTopic(slug, opts?): null unless the topic exists, is active and is_public. Returns { topic: { id, slug, name, description }, findings grouped like TodayView (caps as above), examples: EvidenceItem[] (up to 12 proven examples of the last 30 days via loadTopicEvidence + pickEvidence, at most 2 per creator), related: public topics linked to it, stats: { postsMeasured, creators, updatedAt } (measured counts only) }.
- listPublicTopics(opts: { limit?: number; cursor?: string | null }): for the topic directory and the sitemap (name, slug, short description, finding count, updatedAt), only is_public topics, keyset pagination.

E. listing.ts — for the REST API and MCP server
- listFeed(actor, filter: { topicId?: string; kinds?: FindingKind[]; since?: Date; limit?: number; cursor?: string | null }, opts?): findings for the customer's topics (or one topic: it must be followed by the customer or public — otherwise it behaves as not found), newest/strongest first, keyset pagination, with `seen`/`saved`. getFeedItem(actor, findingId): one finding under the same visibility rule.

TESTS
- Unit: the ordering/variety function (unseen first, freshness decay, per-topic and per-creator variety, caps).
- Integration (tests/integration/feed.test.ts): fixtures built directly (unique topics, findings through upsertFinding, test accounts via the local auth admin API with emails it-<random>@example.test — delete them afterwards; Actors use db: svc()). Cover at least:
  1. getToday groups and caps correctly; statuses ready / researching / queued; warmingUp true only in the documented case; no-topics fallback.
  2. seen / dismiss / restore: dismissed findings never come back; "new" for 24 hours; markSeen never moves seen_at.
  3. Brief: today's brief returned; references to dismissed or expired findings are dropped; customer B never receives customer A's brief.
  4. Isolation: A's topics, state and saved flags never appear for B; listFeed for a topic B does not follow and that is not public → not found.
  5. addTopic: short subject followed + one sweep requested (job present, deduplicated on repeat); identifying text refused; the 12-topic limit; free text → topics.resolve job with the text ONLY in its payload (marker string absent from topics and system_events).
  6. Public: getHomepageExamples returns only homepage-worthy standouts from public topics and [] otherwise; getPublicTopic is null for non-public topics and never includes private fields.
  Clean up your jobs with deleteJobs from tests/support/drain.ts.
