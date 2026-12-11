# Background agents, findings and the Intelligence dashboard

The library grows on its own. Background agents research the subjects customers care about, and what
they establish becomes **findings**. The Intelligence dashboard is a personal view over findings.
Background research uses the same engine, the same ingestion gate and the same qualification rules as
customer research — there is one evidence system, not two.

## 1. Topics are demand-driven

Nobody maintains keyword or creator lists.

- A topic appears when a customer describes their interests (onboarding), researches something, or
  when a sweep discovers a neighbouring subject (`topic_relations`, `leads.related_topics`).
- `demand_score` rises with followers of the topic and recent research on it, and decays over time.
- The **Topic Explorer** promotes `candidate` topics to `active` (immediately when a customer follows
  one; up to `discovery.maxNewTopicsPerDay` discovered ones per day when they have evidence).
- Topic names are generic subject names ("Technical SEO"), never a customer's wording.
- `resolveTopic` de-duplicates by slug, alias and name similarity before creating anything.

## 2. The topic sweep

Background agents do not each run their own searches. The scheduler starts one **sweep** per due topic
and the research lenses share its evidence.

```
scheduler ─► sweep.start {topicId, lenses} ─► research run (origin 'agent', depth = policy.research.background)
          plan ─► search ─► evaluate ─► baseline ─► sweep.finish ─► lens.analyze × lenses ─► findings
```

- `topic_lens_state` records when each lens last covered each topic and when it is due again
  (`intel.agents.interval_minutes`). A sweep includes search angles only for lenses that are due.
- Pausing an agent removes its angles and its analysis from sweeps. "Pause all paid background
  research" holds every paid background job in the queue without losing it.
- A topic nobody cares about (`demand_score < background.minDemand`) is not swept.
- New customers: onboarding enqueues a priority sweep for each of their topics that has no fresh
  findings (at most three per customer; skipped when the topic was swept within `cache.libraryFreshHours`).

### Research lenses

| Agent (`intel.agents.key`) | Angles it adds to a sweep | Findings it writes |
|---|---|---|
| `standouts` — Standout Scout | strongest content; strong posts from smaller accounts | `standout_post` |
| `momentum` — Momentum Tracker | recent posts gaining traction; neighbouring vocabulary | `emerging_topic`, `trend` |
| `voices` — Audience Listener | questions, complaints, wishes | `audience_voice` |
| `debates` — Debate Monitor | contested opinions | `debate` |
| `creators` — Creator Profiler | consistent creators; baselines (`discovery.baselinesPerSweep`) | `creator_to_watch` |
| `patterns` — Pattern Analyst | none (studies proven posts already held) | `pattern` |
| `opportunities` — Opportunity Writer | none (builds on fresh findings) | `opportunity` |

Each lens analyser lives in `src/lib/agents/lenses/<key>.ts`:

```ts
export async function analyse(ctx: LensContext): Promise<FindingDraft[]>
// LensContext = { topic, runId, policy, evidence: EvidenceItem[] (sweep + recent library), now }
```

Rules shared by all lenses:

- A finding always carries its evidence (`finding_posts` + frozen `EvidenceItem`s in `body`).
- The model clusters and words things; **code counts and decides**: independent creators, evidence
  level (`signal` vs `demonstrated`), trend status (`classifyTrend`), minimum creators per pattern.
- `standout_post` requires a proven example. `audience_voice` and `debate` may use Discussion posts —
  they describe what people say, not what performs.
- Interpretation ("why it matters", "why it may work") is stored in its own field and labelled as such.

Per-lens rules (enforced in code after the model has worded things):

| Lens | Evidence it may use | A finding is written only when |
|---|---|---|
| `standouts` | proven examples in the window, at most 2 per creator | one finding per post (`post:<id>`); `demonstrated` when it is a Breakout on a reliable baseline or was confirmed on a second check |
| `momentum` | Emerging posts and young proven posts | `classifyTrend` says `emerging_signal` (→ `emerging_topic`) or `demonstrated_growth` (→ `trend`); `isolated` themes are dropped |
| `voices` | any on-topic post with real interactions, including Discussion | at least 2 different people say it |
| `debates` | on-topic posts drawing replies and quotes | at least 2 positions held by at least 2 different accounts |
| `creators` | creators with account-relative evidence on this subject | at least one Breakout, or two proven posts that are not "normal for this account"; a large account with ordinary results never qualifies |
| `patterns` | proven examples of the last 30 days with their post analysis | at least `sources.patternMinCreators` independent creators show it |
| `opportunities` | fresh findings plus proven and emerging posts | it cites at least one proven or emerging post and its hook passes the originality check |

### No repeats

`findings` is unique on `(kind, topic_id, novelty_key)`. `novelty_key` is the stable identity of the
idea (`post:<id>` for a standout, the handle for a creator, a word-order-independent theme key for
everything else). Because a model rarely words the same idea the same way twice, themes are also
matched by **shared evidence** (the same posts) and by **shared words** in the title
(`src/lib/feed/store.ts` → `upsertFinding`). Re-discovering something updates `last_confirmed_at`
and its evidence instead of creating a new item; an earned evidence level is never lowered; a
finding the operator hid stays hidden. Lenses also give the model the titles of current findings and
ask it to reuse a title when it means the same thing. Findings expire (`valid_until`): standouts 7 days, emerging subjects 5, trends 14, patterns
30, audience 14, debates 7, opportunities 10, creators 21.

## 3. System agents (`agent.tick`)

| Agent | Work |
|---|---|
| `refresher` — Metrics Refresher | Re-observes promising recent posts (emerging, young breakouts, watched creators, recently saved posts) so growth is measured from real observations. A second consistent observation upgrades evidence to "confirmed on a second check". |
| `explorer` — Topic Explorer | Promotes and links topics (see §1). |
| `briefings` — Daily Briefing Writer | For each recently active customer with new findings, writes the personal briefing (`daily_briefs`): what to know, what to create, tailored to their focus. No searching. |
| `digests` — Digest Mailer | Sends opted-in daily/weekly briefings and content alerts (at most `email.alertsPerDay`). Unpaid. |
| `housekeeping` | Expires findings, refreshes niche statistics and counters, decays demand, tidies queues and counters. Unpaid. |

## 4. The scheduler (`/api/cron/tick`, every minute)

1. Load the policy and the agent registry.
2. Enqueue `agent.tick` for each due system agent (deduplicated per agent).
3. Every `background.cycleMinutes`: choose up to `background.topicsPerCycle` active topics with a lens
   due, ordered by demand and staleness, within `background.maxConcurrentSweeps`; enqueue `sweep.start`.
4. Recover stalled research runs.
5. Kick the worker.

Nothing here spends money when `pauses.allPaidBackground` is on; the queue simply waits.

## 5. The Intelligence dashboard (`/today`)

The question it answers: **"What should I know and create today?"**

`getToday(actor): Promise<TodayView>` (`src/lib/feed/today.ts`) returns:

- the customer's topics, each `ready`, `researching` or `queued`;
- today's briefing (or the latest);
- findings for their topics, grouped: standouts, momentum, what keeps working, from the audience,
  ideas, creators to watch — ordered by score, freshness and whether they have been seen;
- `warmingUp` while first-time research for their topics is still running (the page then shows honest
  progress instead of empty boxes).

A customer with no topics sees what is strongest across the library, labelled as such, and a one-line
prompt to say what they care about. Dismissed findings stay dismissed. "New" means first shown to this
customer within the last day.

Consistency with research: both read the same library through the same rules. A research run on a
swept topic begins with library recall, so it always includes what the dashboard showed.

## 6. Public surfaces fed by findings

- Homepage examples: a small, cached selection of recent standout findings from public topics — real
  posts with their measured numbers. If there is nothing good enough, the section is not shown.
- Topic pages and creator pages are public only when `is_public` is set, which requires substance
  (enough qualified posts / a completed report). No thin pages.
