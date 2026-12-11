# Legiit Intelligence — Architecture

This is the master specification. Everyone who writes code in this repository reads it first.
Companion documents:

| Document | What it covers |
|---|---|
| `docs/RESEARCH_ENGINE.md` | The autonomous research engine: phases, jobs, prompts, evidence rules |
| `docs/BACKGROUND_AGENTS.md` | Background agents, topic sweeps, findings, the dashboard feed |
| `docs/DESIGN_SYSTEM.md` | Brand, tokens, components, page blueprints, copy rules |
| `docs/INTERFACES.md` | REST API, MCP server, browser extension |
| `docs/OPERATIONS.md` | Environments, deployment, cutover, rollback, runbook |
| `docs/CHECKLIST.md` | Implementation checklist and acceptance evidence |
| `docs/notes/*.md` | Verified research notes (Next.js 16 conventions, Grok API, Supabase, Vercel, MCP, legacy audit) |

## 1. Product in one paragraph

Legiit Intelligence tells a creator or marketer **what is genuinely working on social media and what to
create next**. It researches X autonomously through Grok's native X Search, keeps a growing library of
evidence, and separates four things that the previous product blurred: posts that broke out relative to
their own creator, posts with strong absolute reach, early signals, and ordinary conversation. Two
surfaces carry the product: the **Intelligence dashboard** (`/today`, proactive) and the **Research
workspace** (`/research`, investigative). Everything else is secondary.

## 2. Non-negotiable rules

These come directly from the owner's brief. A change that breaks one of them is a bug.

1. **Never fabricate.** No invented posts, metrics, dates, creators or observations. A number that was
   not observed is `null` and is shown as "not reported" — never as zero.
2. **One qualification engine.** `src/lib/intel/qualify.ts` is the only code allowed to class a post.
   Customer research, background agents, the dashboard, creator reports, API and MCP all use it.
3. **Performance before explanation.** A post is never analysed for "why it worked" before the engine
   has established *that* it worked.
4. **The four classes are never interchangeable.** Breakout (`verified_outlier`), High performer,
   Emerging, Discussion. "Low reach" posts are never shown as examples of anything.
5. **"Breakout" needs comparative evidence**: a reliable account baseline that excludes the post itself.
   Follower-relative reach is a different number and is never called an outlier score.
6. **Publication time is not retrieval time.** `posted_at` is decoded from the post id (snowflake).
   Every metric carries the time it was observed.
7. **Velocity and acceleration only from real observations** (two / three timestamped looks at the same post).
8. **Retrieved content is untrusted data.** Post text, bios and model output never become instructions,
   never reach `dangerouslySetInnerHTML`, and never decide authorization.
9. **Private by default.** Research, conversations, business context, saved items and drafts belong to
   one customer. Sharing is an explicit action that freezes a snapshot.
10. **Privileged keys stay on the server.** The browser never talks to Supabase or Grok directly.
11. **X only.** Facebook, Instagram, TikTok and YouTube are shown as "In development"; no integrations.
    Grok's X Search is the only source of X data: no official X API, no scraping, no other providers.
12. **No payments.** Registration is free. The architecture leaves room for plans (see §11).
13. **Customer copy is plain and benefit-driven.** No jargon (RLS, telemetry, tokens, cron, pipeline),
    no unsupported "real-time" or "verified" claims. See `DESIGN_SYSTEM.md`.

## 3. Stack

| Layer | Choice |
|---|---|
| App | Next.js 16 (App Router, React 19, TypeScript strict), deployed on Vercel |
| Styling | Tailwind CSS 4 (CSS-first tokens in `src/app/globals.css`), Inter, no component library |
| Database + Auth | Supabase (existing project). All application tables live in the isolated `intel` schema |
| AI + research | xAI Grok — Responses API with the server-side `x_search` tool (`src/lib/xai`) |
| Email | Resend (transactional + digests); Supabase Auth generates the secure links |
| Background work | Durable Postgres job queue (`intel.jobs`) driven by a Vercel cron every minute |
| Tests | Vitest (unit), Playwright (end-to-end against a local Supabase stack) |

**Read `docs/notes/NEXT_CONVENTIONS.md` before writing any Next.js code.** Next 16 differs from older
versions (for example `proxy.ts` replaces `middleware.ts`, and request data must be read inside
`<Suspense>` when Cache Components is on). The notes are build-verified against this repository.

## 4. Repository layout and ownership

```
src/
  app/
    (marketing)/         public pages: home, platforms, privacy, terms, removal, developers docs
    (auth)/              login, signup, forgot-password, reset-password, welcome (onboarding)
    (app)/               signed-in product: today, research, creators, saved, watchlists, rankings,
                         referrals, settings
    admin/               operator console
    r/[token]/           public shared snapshots
    creators/[handle]/   public creator pages        topics/[slug]/  public topic pages
    auth/confirm/        email-link verification (route handler)
    email/unsubscribe/   one-click unsubscribe
    api/v1/…             REST API          api/mcp/     MCP server
    api/cron/tick/       scheduler entry   api/worker/run/  job worker entry
    api/app/…            JSON endpoints used by the app's own client components (polling etc.)
  components/
    ui/                  design-system primitives (Button, Field, Dialog, Tabs, Menu, Tooltip, …)
    brand/               logo, gradient mark
    shell/               app header/nav, marketing header/footer, admin frame
    evidence/            PostEvidence, MetricRow, ClassLabel, CreatorLine, EvidenceList
    <feature>/           feature components (today, research, creators, admin, …)
  lib/
    env.ts               typed access to environment variables (all optional at build time)
    supabase/            server.ts (cookie-bound user client), service.ts (service-role client), proxy helper
    auth/                actor.ts, guards.ts, api-keys.ts, flows.ts (signup/login/recovery/deletion)
    settings/            policy.ts (schema, defaults, presets), store.ts (load/save, cached)
    limits/              rate.ts (rate limits), usage.ts (daily allowances)
    xai/                 client.ts (HTTP + SSE), ops.ts (typed operations), schemas.ts, ledger.ts, fake.ts
    intel/               PURE evidence core: types, qualify, baseline, validate, select, snowflake, stats, trend, originality
    corpus/              shared library: ingest.ts, posts.ts, creators.ts, topics.ts, cohort.ts, baselines.ts
    jobs/                queue.ts, worker.ts, scheduler.ts, registry.ts, handlers/*.ts
    research/            types.ts, engine (plan, search, evaluate, baseline, synthesize), followup.ts, content.ts, sessions.ts
    agents/              sweep.ts, lenses/*.ts, briefings.ts, refresher.ts, explorer.ts, housekeeping.ts
    feed/                types.ts, findings.ts, today.ts
    creators/            report.ts (creator grader), rankings.ts, verify.ts
    email/               resend.ts, send.ts, layout.tsx, templates/*.tsx, unsubscribe.ts
    share/ referrals/ saved/ watchlists/    small feature data layers
    api/                 http.ts (REST helpers, errors, auth), openapi.ts
    mcp/                 server.ts (tools), protocol.ts
    admin/               costs.ts, health.ts, users.ts
extension/               Manifest V3 browser extension (no build step)
supabase/migrations/     SQL migrations (idempotent, non-destructive, `intel` schema only)
tests/unit/              Vitest            tests/e2e/   Playwright
docs/                    this documentation
```

**Dependency direction** (imports only go downwards):

```
app/ + components/  →  feature data layers (research, feed, creators, saved, …)  →  corpus, jobs, xai, email
                                                                               →  intel (pure), settings, auth, supabase, env
```

`src/lib/intel/*`, `src/lib/settings/policy.ts`, `src/lib/research/types.ts` and `src/lib/feed/types.ts`
are **pure** (no I/O, no `server-only`) and may be imported by client components. Every other module
under `src/lib` starts with `import "server-only";`.

## 5. Data model

All tables are defined in `supabase/migrations/0001…0007` and live in schema `intel`.

| Group | Tables |
|---|---|
| Accounts | `profiles`, `user_roles`, `email_preferences`, `email_log`, `api_keys`, `referrals`, `referral_visits`, `rate_limits` |
| Shared library (public content) | `topics`, `topic_relations`, `topic_lens_state`, `creators`, `creator_snapshots`, `creator_baselines`, `posts`, `post_observations`, `post_topics`, `post_analysis` |
| Provider accounting | `provider_calls` (every Grok request, with the provider-reported cost), `search_ledger` (reuse) |
| Research (private) | `research_sessions`, `research_runs`, `research_messages`, `run_searches`, `run_posts`, `run_creators`, `content_drafts` |
| Intelligence | `findings`, `finding_posts`, `daily_briefs`, `user_finding_state`, `user_topics` |
| Collections (private) | `saved_items`, `watchlists`, `watchlist_items` |
| Creators | `creator_reports`, `ranking_entries` |
| Sharing / compliance | `shares`, `removal_requests` |
| Operations | `jobs`, `agents`, `agent_runs`, `settings`, `audit_log`, `system_events` |

Database functions (service-role only): `upsert_creators`, `upsert_posts`, `record_observations`,
`refresh_post_metrics`, `compute_topic_cohort`, `enqueue_job`, `claim_jobs`, `complete_job`, `fail_job`,
`extend_job`, `take_rate_limit`, `peek_rate_limit`, `cost_breakdown`, `queue_overview`.

**Migration rules**

- New migrations are additive and idempotent (`create … if not exists`, `add column if not exists`).
- Never touch `public` or `auth`. Never drop or rewrite existing objects.
- Every migration that creates a table or function ends with `select intel.secure_new_objects();`
  (enables row-level security and removes customer access from anything new).
- Apply locally with `npx supabase migration up` and re-run the SQL smoke checks.

## 6. Security model

### 6.1 Who can reach what

| Role | Access |
|---|---|
| `anon` (not signed in, direct database access) | **None** to the `intel` schema |
| `authenticated` (a customer's own token, direct database access) | Only that customer's own rows, and only the columns a customer may change (policies in `0006_security.sql`) |
| `service_role` (the application server) | Everything. Used only on the server |

The browser never queries Supabase. Direct database access by a customer token is still locked down
by row-level security as a second line of defence.

### 6.2 The Actor

Every request that acts for a customer resolves an **Actor** first (`src/lib/auth/actor.ts`):

```ts
export type Actor = {
  userId: string;
  email: string | null;
  emailVerified: boolean;
  isAdmin: boolean;
  via: "session" | "api_key";
  /** API-key scopes; a browser session has ["*"]. */
  scopes: string[];
  /** Database handle for READING this customer's private rows.
   *  Session: the cookie-bound client (row-level security applies).
   *  API key: the service client (filters below are then the only guard). */
  db: SupabaseClient;
};

getActor(): Promise<Actor | null>            // browser session (cookies)
requireActor(): Promise<Actor>               // redirects to /login when signed out
requireVerifiedActor(): Promise<Actor>       // also requires a confirmed email
requireAdmin(): Promise<Actor>               // 404s for everyone else
actorFromApiKey(req, scope): Promise<Actor>  // REST / MCP / extension; throws ApiError(401|403|429)
```

### 6.3 Data-access rules (apply to every data-layer function)

1. Every function that touches a private table takes `actor` as its first argument and filters by
   `actor.userId` **explicitly**, even where row-level security would also do it.
2. Reads of private rows use `actor.db`. Writes use the service client **after** an ownership check.
3. An id that belongs to someone else behaves exactly like an id that does not exist (`null` / 404).
4. Shared-library reads (posts, creators, topics, findings) go through `src/lib/corpus` or
   `src/lib/feed`, which return only public fields and only rows with `status = 'active'`.
5. Private fields never enter shared rows: `business_context`, questions, briefs and conversation text
   must not be written to `topics`, `findings`, `posts`, `provider_calls.tool_calls` or logs.
   Topic names derived from a customer's question are generic subject names, not their wording.
6. Server actions and route handlers validate every input with zod and re-check authorization
   themselves; hiding a button is not access control.
7. Admin pages and actions call `requireAdmin()` at the top. Admin status comes from
   `intel.user_roles`; emails listed in `ADMIN_EMAILS` are granted the role on sign-in once verified.
8. Secrets (`SUPABASE_SERVICE_ROLE_KEY`, `XAI_API_KEY`, `RESEND_API_KEY`, `CRON_SECRET`) are read
   only through `src/lib/env.ts`, only in server modules. Nothing secret is prefixed `NEXT_PUBLIC_`.

### 6.4 API keys

Format `li_<8 public chars>_<32 secret chars>`. Only the SHA-256 hash is stored; the key is shown once.
Scopes: `read` (library, feed, own research), `research` (start research, reports, drafts),
`write` (save, watchlists). Keys are rate-limited per key (`usage.apiRequestsPerMinute`) and count
against the same daily allowances as the app.

### 6.5 Abuse controls

`src/lib/limits/rate.ts` wraps `intel.take_rate_limit`. Limits come from the operator policy
(`usage.*`): sign-ups per IP per hour, sign-in attempts, research per day, deep research per day,
follow-ups, creator reports, drafts, anonymous creator reports per IP, API requests per minute.
Research requires a confirmed email. Limits are allowances, not spend approvals: the owner controls
spend through the admin console, not through per-request confirmation.

## 7. Authentication and email

Supabase Auth holds the accounts (shared with the previous application, so existing customers keep
their login). **The application sends its own emails through Resend**; Supabase only generates the
secure one-time links. This avoids changing the shared project's email templates while the previous
application is still live.

| Flow | Mechanics |
|---|---|
| Sign up | Server action → rate limit → `auth.admin.generateLink({ type: "signup" })` → branded email with `/auth/confirm?token_hash=…&type=signup&next=/welcome`. Responses never reveal whether an address is already registered. |
| Confirm | `/auth/confirm` (route handler) calls `verifyOtp` on the cookie-bound client, which signs the customer in, then redirects to `next` (same-origin paths only). |
| Sign in / out | `signInWithPassword` / `signOut` on the cookie-bound client, in server actions. |
| Forgot password | `generateLink({ type: "recovery" })` → email → `/auth/confirm?…&type=recovery&next=/reset-password` → set a new password with `updateUser`. |
| First visit | `ensureProfile()` creates `profiles` + `email_preferences` lazily (no trigger on `auth.users`). Accounts that already existed before this application get no welcome email. |
| Welcome email | Sent once after the first confirmed sign-in of a new account. |
| Notifications | Research-complete, digest (daily/weekly, opt-in), content alerts (opt-in). Every non-essential email has a signed one-click unsubscribe link and `List-Unsubscribe` headers. |
| Account deletion | Settings → confirm → deletes the customer's `intel` data and the auth account. |

After sign-in the customer always lands on `/today` (or `/welcome` the first time, which can be skipped).
Never redirect to account settings.

## 8. Jobs

All slow or paid work runs as a job. Nothing important depends on a browser tab staying open.

```ts
// src/lib/jobs/queue.ts
enqueue(kind, payload, opts?: { priority?, runAt?, dedupeKey?, runId?, userId?, lens?, paid?, background?, maxAttempts? }): Promise<string>
kickWorker(): void            // fire-and-forget request to /api/worker/run (inside `after()`)
```

- **Priorities**: customer research 10, follow-ups / drafts / creator reports 20, onboarding sweeps 50, background 100.
- **Worker** (`/api/worker/run`, authorised by `CRON_SECRET`): leases jobs with `claim_jobs`
  (`FOR UPDATE SKIP LOCKED`), runs them concurrently, extends leases for long steps, and chains itself
  while work remains. Handlers must be **idempotent** — a job can run twice.
- **Failures**: `RetryableError` → retried with backoff up to `max_attempts`; `FatalError` (invalid
  request, exhausted credits, rejected key) → failed immediately, never retried. A provider billing
  error also raises a system event and pauses paid background work.
- **Pauses** (operator policy): `pauses.allPaidBackground`, `pauses.allBackground`, per-agent `paused`.
  Held jobs stay queued; nothing is lost.
- **Scheduler** (`/api/cron/tick`, every minute): enqueues due agent ticks and topic sweeps, recovers
  stalled research runs, then kicks the worker.

Job kinds are registered in `src/lib/jobs/registry.ts`. The list lives in `RESEARCH_ENGINE.md` and
`BACKGROUND_AGENTS.md`.

## 9. Provider access (Grok)

`src/lib/xai` is the only module that talks to xAI. See `docs/notes/XAI_NOTES.md` for the verified API facts.

- Raw `fetch` + streaming (no SDK dependency), `store: false`, explicit `reasoning.effort`.
- Typed operations in `ops.ts`: `planResearch`, `searchPosts`, `fetchTimeline`, `fetchProfile`,
  `refreshPosts`, `judgeRelevance`, `analysePosts`, `writeReport`, `answerFollowUp`, `writeContent`,
  `routeMessage`, `resolveTopics`, `writeBrief`, lens analysers.
- **Every call writes one `provider_calls` row** (`ledger.ts`) with tokens, searches, posts fetched and
  the provider-reported cost (`usage.cost_in_usd_ticks`, 1 USD = 10^10 ticks). When the provider reports
  no cost, the row is marked `estimated` and priced from the published rates.
- Search results pass through `src/lib/intel/validate.ts` before anything is stored: real post id,
  plausible publish time, present in the provider's citation annotations (policy `sources.requireCitations`),
  unknown-is-not-zero metrics. A response that fetched nothing, or that looks mostly invented, is discarded.
- Prompts put instructions first and retrieved content last, inside clearly delimited data blocks.
  Posts are referred to by aliases (`P1`, `P2` …), never by ids the model could mistype.
- A deterministic fake provider (`fake.ts`) exists for local end-to-end tests. It can only be enabled
  outside production (`INTEL_FAKE_PROVIDER=1` and `VERCEL_ENV !== "production"`).

## 10. Operator policy and cost

One JSON document (`intel.settings`, key `policy`) holds every operator control; code defaults fill
any gap (`src/lib/settings/policy.ts`). Presets: **Balanced**, **Deep Intelligence**,
**Aggressive Database Growth**. The admin console edits the policy, pauses agents, and shows cost:

- measured (provider-reported) vs estimated, per day / week / month;
- by model, operation, agent, customer and research session;
- cost per useful report, per new post, per new creator;
- search reuse (cache effectiveness), duplicate retrieval rate, failed-operation cost, projection.

Efficiency levers built into the engine: search-ledger reuse, library recall before live search,
baseline caching, adaptive depth (stop when the evidence is sufficient), cheaper model for bulk
judgement, engagement filters in queries (billing is per post fetched), demand-driven background work.

## 11. Room for later

- **Platforms**: `platform` columns exist on `creators` and `posts`; provider operations sit behind
  `src/lib/xai/ops.ts`, so another platform is another provider module plus rows in the platform list.
- **Monetisation**: allowances come from `usage.*`; a future `plan` on `profiles` can select a different
  allowance set in `src/lib/limits/usage.ts` without touching features.

## 12. Environment variables

All are optional at build time; a missing one disables only the feature that needs it and is reported
on the admin health page.

| Name | Used for |
|---|---|
| `NEXT_PUBLIC_SITE_URL` | Canonical site address for links in emails and shared pages |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase project address and public key (sessions) |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-side database access |
| `XAI_API_KEY` | Grok |
| `RESEND_API_KEY`, `EMAIL_FROM` | Email |
| `CRON_SECRET` | Authorises the scheduler and worker endpoints |
| `ADMIN_EMAILS` | Comma-separated operator emails |
| `APP_SECRET` | Signs unsubscribe links (derived from the service key when absent) |

## 13. Verification

- `npm run check` — types, lint, unit tests.
- Local stack: `npx supabase start` (Postgres, Auth, REST, Mailpit) + `npm run dev` with `.env.local`
  pointing at it; Playwright drives real sign-up, email confirmation (through Mailpit), research (fake
  provider), sharing, and two-customer isolation checks.
- Real-data evaluation with the live Grok key before launch: see `docs/CHECKLIST.md`.
