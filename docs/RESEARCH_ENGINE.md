# Research engine

The engine turns a question into evidence and a report. It is **not** "one Grok call and a summary":
it plans, searches from several angles, judges relevance independently, measures performance with the
shared qualification engine, checks whether the evidence is good enough, and tries again differently
when it is not. Every step is a durable job, so research survives closed tabs, restarts and retries.

Contracts (zod schemas) live in `src/lib/research/types.ts`. Evidence rules live in `src/lib/intel`.

## 1. Vocabulary

| Term | Meaning |
|---|---|
| Session | One conversation in the Research workspace (`research_sessions`). Private to its owner. |
| Message | A customer question or an assistant reply (`research_messages`): `question`, `report`, `answer`, `content`, `notice`. |
| Run | One investigation (`research_runs`). A session can contain several. Background sweeps are runs with `user_id = null`. |
| Brief | What the planner understood: objective, topic, relevance definition, window, wants (`BriefSchema`). |
| Angle | One distinct way of searching (`AngleSchema`). A run executes several per round (`run_searches`). |
| Evidence | Posts attached to a run (`run_posts`) with relevance to *this* question and a class snapshot. |
| Proven example | A Breakout, or a High performer that is not merely a big account's ordinary result (`isProvenExample`). |

## 2. Public functions (`src/lib/research/sessions.ts`)

```ts
startResearch(actor, input: { question: string; depth?: "quick"|"standard"|"deep"; sessionId?: string;
                              origin: "app"|"api"|"mcp"|"extension"; postUrl?: string })
  : Promise<{ sessionId: string; runId: string; messageId: string }>
postMessage(actor, sessionId, text): Promise<{ messageId: string }>      // follow-up: routed by a job
getSessionView(actor, sessionId): Promise<SessionView | null>            // messages + active run state
getRunView(actor, runId): Promise<RunView | null>                        // status, progress, stats, report
listSessions(actor, opts): Promise<{ items: SessionSummary[]; nextCursor: string | null }>
cancelRun(actor, runId) / renameSession / setSaved / archiveSession / deleteSession
```

`startResearch` checks, in order: confirmed email → `pauses.userResearch` → daily allowance
(`usage.researchPerDay`, `usage.deepResearchPerDay`, referral bonus) → `usage.maxConcurrentRunsPerUser`.
It stores a snapshot of the relevant policy on the run, so operator changes never alter a run mid-flight.
Errors are typed (`ResearchError` with a customer-safe message and a code such as `allowance_reached`).

## 2a. Shared state modules (read before touching the engine)

| Module | What it owns |
|---|---|
| `src/lib/research/runs.ts` | The run row, its search angles (`run_searches`), its evidence set (`run_posts`) and profiled creators (`run_creators`). Compare-and-set phase changes (`transition`), atomic totals and progress lines (`recordProgress`), `finishRun` / `failRun` / `cancelRunRow`. |
| `src/lib/research/context.ts` | JSON shapes: the policy snapshot frozen on a run (`RunPolicy`), strategy memory (`Strategy`), background `Mission`, conversation memory (`SessionContext`). |
| `src/lib/research/evidence.ts` | Loads a run's evidence with library data and assessments; builds aliased `EvidenceItem`s. |
| `src/lib/research/mission.ts` | `startMissionRun` — how background sweeps start a run. |
| `src/lib/research/views.ts`, `errors.ts` | Customer-facing view types and `ResearchError`. |

Rules of the state machine:

- A step proceeds only when the run is `running`, in the phase it expects and (where relevant) in the
  round named by its payload. Anything else means another job got there first or the run ended: exit quietly.
- Phase changes are made with `transition()` **before** the follow-up jobs are enqueued. If the process
  dies in between, the scheduler's recovery re-enqueues the right job for the phase the run is in.
- Totals written by jobs that finish at the same moment (cost, counters, progress lines) go through
  `recordProgress()`, which is atomic in the database. Never read-modify-write `stats`, `progress` or `cost_usd`.
- Qualification always uses the **live** operator rules (one qualification engine); everything else that
  shapes a run (depth, models, evidence targets, cache windows) comes from the snapshot on the run
  (`effectivePolicy(live, run.policy)`).
- Job dedupe keys: `run:<id>:plan`, `run:<id>:search:<searchId>`, `run:<id>:evaluate:<round>:<baselinesUsed>`,
  `run:<id>:baseline:<creatorId>`, `run:<id>:write`.

## 3. Phases and jobs

```
research.plan ──► research.search × N ──► research.evaluate ──┬─► research.baseline × M ─► research.evaluate (re-assess)
      ▲                                                       ├─► (refine) research.search × N … next round
      │                                                       └─► research.synthesize ─► notify
 follow-up needing new evidence
```

| Job | Payload | Work | Provider calls |
|---|---|---|---|
| `research.plan` | `{ runId }` | Brief + first-round angles; resolve the topic; recall the library; reuse equivalent searches | 1 (planner, no search) |
| `research.search` | `{ runId, searchId }` | One angle: live X search, validation, ingestion | 1 (search) |
| `research.evaluate` | `{ runId, round, reassess? }` | Relevance, missing numbers, qualification, tally, decision | relevance batches (no search) + 0–3 post re-reads |
| `research.baseline` | `{ runId, creatorId }` | A creator's recent posts → account baseline | 0–1 (search, cached) |
| `research.synthesize` | `{ runId }` | Post analysis, report, enforcement, save, notify | 1–3 (no search) |
| `research.followup` | `{ messageId }` | Route a follow-up: answer / new research / content | 1–2 (no search) |
| `content.generate` | `{ draftId }` | Original content from evidence | 1–2 (no search) |

Every handler: loads the run, exits quietly if it is cancelled or already past this step, records a
heartbeat, appends to the customer-facing progress timeline, and adds the measured cost to `cost_usd`.
Handlers are idempotent: phase changes are atomic compare-and-set updates on `research_runs`.

### 3.1 Plan

Input to the planner: the question, today's date, the previous brief and a short evidence summary when
the run continues a conversation, and a one-paragraph summary of the customer's focus (if they gave one).
The business context is used to interpret the question; it is never copied into shared rows.

Output (structured): `brief`, `angles` (at most `depth.firstRoundAngles`).

Planning rules given to the model:

- Angles must be **different in kind**, not paraphrases: strongest content, recent content gaining
  traction, strong posts from smaller accounts, audience questions and complaints, contested opinions,
  neighbouring vocabulary. Which intents are used depends on `brief.wants`.
- The relevance definition must name look-alike subjects to reject (the "SEO returned gardening posts"
  failure). Relevance is about what a post is *about*, never about hashtags or the author's bio.
- Queries may use X search operators (`min_faves:`, `-is:retweet`, `-is:reply`, `lang:`, `OR`).
  Engagement filters are encouraged for "strongest content" angles — billing is per post fetched.
- No creator lists are assumed. Named handles are used only when the customer named them.

Then, in code:

1. **Topic** — `resolveTopic(brief.topic)` matches an existing topic by slug, alias or name similarity,
   or creates a `candidate` topic with a generic subject name. Demand counters are bumped.
2. **Library recall** — posts already held for the topic inside the window (active, not "low reach")
   are attached as `run_posts (source = 'library')`. They are re-judged against this brief like any
   other post. This is what keeps the dashboard and research consistent: research always starts from
   what the background agents already found.
3. **Search reuse** — each angle gets a fingerprint (intent + normalised queries + dates + topic).
   A fingerprint seen within `cache.searchReuseHours` is not searched again; its posts are attached.
4. One `research.search` job per remaining angle.

### 3.2 Search

One provider request per angle: search model, `x_search` tool with the angle's dates and handle
filters, `max_turns = depth.maxTurnsPerSearch`, structured output:

```jsonc
{ "posts": [ { "url", "handle", "display_name", "text", "posted_at",
               "views", "likes", "replies", "reposts", "quotes", "bookmarks",   // null when not shown
               "author_followers", "post_type", "media_type", "language" } ],
  "leads": { "next_queries": [], "related_topics": [], "creators": [] },
  "notes": "what was and was not found" }
```

The instruction is to transcribe posts exactly as returned by the search tool, to use `null` for any
number the tool did not show, and never to fill gaps from memory.

Ingestion (`src/lib/corpus/ingest.ts`), in this order:

1. Discard the response if it did not complete, fetched nothing, or made no search call.
2. `validateCandidates` (ids, publish time from the id, citations, metric sanity, text cleaning).
3. `responseTrust` — a mostly-invalid response is discarded as a whole and logged.
4. `upsert_creators` → `upsert_posts` → `record_observations` (source `search`, with the provider call id).
5. Attach to the run, update the search ledger, write outcome counts back to the `provider_calls` row.

A failed angle does not fail the run; the strategist is told that it failed.

### 3.3 Evaluate

1. **Relevance** (bulk, no search, cheaper model). Posts are sent as aliases with text only; the model
   returns `{ alias, relevance 0–1, reason, off_topic_kind? }`. It never sees metrics, so popularity
   cannot buy relevance. Below `sources.minRelevance` → `role = 'rejected'`.
2. **Missing numbers** — a search often returns a post without its view count. Before anything is
   judged on reach, on-topic posts whose views are unknown are read again one by one (`fetchPosts`,
   stored as a new observation with source `thread`), best candidates first, at most
   `depth.metricChecks` per run. Ids already re-read are kept in `strategy.measured`, so retries and
   later rounds never pay twice. This step is best effort: if the re-read fails or still shows no
   numbers, the post simply stays unmeasured (it can support audience insights, never a claim of
   success) and the report says how many relevant posts had no visible numbers.
3. **Qualification** — `assessPosts(postIds, topicId)` loads each post's facts, its observations, the
   creator's latest baseline and the topic cohort, and calls `assessPost`. Results are stored on the
   post and snapshotted on `run_posts`.
   Roles on `run_posts`: `example` (Breakout, High performer, Emerging), `discussion`, `rejected`
   (`off_topic`, `low_reach`, `no_text`).
   Topic links (`post_topics`): a background sweep stores every judgement for its topic; customer
   research stores only on-topic posts and never the judge's wording (it could echo a private question).
4. **Tally** — `tallyEvidence` → `stats`. Per-round arrays in the strategy memory are recomputed from
   the evidence rows each time, so repeating the step gives the same result.
5. **Decision** — `evaluateSufficiency` (pure, unit-tested):

| Outcome | When | Next |
|---|---|---|
| Verify | promising posts lack a reliable account baseline and baseline budget remains | `research.baseline` for the best candidates (distinct creators, highest score first) |
| Sufficient | targets for the brief's mode are met | synthesize |
| Refine | not sufficient, rounds remain, collection ceiling not reached, last round was not barren twice | strategist → next round |
| Stop | nothing more to try | synthesize with honest limitations (`status = 'partial'`) |

Targets by mode (scaled ×0.5 quick, ×1 standard, ×1.5 deep):

| Mode | Sufficient when |
|---|---|
| discover_content, general, creator_scan | proven examples ≥ `sources.targetExamples` from ≥ `sources.targetIndependentCreators` creators |
| trend_scan | proven + emerging ≥ target, from ≥ `sources.trendMinCreators` creators |
| audience_voice | on-topic discussions ≥ 2 × target from ≥ 2 × creators target |
| post_investigation | the post was retrieved and its creator has a baseline (or cannot have one) |

Arbitrary post counts are never the goal: a run stops as soon as its targets are met and keeps going
(within its depth) while they are not.

### 3.4 Refine

The strategist (planner model) receives the strategy memory — for each angle: purpose, posts found,
on-topic share, proven/emerging counts, typical off-topic reasons, dominant creators, leads — plus the
gaps from `evaluateSufficiency`, and returns `{ diagnosis, angles, stop, stop_reason }`.

Typical moves it is told about: change vocabulary (the audience's own words, sub-topics from leads);
exclude accounts that dominated (`exclude_handles`); raise or drop engagement filters; shift or widen
the date window; switch between exact-phrase and by-meaning search; go after smaller accounts; follow
a promising creator. It may also conclude that the niche is simply quiet — then the report says so.

### 3.5 Baseline verification

`research.baseline` reuses a fresh, reliable baseline when one exists (`cache.baselineFreshDays`).
Otherwise it asks for the creator's most recent original posts in chronological order (not their best),
ingests them (source `timeline`), and recomputes the baseline from **all** comparable stored posts of
that creator (`computeBaseline`). The sample is stored with the baseline so the evaluated post can be
excluded exactly. Then the run re-assesses: a candidate becomes a Breakout, or is revealed as normal
for that account.

### 3.6 Synthesize

1. Evidence set: `rankEvidence` — proven examples first (at most `sources.maxExamplesPerCreator` per
   creator), then emerging, then the most informative discussions. Aliases `P1…Pn`.
2. `post_analysis` for examples and emerging posts (hook, format, angle …) — cached per post.
3. The writer receives the brief, the evidence (text, measured numbers, class, the engine's performance
   sentence, analysis), the tally and niche statistics, and must reference evidence by alias
   (the schema restricts references to the supplied aliases).
4. **Enforcement in code** — the model proposes, the code decides:
   - references to unknown aliases are removed; items left without evidence are dropped;
   - findings, patterns and opportunities must cite at least one example or emerging post
     (except in `audience_voice` mode); discussion-class posts can only support audience insights;
   - `independent_creators` is counted from the evidence; a pattern is `repeated` only with
     ≥ `sources.patternMinCreators` creators, otherwise `single_example`;
   - trend status comes from `classifyTrend` (`src/lib/intel/trend.ts`): `demonstrated_growth` needs
     ≥ `sources.trendMinCreators` creators **and** measured growth (several posts still gaining between
     timestamped observations, or more creators than at an earlier sweep); otherwise
     `emerging_signal` (≥ `sources.signalMinCreators`), otherwise the item is demoted;
   - `confidence` is set from the tally; limitations are added automatically (few proven examples,
     baselines unavailable, view counts not reported, searches are samples not complete counts);
   - **figures**: the writer is told not to quote numbers (the reader sees the measured numbers beside
     every referenced post). Any count, ratio or percentage that still appears in the text is checked
     against the evidence (`src/lib/research/figures.ts`); unsupported figures trigger one rewrite, and
     sentences that still carry them are removed. The same guard runs on follow-up answers, briefings,
     lens output and creator reports.
5. Save the report, quality and final status; write the assistant `report` message; refresh the
   session context (brief + evidence index + short summary) and title.
6. Notification: if the customer opted in and has not opened the result two minutes after completion,
   send the research-complete email.

### 3.7 Follow-ups

`research.followup` routes with the light model: **answer** from evidence already gathered (cheap,
`AnswerData` with validated references), **research** (a new run in the same session that inherits the
brief and builds on it — counts against the allowance), or **content** (creates a draft).
The session context keeps the conversation coherent without re-sending everything.

### 3.8 Content generation

`content.generate` writes original posts, threads, hooks, angles, video concepts, scripts, image
concepts or calendars for any platform, grounded in the session's evidence and tailored to the
customer's focus. `src/lib/intel/originality.ts` rejects drafts that reuse long word sequences from
the source posts; a rejected item is regenerated once, then dropped. Drafts carry frozen copies of
the evidence they cite.

## 4. Progress the customer sees

Plain language, updated by the jobs (`ProgressStep`):

1. Understanding your question — shows the objective and any assumptions
2. Checking what we already know — "23 relevant posts from earlier research"
3. Searching X from 3 angles — each angle's purpose with its own status
4. Reading 64 posts to check they are really about technical SEO — "41 on topic, 23 set aside"
5. Measuring performance — "3 breakouts, 9 high performers, 6 emerging"
6. Comparing with each creator's usual results — "5 creators profiled"
7. Looking again — the strategist's diagnosis in plain words
8. Writing your report

Keys (stable, so the interface can group and update lines): `understand`, `library`,
`search:<round>` (group header), `angle:<round>:<angleKey>` (one per angle, shown under its header),
`read:<round>`, `measure:<round>`, `verify:<round>`, `refine:<round>` (the diagnosis that leads into
that round), `write`. A line is updated in place when a step reports again.

## 5. Recovery

- The scheduler finds live runs with a stale heartbeat (4 minutes) and no live job, and re-enqueues
  the job for their current phase (safe: handlers are idempotent). A run that is still not finished
  long after it started (45 minutes for customer research, 90 for background) is closed: with
  on-topic evidence it goes straight to writing and ends `partial`; without, it ends `failed` with a
  customer-safe message.
- Non-recoverable provider errors (invalid request, rejected key, exhausted credits) are never retried.
  They fail the step, raise a system event for the operator, and — for billing errors — pause paid
  background work.
- Cancelling a run marks it `cancelled`; jobs for it exit at their next check.

## 6. What the engine never does

- Present a Discussion or Low-reach post as an example of success.
- Call something a Breakout without a reliable baseline that excludes the post.
- Report velocity from a single observation, or a trend from one creator.
- Treat a missing number as zero, or a retrieval time as a publication time.
- Copy a customer's question, brief or business context into shared tables.
