# Live validation of discovery

Run on 2026-12-11 against the real xAI Grok API with its native X search, using the application's own provider
operations and measurement code (`scripts/live/discovery.ts`). One report per industry is in this folder.

## Verdict

**Grok can reliably find genuinely high-performing, on-topic content, with accurate numbers, at about $0.85 and
three to five minutes per research run.** The approach is sound to build on. Three weaknesses showed up; each has a known
cause and a specific fix (below).

## What was measured

Five questions, each run once at standard depth: plan → 3 search angles → relevance → creator history checks →
classification. 14-day window.

| Industry | Posts retrieved | On-topic | With a view count | Proven examples (creators) | Strongest finds (views) | Time | Measured cost |
|---|---|---|---|---|---|---|---|
| SEO | 22 | 20 (91%) | 100% | 8 (7) | 311K, 217K, 113K | 175 s | $0.81 |
| AI tools and agents | 34 | 28 (82%) | 100% | 11 (11) | 743K, 501K, 259K | 188 s | $0.96 |
| Fitness and strength training | 34 | 31 (91%) | 100% | 18 (18) | 1.5M, 910K, 617K | 217 s | $0.72 |
| Building in public (entrepreneurship) | 26 | 23 (88%) | 100% | 6 (6) | 126K, 80K, 75K | 188 s | $0.81 |
| Gaming | 42 | 36 (86%) | 100% | 14 (14) | 5.3M, 1M, 630K | 281 s | $0.98 |

Costs are the figures xAI itself reported for each request, not estimates: $4.28 for the five runs. About half of
a run's cost is searching, a little under half is reading creators' own recent posts, and the rest is planning and
relevance checks. The whole validation, including one failed first attempt and the tool probes, cost about $5.

## What works

- **Relevance.** 82–91% of retrieved posts were on-topic before any filtering, and the relevance check set the
  rest aside. The planner wrote sensible look-alike exclusions on its own (for SEO: gardening seeds, people named
  Seo, Seoul; for AI agents: estate agents, secret agents; for fitness: AI model training, product-market fit).
- **Numbers.** Every post came back from search with views, likes, replies, reposts, quotes and bookmarks.
  The "missing numbers" re-read step was never needed.
- **Accuracy.** 62 posts were hand-checked against X's own public post data. All 62 exist. Like and reply counts
  matched X exactly on 61. Author matched on 61 (see weakness 3).
- **Meaningful performance.** No post with trivial reach was classed as a proven example. The weakest proven
  example in any run had 17K views.
- **Lesser-known creators.** Many of the strongest finds come from accounts whose normal post gets a few hundred
  to a few thousand views: a gaming post at 630K views from an account that usually gets 143; an SEO post at 311K
  from an account that usually gets about 700; a fitness post at 617K from an account that usually gets about 630.
- **Established accounts are not flattered.** Where a large account was checked (for example one with a normal
  of about 950K views per post), its posts are compared with its own normal, not treated as exceptional.
- **Fresh posts.** The gaming run surfaced posts minutes to hours old that were already gaining traction and
  labelled them Emerging, separate from proven examples.

## Weaknesses found, and the fix for each

1. **Follower counts came back empty.** Cause found and confirmed by direct test: when a search is restricted to
   one account (which our creator lookups did), Grok's profile lookup returns nothing. Without the restriction it
   returns the follower count (about one cent per profile). Fix: creator and profile lookups stop using that
   restriction and name the account in the query instead.
2. **"Breakout" was almost never awarded, even for obvious breakouts** (for example 435 times the creator's
   normal). Cause: one search returns at most 10 posts, so a creator's history came back with 7–10 posts, below
   the 8 comparable older posts the rules require once the post itself is excluded. Such posts were still shown
   as High performers with the comparison stated, so nothing was mislabelled, but the Breakout class was nearly
   empty. Fix: read 20 posts of history in two pages, and let a very large multiple count as a breakout on a
   shorter history with the history length stated.
3. **One post in 62 was attributed to the wrong author.** Grok attached one post's id to another post's text,
   author and numbers from the same result list. Our existing checks cannot see this, because both posts were
   genuinely returned. Fix: before a post is featured as a proven example, read it once more by its id and
   compare author and text; a mismatch removes it. Cost about three cents per featured post. This also earns the
   "confirmed on a second check" evidence label. The transcription instructions also now warn against mixing
   posts, in particular a post and the post it quotes.

## Facts about Grok's X tools (asked of the model directly, then confirmed by use)

- Four tools: keyword search, search by meaning, user search, fetch a post with its thread.
- Keyword and meaning search return **at most 10 posts per call, 3 by default**. Sort "Top" or "Latest".
- Keyword search accepts X's advanced operators, including `from:`, `since:`/`until:`, `max_id:`, `min_faves:`,
  `min_retweets:`, `min_replies:`, `filter:` and `within_time:`. Engagement thresholds are how strong posts are
  found cheaply.
- A post result shows: id, author name and handle, bio, time, likes, reposts, quotes, replies, bookmarks, views,
  media, text, and the quoted post with its own numbers. **It does not show the author's follower count.**
- User search shows: id, name, handle, bio, follower count, verification.
- Billing seen: about half a cent per post read and one cent per profile read, plus model tokens.

## How to repeat

```
NODE_USE_ENV_PROXY=1 XAI_API_KEY=xai-proxy-injected npx tsx --conditions=react-server \
  scripts/live/discovery.ts --niche seo,ai,entrepreneurship,fitness,gaming --out docs/validation
```

The hand check compared a sample of each run with X's public embed data (what any website receives when it
embeds a post). It was a one-off quality check and is not a data source of the product.
