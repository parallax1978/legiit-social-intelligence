# Live validation of discovery

Run on 2026-12-11 against the real xAI Grok API with its native X search, using the application's own provider
operations and measurement code (`scripts/live/discovery.ts`). Round 1 reports (before the fixes) are in this
folder; round 2 reports (after the fixes) are in `after-fixes/`.

## Verdict

**Grok can reliably find genuinely high-performing, on-topic content, with accurate numbers.** The approach is
sound to build on. Round 1 found three weaknesses; all three are fixed and the fixes were confirmed live in
round 2.

A full research run with every safeguard (creator history of 20 posts, follower lookups, a confirming second
read of featured posts) costs **about $1.80 and four to five minutes**. The same run without the safeguards
costs about $0.85. All costs are the figures xAI itself reported for each request.

## Round 2: after the fixes (the current state)

One run each at standard depth: plan → 3 search angles → relevance → creator history (5 creators, 20 posts each)
→ classification → follower lookups → confirming re-read of the 8 featured posts.

| Industry | Posts retrieved | On-topic | Breakout | High performer | Emerging | Discussion | Proven examples (creators) | From accounts under 10K followers | Time | Measured cost |
|---|---|---|---|---|---|---|---|---|---|---|
| SEO | 35 | 33 (94%) | 5 | 5 | 3 | 20 | 10 (8) | 7 | 301 s | $1.80 |
| Fitness and strength training | 31 | 29 (94%) | 3 | 16 | 1 | 9 | 17 (15) | 9 | 227 s | $1.71 |
| Gaming | 44 | 41 (93%) | 2 | 13 | 6 | 20 | 10 (9) | 2 | 238 s | $1.91 |

All six automatic checks passed in all three runs: enough proven examples from enough different creators; no
proven example under 1K views; none without a view count; every Breakout rests on a reliable history of the
creator's own posts; most posts have view counts; at least one proven or emerging post from a smaller account.

Examples of what was found: an SEO post at 152K views from a creator whose usual post gets 1.8K; a fitness post
at 1.2M views from a creator whose usual post gets about 750; a fitness post at 208K views from an account with
145 followers; a gaming post at 3.4M views from a creator whose usual post gets 6K.

Where the money goes in one run (SEO, $1.80): searching $0.63, creator history $0.73 (about $0.15 per creator),
follower lookups $0.17 (about $0.03 per creator), confirming re-read $0.23 (about $0.03 per post), planning and
relevance $0.03.

### Hand check, round 2

42 posts (the top 14 of each run) were compared with X's own public post data. All 42 exist. Author matched on
41. Like counts were exact on 31 and within 4% on 10 recent posts whose numbers were still rising between the
two reads.
**The one post with a wrong author is the same post the confirming re-read had already removed** (reported as
@hridoyreh with 68 likes; on X it is by another account with 37 likes). The safeguard caught the only error in
the sample.

### What the fixes delivered

| Weakness in round 1 | Fix | Result in round 2 |
|---|---|---|
| Follower counts came back empty | Profile and history lookups no longer restrict the search tool to one account (that restriction silently disables Grok's profile lookup); the account is named in the query instead | Followers found for 25 of 29 creators looked up |
| "Breakout" almost never awarded (0–1 per run) | Creator history is read in two pages of 10 posts (10 per search is the tool's limit) | 2–5 Breakouts per run; 10 of 15 histories reliable |
| One post in 62 carried another post's id | Featured posts are read once more by id; a different author, or different text and different numbers, removes the post. The transcription instructions also forbid mixing posts | 24 featured posts re-read: 23 confirmed, 1 removed, and the removal was correct |

### Still open after round 2

1. **Creator history fails for some accounts.** Three histories came back with 19–20 posts but only 1–7 counted
   as comparable (@devsthetix, @fortnitefnlk, @xbox), and one came back empty (@musclemodehq). Their posts were
   therefore classed High performer, not Breakout: nothing was mislabelled, but the class is under-used.
   Likely cause, not yet confirmed: these accounts post many times a day, so their newest 20 posts are all
   younger than the 24-hour minimum age the rules require for a comparable post. Suggested fix: ask for the second
   page with an `until:` date one day back, and keep the timeline posts' dates in the report so the cause is
   visible.
2. **Follower lookups are one request per creator** (about three cents each). A single request that looks up
   several creators would be cheaper. Not built.
3. **The confirming re-read lives only in the test script.** It must become a step of the research engine
   (`docs/build/phase2/a1.md`), and posts that carry an X article need the rule used here: same author and
   either the same text or the same numbers, because a re-read returns the article body instead of the short text.
4. **Entrepreneurship and AI were not re-run after the fixes** (they passed in round 1). Re-run them once the
   engine exists.
5. **Dropped connections.** About 3 requests in 100 ended mid-answer. The script retries; the job queue must do
   the same.

## Round 1: before the fixes

Five questions, each run once at standard depth: plan → 3 search angles → relevance → creator history checks →
classification. 14-day window.

| Industry | Posts retrieved | On-topic | With a view count | Proven examples (creators) | Strongest finds (views) | Time | Measured cost |
|---|---|---|---|---|---|---|---|
| SEO | 22 | 20 (91%) | 100% | 8 (7) | 311K, 217K, 113K | 175 s | $0.81 |
| AI tools and agents | 34 | 28 (82%) | 100% | 11 (11) | 743K, 501K, 259K | 188 s | $0.96 |
| Fitness and strength training | 34 | 31 (91%) | 100% | 18 (18) | 1.5M, 910K, 617K | 217 s | $0.72 |
| Building in public (entrepreneurship) | 26 | 23 (88%) | 100% | 6 (6) | 126K, 80K, 75K | 188 s | $0.81 |
| Gaming | 42 | 36 (86%) | 100% | 14 (14) | 5.3M, 1M, 630K | 281 s | $0.98 |

$4.28 for the five runs. Hand check: 62 posts, all exist, like counts exact on 61, one wrong author (the mix-up
that led to the confirming re-read).

## What works (both rounds)

- **Relevance.** 82–94% of retrieved posts were on-topic before any filtering, and the relevance check set the
  rest aside. The planner wrote sensible look-alike exclusions on its own (for SEO: gardening seeds, people named
  Seo, Seoul; for AI agents: estate agents, secret agents; for fitness: AI model training, product-market fit).
- **Numbers.** Every post came back from search with views, likes, replies, reposts, quotes and bookmarks.
  The "missing numbers" re-read step was never needed.
- **Accuracy.** 104 posts hand-checked in total. All exist. Numbers matched X (exactly, or within a few percent
  on posts still gaining) on all but the two mixed-up posts.
- **Meaningful performance.** No post with trivial reach was classed as a proven example. The weakest proven
  example in round 1 had 17K views.
- **Lesser-known creators.** Many of the strongest finds come from accounts whose normal post gets a few hundred
  to a few thousand views, and in round 2 (where follower counts are known) 18 of 37 proven examples came from
  accounts under 10K followers.
- **Established accounts are not flattered.** A large account's post is compared with that account's own normal
  (for example @xbox, 26M followers, usual post about 705K views), not treated as exceptional.
- **Fresh posts.** Posts minutes to hours old that were already gaining traction were labelled Emerging, separate
  from proven examples.

## Facts about Grok's X tools (asked of the model directly, then confirmed by use)

- Four tools: keyword search, search by meaning, user search, fetch a post with its thread.
- Keyword and meaning search return **at most 10 posts per call, 3 by default**. Sort "Top" or "Latest".
- Keyword search accepts X's advanced operators, including `from:`, `since:`/`until:`, `max_id:`, `min_faves:`,
  `min_retweets:`, `min_replies:`, `filter:` and `within_time:`. Engagement thresholds are how strong posts are
  found cheaply.
- A post result shows: id, author name and handle, bio, time, likes, reposts, quotes, replies, bookmarks, views,
  media, text, and the quoted post with its own numbers. **It does not show the author's follower count.**
- User search shows: id, name, handle, bio, follower count, verification.
- **Restricting the search tool to named accounts (`allowed_x_handles`) silently disables user search.** Date
  limits do not.
- A post that carries an X article comes back from search with its short text and from a re-read with the
  article body: same id, author and numbers, different text.
- Billing seen: about half a cent per post read and one cent per profile read, plus model tokens. Every request
  reported its own cost.

## Total spent on validation

About $12.50 of xAI credit: round 1 and the tool probes about $5, one SEO trial of the fixes about $2, round 2
$5.42.

## How to repeat

```
NODE_USE_ENV_PROXY=1 XAI_API_KEY=xai-proxy-injected npx tsx --conditions=react-server \
  scripts/live/discovery.ts --niche seo,fitness,gaming --out docs/validation/after-fixes
```

Add `INTEL_FAKE_PROVIDER=1` and drop the key for a free offline rehearsal.

The hand check compared a sample of each run with X's public embed data (what any website receives when it
embeds a post). It was a one-off quality check and is not a data source of the product.
