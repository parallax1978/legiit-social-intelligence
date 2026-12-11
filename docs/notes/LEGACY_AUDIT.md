# LEGACY_AUDIT: previous application (`legiit-intelligence`) and the shared infrastructure

Audited 2026-12-11 from a read-only clone at `/home/user/parallax1978/legiit-intelligence` (shallow clone, single commit
`697a2bc`, 181 tracked files, clean tree). Stack: Next.js 15 App Router on Vercel, `@supabase/ssr` ^0.6.1,
`@supabase/supabase-js` ^2.49.4, `resend` ^4.5.1, `zod` ^3.24.4 (`package.json:18-28`).

- All `path:line` citations are relative to the old repo root unless a path starts with `docs/notes/` or `docs/ARCHITECTURE.md` (this repo).
- Migrations are cited as `0001:333` = `supabase/migrations/0001_initial_schema.sql` line 333 (0002 = `_rls_and_functions`, 0003 = `_seed_platforms_topics_flags`,
  0004 = `_cron_and_views`, 0005 = `_xai_grok_provider`, 0006 = `_xai_grok_architecture`, 0007 = `_autonomous_intelligence_engine`,
  0008 = `_cost_intelligence_and_caching`, 0009 = `_private_research_sessions`).
- Short file names after a first full citation: `engine.ts` = `src/lib/intelligence/engine.ts`, `agents.ts` = `src/lib/intelligence/agents.ts`,
  `performance.ts` = `src/lib/intelligence/performance.ts`, `worker.ts` = `src/lib/jobs/worker.ts`, `scheduler.ts` = `src/lib/discovery/scheduler.ts`,
  `pipeline.ts` = `src/lib/ingestion/pipeline.ts`, `filters.ts` = `src/lib/search/filters.ts`, `client.ts` = `src/lib/providers/xai-grok/client.ts`
  (in section 1.1 it is the Supabase client named in the row above), `route.ts` = the route named in the same row or sentence.
- No credentials were used, requested or read. No authenticated call was made to Supabase, Vercel, xAI or Resend. Nothing in the old repo was modified.
- Evidence tags: **[code]** read in the old repo; **[old-doc]** stated in the old repo's `docs/` (dated 2026-12-09, not re-measured);
  **[live]** one unauthenticated GET on 2026-12-11 (section 0.1); **[docs]** vendor documentation fetched 2026-12-11 (section 10);
  **[inference]** derived, not directly observed; **UNVERIFIED** cannot be checked without the live project (collected in section 9).

---

## 0. Read first

### 0.1 Live state of the old app (public endpoint, no credentials)

`GET https://legiit-intelligence.vercel.app/api/health` is public and unauthenticated (`src/app/api/health/route.ts:7-49`).
Observed 2026-12-11T08:21:12Z, HTTP 200 **[live]**:

```json
{"status":"ok","provider":"xai_grok","model":"grok-4.20-0309-non-reasoning","databaseReachable":true,
 "collection":{"active":true,"emergencyStop":false,"rightsVerified":true,"envEnabled":true},
 "integrations":{"supabaseConfigured":true,"xaiGrokConfigured":true,"dataProviderConfigured":true,"aiConfigured":true,
                 "emailConfigured":false,"cronConfigured":true},
 "coverage":{"activePosts":730,"activeCreators":572,"postsLast24h":0,"lastPostIngestedAt":"2026-12-09T16:32:03.487741+00:00"}}
```

What it means:

| Field | Source | Reading |
|---|---|---|
| `collection.active: true` | `src/lib/search/filters.ts:170` = env flag AND `collection_enabled` AND NOT `emergency_stop` AND `rights_verified` | **All four switches are open. The old crons can call xAI right now.** The gate's two other conditions (xAI key and service-role client configured, 3.2) are also met according to `integrations`. |
| `emailConfigured: false` | `src/lib/env.ts:107` = `EMAIL_API_KEY && EMAIL_FROM`; `EMAIL_FROM` has a code default | **`EMAIL_API_KEY` is not set in the old Vercel project. The old app cannot send through Resend.** Matches `docs/CHECKLIST.md:36` ("optional ... if you add `EMAIL_API_KEY` in Vercel later"). |
| `cronConfigured: true` | `src/lib/env.ts:109` | `CRON_SECRET` is set and at least 16 characters. |
| `model` | `src/lib/env.ts:112` | `XAI_MODEL` unset or equal to the default. |
| `activePosts 730`, `activeCreators 572` | RPC `get_index_coverage_summary()` (0004:18-19) | Old docs recorded 678 / 529 on 2026-12-09 (`docs/LIVE_ACCEPTANCE_RESULTS.md:9`). |
| `postsLast24h: 0` | counts by `published_at` (0004:20) | No indexed post was published in the last 24 h. |
| `lastPostIngestedAt` | `max(posts.created_at)` (0004:22) | **No new post row for about 40 hours while the crons keep firing.** Cause UNVERIFIED (strict qualification, exhausted xAI credit, or interval skips). Measure with the SQL in 3.8 before deciding anything. |

### 0.2 Facts that constrain the new app

1. **A trigger on `auth.users` runs for every account either app creates.** `on_auth_user_created` -> `public.handle_new_user()`
   (0002:51-101) inserts `public.user_profiles` and consumes the metadata keys `referral_code` and `display_name`. A failure inside it
   fails sign-up for both apps. Details and rules in 2.5.
2. **The old app hard-deletes the shared identity** (`src/app/api/account/delete/route.ts:27`, `auth.admin.deleteUser`). Any `intel`
   foreign key to `auth.users` that is not `CASCADE`/`SET NULL` turns that into a 500 for old-app users; a `CASCADE` key silently
   removes the customer's new-app data.
3. **The old app signs out globally** (`src/components/account/account-dashboard.tsx:64`, `signOut()` with the default scope), which
   revokes the same person's session in the new app.
4. **`CRON_SECRET` is more than a cron secret in the old app.** The same bearer value bypasses quotas and unlocks search overrides on
   two public, money-spending routes (1.4). The new deployment needs its own, different value.
5. **Old and new migration files share version numbers.** Old: `0001_...` to `0009_...`; this repo: `0001_core.sql` to
   `0008_run_helpers.sql`. If the old files were recorded in `supabase_migrations.schema_migrations`, the CLI will treat the new files
   as already applied or report a history mismatch (2.10).
6. **The whole public post index is readable with the anon key**, independent of the old app's own `public_redistribution_enabled`
   gate (2.6). The anon key is project-wide, so the new app inherits that exposure of `public.*`.
7. **Whether migration 0009 is applied is UNVERIFIED.** If it is not, four `SECURITY DEFINER` RPCs (queue leasing, quota, tombstones)
   are callable by `anon`, and research sessions are publicly readable (2.3, 2.6).
8. **Pausing through settings rows does not queue work for later: gate-blocked jobs are dead-lettered** (`src/lib/jobs/worker.ts:121-154`).
9. **Eleven of the twelve seeded feature flags change nothing: no code reads their value.** Toggling `mcp_enabled`,
   `rest_api_enabled` or `ai_research_enabled` does nothing (2.7).
10. **Supabase Auth, not Resend, sends the old app's confirmation and recovery emails**, using project templates that depend on
    `{{ .RedirectTo }}` (4.2). Changing Site URL, the redirect allow-list or the templates breaks the old app (4.4).
11. **Legacy research data is a small, model-transcribed sample**: about 730 posts from about 572 creators, roughly one metric
    snapshot per post, follower counts mostly unknown (6). Treat it as leads, not as measurements.
12. **The old runbook is partly stale** (wrong settings key, wrong cron cadence, claims about a cache the engine no longer uses); the
    code citations in this file win over `docs/RUNBOOK.md`.
13. **Old deployments keep the secrets they were built with, and can stay reachable.** "A deployment captures `CRON_SECRET` from
    your project settings when it builds, and keeps that copy for its lifetime" **[docs]**; other variables are likewise applied at
    deployment creation (`docs/notes/VERCEL_NOTES.md` 4.7). Each deployment has a generated URL that "is publicly accessible by
    default" **[docs]** unless Deployment Protection covers it, and a production domain left on the old project stays public even
    under Standard Protection (`docs/notes/VERCEL_NOTES.md` 4.12). Moving the main domain, promoting a new deployment or editing
    project environment variables therefore does not by itself stop an old deployment from calling xAI. What does: the database
    levers in 3.6 (gated paths only), revoking the xAI key at xAI, pausing the old Vercel project, or deleting or protecting its
    deployments (3.7, 8.5). The old project's protection setting is UNVERIFIED.

---

## 1. Environment variables the old app reads (names only)

`src/lib/env.ts:3-20` defines one zod schema. Every variable is optional with a default; on a parse failure the app silently
falls back to all-empty values (`src/lib/env.ts:28-45`), so a malformed URL disables everything without an error.

### 1.1 Runtime variables

| Name | Read at | Required for | Holds |
|---|---|---|---|
| `NEXT_PUBLIC_APP_URL` | `src/lib/env.ts:4`, `getAppUrl()` `67-76` | Links in emails, metadata, sitemap | Site origin. Fallback `https://$VERCEL_URL`, then `http://localhost:3000`. Used at `src/app/layout.tsx:22`, `src/app/robots.ts:11`, `src/app/sitemap.ts:5`, `src/app/developers/page.tsx:14`, `src/app/referrals/page.tsx:18`, `src/lib/email/mailer.ts:32,102`. |
| `VERCEL_URL` | `src/lib/env.ts:72-73` | Fallback only | Vercel system variable (deployment host). |
| `NEXT_PUBLIC_SUPABASE_URL` | `src/lib/env.ts:5`; `src/lib/supabase/client.ts:9`; `src/lib/supabase/server.ts:9,15,46,51` | Everything | Supabase project URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `src/lib/env.ts:6`; `client.ts:10`; `server.ts:9,16` | Browser auth, cookie-bound server client | Project anon key (shipped to browsers). |
| `SUPABASE_SERVICE_ROLE_KEY` | `src/lib/env.ts:7`; `server.ts:46,52` | Nearly all server reads and writes | Service-role key. |
| `XAI_API_KEY` | `src/lib/env.ts:8`, `getResolvedXaiApiKey()` `54-65` | All Grok calls | xAI API key; counted as configured when length >= 15 (`env.ts:95`). |
| `X_BEARER_TOKEN` | `src/lib/env.ts:60-63`; `scripts/x-smoke-test.ts:17` | Nothing in production | Legacy fallback, honoured only if the value starts with `xai-`. Not in `.env.example`. |
| `XAI_MODEL` | `src/lib/env.ts:9` | Optional | Model id; default `grok-4.20-0309-non-reasoning`. |
| `XAI_SYNTHESIS_MODEL` | `src/lib/intelligence/model-router.ts:44` | Optional | Override for synthesis calls. Not in `.env.example`. |
| `CRON_SECRET` | `src/lib/env.ts:11`; `src/lib/auth/session.ts:61-67` | Cron routes; see 1.4 | Shared bearer secret. |
| `COLLECTION_ENABLED` | `src/lib/env.ts:14-18`; `src/lib/ingestion/pipeline.ts:33` | Any live X retrieval | Literal `true` enables; anything else is false. One of the six gate conditions (3.2). |
| `ADMIN_EMAILS` | `src/lib/env.ts:19`, `getAdminEmailAllowlist()` `116-123` | Admin access, ops emails | Comma-separated emails, lower-cased. |
| `EMAIL_API_KEY` | `src/lib/env.ts:12`; `src/lib/email/mailer.ts:7-11` | Digest and ops emails only | Resend API key. **Unset in production [live].** |
| `EMAIL_FROM` | `src/lib/env.ts:13` | Same | From address. Code default is `alerts@legiitintelligence.com` (a source literal, not a configured value). |
| `TOKEN_ENCRYPTION_KEY` | `src/lib/env.ts:10`; `src/lib/crypto/tokens.ts:7-12` | Nothing in production | AES-256-GCM key material (>= 32 chars). `encryptSecret`/`decryptSecret` are referenced only by tests; no route calls them. Effectively dead. |
| `NODE_ENV` | `src/app/api/intelligence/research/route.ts:131` | Cookie `secure` flag | Standard. |

`.env.example` lists exactly: `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
`SUPABASE_SERVICE_ROLE_KEY`, `XAI_API_KEY`, `XAI_MODEL`, `TOKEN_ENCRYPTION_KEY`, `CRON_SECRET`, `COLLECTION_ENABLED`, `ADMIN_EMAILS`,
`EMAIL_API_KEY`, `EMAIL_FROM` (`.env.example:5-27`). `.github/workflows/ci.yml:41,51` sets `SOCIAL_DATA_PROVIDER`; no code reads it.

### 1.2 Development and test only

`PLAYWRIGHT_BASE_URL`, `PLAYWRIGHT_CHROME_PATH`, `PLAYWRIGHT_SKIP_WEBSERVER`, `CI` (`playwright.config.ts`);
`ACCEPTANCE_BASE_URL` (default: the production URL), `CRON_SECRET`, `ACCEPTANCE_FORCE_BRIEFINGS`, `ACCEPTANCE_OUTPUT_FILE`
(`scripts/acceptance-12-tests.ts:3-8,59,398-400`).

The acceptance script runs against **production by default** and, when `CRON_SECRET` is not in the environment, reads it from a
fixed temp-file path on the operator's machine (`scripts/acceptance-12-tests.ts:4-8`). That file was not opened in this audit.
If such a file exists on any workstation it holds the production secret: rotate `CRON_SECRET` at cutover.

### 1.3 How admin users are determined

`getCurrentUserProfile()` (`src/lib/auth/session.ts:7-40`):

```ts
const isAllowlistedAdmin = Boolean(user.email_confirmed_at && user.email && allowlist.has(user.email.toLowerCase()));
const role = profile.role === "admin" || isAllowlistedAdmin ? "admin" : "user";      // session.ts:29-33
```

- Two independent sources: the DB column `public.user_profiles.role = 'admin'`, or a **confirmed** email listed in `ADMIN_EMAILS`.
- The env allowlist is evaluated per request and never written to the DB. `public.is_admin()` (0002:5-17) checks only the DB
  column, so an allowlisted admin is **not** an admin for RLS. The old app does not care because it reads with the service role.
- A signed-in user with no `public.user_profiles` row is treated as signed out (`session.ts:27`). The old app therefore depends on
  the `auth.users` trigger (2.5).
- The configured value appears in clear text in `docs/RUNBOOK.md:19` and `docs/CHECKLIST.md:37` of the old repo. It is deliberately
  not reproduced here. Do not copy those lines into this repo.

### 1.4 Cron secret mechanism

```ts
// src/lib/auth/session.ts:61-67
export function verifyCronAuthorization(request: Request): boolean {
  const env = getServerEnv();
  if (!env.CRON_SECRET) return false;                         // unset => every cron call is refused
  return timingSafeEqualStrings(request.headers.get("authorization") ?? "", `Bearer ${env.CRON_SECRET}`);
}
```

- Vercel sends the project's `CRON_SECRET` as `Authorization: Bearer <value>` on cron invocations **[docs]** (8.1).
- All five cron routes answer `401 {"error":"Unauthorized cron invocation."}` without it (`src/app/api/cron/*/route.ts`).
- **The same check is used as a "system check" bypass on user-facing paid routes [code]:**
  - `POST /api/intelligence/research`: skips the daily quota and unlocks `forceLiveSearch` / `initialQueryOverride`
    (`src/app/api/intelligence/research/route.ts:52-77`).
  - `POST /api/intelligence/generate-content`: skips the quota (`src/app/api/intelligence/generate-content/route.ts:67,157-158`).
  - `GET /api/cron/agents?type=<briefing_type>&force=true` forces a paid briefing run (`src/app/api/cron/agents/route.ts:14-21`).
- Consequence: anyone holding the old secret can spend xAI credit without limit through any old deployment that is still
  reachable. Use a different value for the new deployment. Editing or removing the variable in the old project does not disarm
  deployments that already exist (each keeps its build-time copy **[docs]**, 8.1); they have to be deleted or protected.

### 1.5 Email sender configuration

- App-sent mail (digests, ops alerts): `EMAIL_API_KEY` (Resend) and `EMAIL_FROM` (`src/lib/email/mailer.ts:7-11`). No domain,
  reply-to, or webhook variable exists. Production currently has no key **[live]**.
- Account emails (confirmation, recovery): sent by Supabase Auth from the project's SMTP and template settings, which live in the
  Supabase dashboard, not in environment variables (`docs/RUNBOOK.md:32-36`). Provider, sender domain and whether custom SMTP is
  really configured: UNVERIFIED.

### 1.6 Site URL

`NEXT_PUBLIC_APP_URL` (1.1). Separately, Supabase Auth has its own project-level Site URL, set to
`https://legiit-intelligence.vercel.app` according to `docs/LIVE_ACCEPTANCE_RESULTS.md:83` **[old-doc]** (current value UNVERIFIED).
Auth redirect targets are built from `window.location.origin` in the browser, not from the env variable
(`src/components/auth/auth-form.tsx:58,73,130`).

### 1.7 Old names, new names, and where each value comes from

New names are from `docs/ARCHITECTURE.md` section 12.

| Old app | New app | Where the value is obtained |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | same | Supabase dashboard, project `tlqrfqqusbgoyclvpczg`, API settings |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | same | Same page (see `docs/notes/SUPABASE_NOTES.md` 1.2 for new vs legacy key formats) |
| `SUPABASE_SERVICE_ROLE_KEY` | same | Same page |
| `XAI_API_KEY` | same | xAI console (`.env.example:13`: `https://console.x.ai`; `docs/notes/XAI_NOTES.md` "Credential") |
| `CRON_SECRET` | same name, **must be a different value** | Self-generated random string, >= 16 characters, set in the Vercel project **[docs]** |
| `ADMIN_EMAILS` | same | Operator's choice |
| `EMAIL_API_KEY` | `RESEND_API_KEY` | Resend dashboard, API keys |
| `EMAIL_FROM` | `EMAIL_FROM` | An address on a domain verified in Resend (verification state UNVERIFIED) |
| `NEXT_PUBLIC_APP_URL` | `NEXT_PUBLIC_SITE_URL` | The production origin |
| none | `APP_SECRET` | Self-generated (new only) |
| `XAI_MODEL`, `XAI_SYNTHESIS_MODEL`, `X_BEARER_TOKEN`, `TOKEN_ENCRYPTION_KEY`, `COLLECTION_ENABLED` | none | Old only |

---

## 2. Database inventory (schema `public`, Supabase project `tlqrfqqusbgoyclvpczg`)

Everything below is what the nine migration files define. The live database was not inspected; run the read-only SQL in 2.11 to
confirm. `docs/RUNBOOK.md:5` says migrations 0001-0009 are live; `docs/CHECKLIST.md:8` says 0001-0008.

### 2.1 Extensions

`pgcrypto`, `pg_trgm`, `vector`, all `WITH SCHEMA extensions` (0001:6-8). `vector` backs `posts.embedding VECTOR(1536)` (0001:66),
which no code writes (no `embedding` reference anywhere in `src/`). No `pg_cron`, `pg_net` or Vault usage.

### 2.2 Tables (36; row-level security enabled on all)

RLS enabled: 30 tables at 0002:104-133, 4 at 0007:113-116, 2 at 0008:93-94. "Public read" policies have no `TO` clause, so
they apply to `anon`.

| # | Table (defined at) | Purpose and key columns | Policies as migrated | Used by code |
|---|---|---|---|---|
| 1 | `platforms` (0001:11) | Catalog. `slug` check (`x`,`facebook`,`instagram`,`tiktok`,`youtube`), `adapter_key`, `enabled`, `config` | `platforms_public_read` USING TRUE (0002:136) | yes |
| 2 | `profiles` (0001:24) | Public creators. UNIQUE `(platform_id, external_id)`; `username`, generated `username_lower`; `followers_count` and other counts nullable; `deletion_state`, `is_protected`; `provenance` JSONB | `profiles_public_read_active` (0002:139) | yes |
| 3 | `posts` (0001:58) | Indexed posts. UNIQUE `(platform_id, external_id)`; `author_profile_id` FK CASCADE (0001:62); `text`; generated `search_vector` (english); `content_format`, `post_type`, `language`, `published_at`, `canonical_url`; `deletion_state`; `latest_*` metric columns and `latest_metrics_observed_at`; `provenance` JSONB (holds the performance proof, 6.2) | `posts_public_read_active` (0002:142) | yes |
| 4 | `post_metrics` (0001:105) | Append-only metric snapshots: `observed_at`, six counts, `engagement_total`, `source_provider`, `raw_metric_keys` | public read for active posts (0002:145) | yes |
| 5 | `profile_metrics` (0001:128) | Follower snapshots | public read for active profiles (0002:150) | yes |
| 6 | `baselines` (0001:143) | Per-creator medians | `baselines_public_read` (0002:155) | **no reader or writer** |
| 7 | `scores` (0001:159) | Legacy scoring output, UNIQUE `(post_id, formula_version)` | `scores_public_read_active` (0002:160) | written by `src/lib/ingestion/pipeline.ts`, read through joins |
| 8 | `topics` (0001:188) | 100 seeded topics; `slug` unique, `seed_tier`, `active`, 7-day counters | `topics_public_read` where active (0002:165) | yes |
| 9 | `post_topics` (0001:206) | PK `(post_id, topic_id)`, `confidence`, `classifier_source` (`keyword`,`grok`,`openai`,`hybrid` after 0006:6-8) | public read for active posts (0002:168) | yes |
| 10 | `ai_classification_cache` (0001:221) | LLM result cache, PK `(content_hash, model_name, prompt_version, task_type)`; `task_type` check allows only `topic_classification`, `research_filter` | none | yes |
| 11 | `discovery_queries` (0001:235) | Background search seeds. UNIQUE `(platform_id, query_text)`; `query_variant_type`, `status` (`active`,`paused`,`retired`), `yield_score`, `next_run_at` | admin read (0002:231) | yes |
| 12 | `jobs` (0001:265; type check replaced at 0007:91-110) | Durable queue. `job_type`, `dedupe_key` (unique while pending or leased, 0001:297), `status` (`pending`,`leased`,`completed`,`failed`,`dead_letter`,`cancelled`), `attempts`, `max_attempts` 4, `run_after`, `created_by` (no FK) | admin read (0002:227) | yes |
| 13 | `provider_usage` (0001:307; columns added 0008:4-17) | Cost ledger: `provider`, `endpoint`, `operation`, token and tool counts, `estimated_cost_usd`, `actual_cost_usd`, `cost_source`, `agent_type`, `job_id`, `user_id`, `session_id` | admin read (0002:229) | yes |
| 14 | `user_profiles` (0001:332) | **`id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE` (0001:333)**; `email` (copied once, never synced), `role`, four daily quotas (150/25/500/10), `referral_code` UNIQUE, `referred_by_user_id`, `research_allowance_bonus`, `email_alerts_opt_in` | select own or admin, update own (0002:177-180); escalation trigger (2.4) | yes |
| 15 | `connected_accounts` (0001:350) | Own-handle tracking; token columns unused (`access_token_encrypted` nullable since 0006:10-11) | select/delete own (0002:182-185) | `/api/account/private-analytics` only |
| 16 | `private_account_metrics` (0001:370) | Per-user post metrics for a tracked handle | select/delete own (0002:187-190) | same |
| 17 | `saved_searches` (0001:395) | `query_text`, `filters`, `sort_by`, `alert_enabled`, `alert_frequency`, `last_alerted_at` | CRUD own (0002:192) | API and digest job. UI can only create one, always with alerts off (save button on the unlinked `/search` page, `src/components/search/search-workbench.tsx:174-187`); no page lists them |
| 18 | `bookmarks` (0001:409) | UNIQUE `(user_id, post_id)` | CRUD own (0002:195) | API. UI can only toggle one on a post card (`src/components/posts/post-card.tsx:29-41`, legacy pages); no page lists them |
| 19 | `watchlists` (0001:419) | | CRUD own (0002:198) | API; no UI |
| 20 | `watchlist_items` (0001:428) | PK `(watchlist_id, profile_id)` | CRUD via parent (0002:201-207) | API; no UI |
| 21 | `alerts` (0001:435) | Digest send log: `status`, `error_message` | select own or admin (0002:209) | digest job |
| 22 | `creator_requests` (0001:448) | UNIQUE `(platform_id, requested_username_lower)`, `status`, `request_count` | select own or admin, insert own (0002:212-215) | yes |
| 23 | `referrals` (0001:464) | `referred_user_id` UNIQUE, `allowance_granted` 25 | select own or admin (0002:217) | written only by the trigger; read at `src/app/referrals/page.tsx` |
| 24 | `api_tokens` (0001:475) | `token_prefix`, `token_hash` UNIQUE (unsalted SHA-256 hex of the full `li_live_...` token, `src/lib/crypto/tokens.ts:49-63`), `scopes`, `rate_limit_per_hour` 120, `expires_at`, `revoked_at` | `api_tokens_crud_own` (0002:220), **dropped by 0009:51** | yes |
| 25 | `usage_quotas` (0001:490) | UNIQUE `(subject_key, quota_type, window_date)`; types `public_search`,`user_search`,`ai_research`,`api_request`,`mcp_request`,`creator_request`,`grader` | none | only through RPC `consume_quota` |
| 26 | `audit_events` (0001:509) | `actor_type`, `action`, `target_type`, `target_id`, `metadata` | admin read (0002:233) | yes |
| 27 | `feature_flags` (0001:524) | `key` PK, `enabled`, `config` | `feature_flags_public_read` USING TRUE (0002:173) | one key read (2.7) |
| 28 | `deletion_requests` (0001:534) | `request_type`, `target_external_id`, `target_user_id` (**no FK**, 0001:539), `status` | select own or admin (0002:223) | yes |
| 29 | `system_settings` (0001:549) | `key` PK, `value` JSONB. Holds the pause levers (3.6), the policy (3.3) and runtime state (2.8) | admin read (0002:235) | yes |
| 30 | `oauth_states` (0001:557) | Leftover from a removed X OAuth flow; `redirect_after` default `'/account'` (0001:562) | none | **no reader or writer** |
| 31 | `research_sessions` (0007:4; changed 0009:2-18) | `user_id`, `share_slug` UNIQUE, `title`, `initial_objective`, `business_context`, `is_public`, `turn_count`; 0009 adds `guest_owner_hash` and forces `is_public = FALSE` | 0007:119-125, **dropped by 0009:44-45** (no policies afterwards) | yes |
| 32 | `research_turns` (0007:23) | UNIQUE `(session_id, turn_index)`; `intent_plan`, `search_rounds`, `report`, `verified_sources`, `generated_content` (all JSONB), `xai_cost_usd`, `duration_ms` | 0007:127-135, **dropped by 0009:46** | yes |
| 33 | `intelligence_briefings` (0007:49) | Homepage briefings: `briefing_type`, `topic_slug`, `structured_findings`, `supporting_sources`, `is_active`, `generated_at`, `xai_cost_usd` | 0007:138-143, **dropped by 0009:47** | yes |
| 34 | `user_business_profiles` (0007:79) | PK `user_id`; four free-text fields plus `parsed_profile` | owner CRUD (0007:146-148) | yes |
| 35 | `research_semantic_cache` (0008:57) | Report cache keyed by `cache_key` | none | **dead**: only read by the admin cost page (`src/app/api/admin/cost-intelligence/route.ts`); the engine never reads or writes it and always returns `servedFromCache: false` (`src/lib/intelligence/engine.ts:1899`) |
| 36 | `query_dedupe_ledger` (0008:78) | PK `query_hash`; `cooldown_until` | none | yes |

There are **no views** and **no pg_cron jobs** in any migration, despite the filename `0004_cron_and_views.sql`.

### 2.3 Functions

| Function | Defined | Security | Callable by `anon` / `authenticated` as migrated |
|---|---|---|---|
| `is_admin()` | 0002:5-17 | **SECURITY DEFINER**, `search_path = public` | Yes (never revoked). Returns false without a session. |
| `prevent_user_privilege_escalation()` | 0002:20-42 | **SECURITY DEFINER** trigger function | Not callable through RPC (trigger function) |
| `handle_new_user()` | 0002:51-95 | **SECURITY DEFINER**, `search_path = public`, trigger function | Same |
| `lease_next_jobs(TEXT, INTEGER, INTEGER)` | 0002:240-281 | **SECURITY DEFINER** | **Yes unless 0009 is applied** (revoked at 0009:54-59, granted to `service_role` 61-66) |
| `consume_quota(TEXT, TEXT, INTEGER)` | 0002:284-324 | **SECURITY DEFINER** | Same |
| `propagate_post_tombstone(TEXT, TEXT, TEXT, UUID)` | 0002:327-376 | **SECURITY DEFINER** | Same. Without 0009, anyone with the anon key can tombstone any post. |
| `propagate_profile_tombstone(TEXT, TEXT, TEXT, UUID)` | 0002:379-437 | **SECURITY DEFINER** | Same |
| `get_index_coverage_summary()` | 0004:3-24 | **SECURITY DEFINER**, STABLE | **Yes, always** (never revoked): returns post and creator counts |
| `get_topic_trends(INTEGER, INTEGER)` | 0004:27-97 | **SECURITY DEFINER**, STABLE | **Yes, always** |
| `keep_research_session_private()` | 0009:26-35 | invoker, `search_path = ''`, trigger function | Revoked (0009:41-42) |
| `save_research_turn(JSONB, JSONB)` | 0009:69-114 | SECURITY INVOKER, `search_path = ''` | Revoked; `service_role` only (0009:116-119) |

Old-app RPC call sites: `lease_next_jobs` (`src/lib/jobs/worker.ts:82`), `consume_quota` (`src/lib/quotas/limiter.ts:42`),
`propagate_post_tombstone` (`worker.ts:536,700`) and both tombstone RPCs from `src/app/api/admin/controls/route.ts:283-310`,
`get_index_coverage_summary` (`src/lib/search/filters.ts:190`), `get_topic_trends` (`src/lib/search/details.ts:299`,
`src/app/api/v1/trends/route.ts:33`, `src/app/api/mcp/route.ts:238`), `save_research_turn` (`src/lib/intelligence/engine.ts:1813`).

### 2.4 Triggers

| Trigger | On | Function | Effect |
|---|---|---|---|
| **`on_auth_user_created`** | **`auth.users`**, AFTER INSERT, FOR EACH ROW (0002:97-101) | `public.handle_new_user()` | See 2.5 |
| `trg_prevent_user_privilege_escalation` | `public.user_profiles`, BEFORE UPDATE (0002:44-48) | `prevent_user_privilege_escalation()` | Raises unless `auth.role() = 'service_role'` when `role` or a quota column changes; sets `updated_at` |
| `keep_research_session_private` | `public.research_sessions`, BEFORE INSERT OR UPDATE OF `is_public` (0009:37-39) | same name | Forces `is_public = FALSE` |

### 2.5 Everything attached to `auth.users` (fires when the NEW app creates or deletes users)

**On INSERT** (any path: `signUp`, `auth.admin.createUser`, `auth.admin.generateLink({ type: 'signup' })`, which creates the
user, see `docs/notes/SUPABASE_NOTES.md` 2.2):

```sql
-- public.handle_new_user(), 0002:57-95 (verbatim body)
v_code := 'LI' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
v_ref_code := nullif(trim(coalesce(NEW.raw_user_meta_data ->> 'referral_code', '')), '');
IF v_ref_code IS NOT NULL THEN
  SELECT id INTO v_referrer_id FROM public.user_profiles WHERE referral_code = upper(v_ref_code) LIMIT 1;
END IF;
INSERT INTO public.user_profiles (id, email, display_name, role, referral_code, referred_by_user_id)
VALUES (NEW.id, coalesce(NEW.email, ''),
        nullif(trim(coalesce(NEW.raw_user_meta_data ->> 'display_name', '')), ''), 'user', v_code, v_referrer_id)
ON CONFLICT (id) DO NOTHING;
IF v_referrer_id IS NOT NULL AND v_referrer_id <> NEW.id THEN
  INSERT INTO public.referrals (referrer_user_id, referred_user_id, referral_code, status, allowance_granted)
  VALUES (v_referrer_id, NEW.id, upper(v_ref_code), 'rewarded', 25) ON CONFLICT (referred_user_id) DO NOTHING;
  UPDATE public.user_profiles SET research_allowance_bonus = research_allowance_bonus + 25 WHERE id IN (v_referrer_id, NEW.id);
END IF;
RETURN NEW;
```

Consequences for the new app:

1. Every new-app sign-up gets a `public.user_profiles` row (role `user`, default quotas, code `LI` + 8 hex). Harmless, and it
   lets that person use the old app while it is live.
2. **Reserved metadata keys.** If the new app puts `referral_code` or `display_name` into `user_metadata` (`options.data`), the old
   trigger consumes them: a `referral_code` matching an old `user_profiles.referral_code` writes `public.referrals` and adds 25 to
   both users' `research_allowance_bonus`, at account creation, before the email is confirmed. Use other key names
   (for example `intel_ref`) or keep referral state in `intel` tables only.
3. **Failure modes that block sign-up for both apps** ("Database error saving new user"): `user_profiles` or `referrals` dropped,
   renamed or altered incompatibly; a `referral_code` unique collision (8 hex characters of a UUID; `ON CONFLICT (id)` does not
   cover it; probability about N / 4.3e9 per insert, negligible at current size); any exception raised in the function.
4. Do not create another trigger named `on_auth_user_created` and do not `CREATE OR REPLACE FUNCTION public.handle_new_user`.
   The new design already avoids triggers on `auth.users` (`docs/ARCHITECTURE.md` section 7, `ensureProfile()`), which is correct.
5. Teardown order when the old app is retired: stop old sign-ups first (the old app treats a user without a `user_profiles` row as
   signed out, `src/lib/auth/session.ts:27`), then `DROP TRIGGER on_auth_user_created ON auth.users`, and only then drop
   `handle_new_user()`, `referrals`, `user_profiles`. Dropping a table first breaks every sign-up in the project.

**On DELETE of an `auth.users` row** (hard delete by either app):

```
auth.users
└─ CASCADE  public.user_profiles                      (0001:333)
   ├─ CASCADE  connected_accounts (0001:352) ── CASCADE private_account_metrics (0001:373)
   ├─ CASCADE  private_account_metrics (0001:372)
   ├─ CASCADE  saved_searches (0001:397)      (alerts.saved_search_id SET NULL, 0001:438)
   ├─ CASCADE  bookmarks (0001:411)
   ├─ CASCADE  watchlists (0001:421) ── CASCADE watchlist_items (0001:429)
   ├─ CASCADE  alerts (0001:437)
   ├─ CASCADE  referrals, both columns (0001:466-467)
   ├─ CASCADE  api_tokens (0001:477)
   ├─ CASCADE  oauth_states (0001:559)
   ├─ CASCADE  user_business_profiles (0007:80)
   ├─ CASCADE  intelligence_briefings.user_id (0007:59)
   ├─ CASCADE  research_sessions.user_id  if 0009 is applied (0009:10-12); SET NULL if not (0007:6)
   │           └─ CASCADE research_turns (0007:25) ── CASCADE research_semantic_cache (0008:63-64)
   └─ SET NULL user_profiles.referred_by_user_id (0001:342), creator_requests.requested_by_user_id (0001:453),
               audit_events.actor_user_id (0001:511), feature_flags.updated_by (0001:529),
               deletion_requests.requested_by (0001:542), system_settings.updated_by (0001:552),
               provider_usage.user_id and .session_id (0008:15-16)
```

- Not cleaned up: `deletion_requests.target_user_id` (no FK, keeps the deleted user's UUID), `jobs.created_by` (no FK),
  `audit_events.target_id` (text copy of the user id, `src/app/api/account/delete/route.ts:43-48`), guest research sessions.
- No trigger fires on UPDATE or DELETE of `auth.users`. `user_profiles.email` is never updated after sign-up.
- Old-app deletion path: `POST /api/account/delete` -> `db.auth.admin.deleteUser(user.id)` (hard delete), then inserts a
  `deletion_requests` row and an audit event (`src/app/api/account/delete/route.ts:27-49`). A failure returns
  `500 "Unable to delete your account. Please try again."`.
- Rule for `intel`: every FK to `auth.users(id)` must be `ON DELETE CASCADE` or `SET NULL` (`docs/notes/SUPABASE_NOTES.md` 7.1),
  and the product decision "delete only my data here" versus "delete my whole identity" must account for the old app deleting the
  whole identity today.

### 2.6 What `anon` can read or call (as migrated)

Supabase grants table privileges on `public` to `anon` by default, so RLS policies are the only gate (current grants UNVERIFIED;
`docs/RESEARCH_RELEASE.md:9` itself says "Confirm current role grants").

- Rows readable with only the anon key through `/rest/v1`: all of `platforms` and `feature_flags` (including `config`); active
  `topics`; active, non-protected `profiles` with `profile_metrics` and `baselines`; active `posts` (full `text`, metrics,
  `provenance`) with `post_metrics`, `scores`, `post_topics` (0002:136-174).
- Functions callable: `get_index_coverage_summary()`, `get_topic_trends()`, `is_admin()`; plus the four operational RPCs if 0009 is
  not applied (2.3).
- If 0009 is not applied: `research_sessions` where `is_public` (the 0007 default was TRUE), their `research_turns`, and public
  `intelligence_briefings` are also anon-readable (0007:119-143).
- The old app's own gate, `feature_flags.public_redistribution_enabled`, only hides post text in the old REST and MCP handlers
  (`src/app/api/v1/search/route.ts:35`, `src/app/api/v1/posts/[id]/route.ts:35`, `src/app/api/mcp/route.ts:173`). It does nothing
  for direct Data API reads.

### 2.7 Seed data

- **Platforms** (0003:5-14): `x` (active, enabled; `adapter_key` becomes `xai_grok` at 0005:11-15 and 0006:13-22) and
  `facebook`, `instagram`, `tiktok`, `youtube` (in development, disabled).
- **Feature flags** (0003:16-29), 12 rows. TRUE: `platform_x_enabled`, `x_oauth_enabled`, `ai_research_enabled`,
  `rest_api_enabled`, `mcp_enabled`. FALSE: `platform_facebook_enabled`, `platform_instagram_enabled`,
  `platform_tiktok_enabled`, `platform_youtube_enabled`, `x_full_archive_entitled`, `live_search_backfill_enabled`,
  `public_redistribution_enabled` (config `{"max_items_per_response": 25}`).
  **Only `public_redistribution_enabled` has its value read by code** (2.6). The admin page lists and toggles all twelve and
  refuses to switch the four disabled platform flags on (`src/app/api/admin/controls/route.ts:218-247`), but nothing reads the
  other eleven values. 0006:28-30 updates a flag `connected_x_analytics_enabled` that is never inserted (no-op).
- **System settings** (0003:31-38), 6 rows:
  `collection_enabled` `{"enabled": false, "reason": "..."}`, `emergency_stop` `{"enabled": false, "reason": null, "triggered_at": null}`,
  `rights_verified` `{"verified": false, "verified_at": null, "notes": "..."}`, `collection_policy`, `target_scale`, `public_quotas`.
  Seed values are all "off"; production has since turned collection on **[live]**.
- **Topics** (0003:41-142): 100 rows, 80 with `seed_tier = 1` and 20 with `seed_tier = 2`, `ON CONFLICT (slug) DO NOTHING`.
  Examples: `ai-tools`, `seo`, `local-seo`, `content-marketing`, `founders`.
- No posts, creators or metrics are seeded (0003:3).

### 2.8 Settings keys created at runtime (not in any migration)

| Key | Written at | Shape |
|---|---|---|
| `intelligence_policy` | `src/app/api/admin/controls/route.ts:185-216` | 15 policy fields (3.3) |
| `discovery_runtime_state` | `src/lib/discovery/scheduler.ts:250-258` | `{last_scheduled_at, enqueued_discovery_jobs, enqueued_refresh_jobs}` |
| `briefing_runtime_state_performance_v5` | `src/lib/intelligence/agents.ts:31,348-362` | `{claimId, lastAttemptAt (ms), attemptedByType, performanceVersion}`. `docs/RUNBOOK.md:12` still says `_v2` (stale). |

### 2.9 Objects no current code uses

`baselines`, `oauth_states`, `posts.embedding`, `research_semantic_cache` (admin read only), policy keys `dbSufficiencyMinSources`,
`dbFreshnessHours`, `semanticCacheTtlHours`, `initialSearchQueries` (present only in `src/lib/config/intelligence-policy.ts` and
the admin panel), job types `topic_classify` and `agent_*` (handlers exist at `src/lib/jobs/worker.ts:621,784-793`, nothing
enqueues them), `TOKEN_ENCRYPTION_KEY`.

### 2.10 Migration history collision (shared project)

- Old files: `0001_initial_schema.sql` ... `0009_private_research_sessions.sql`. This repo: `supabase/migrations/0001_core.sql` ...
  `0008_run_helpers.sql`. A CLI that derives the version from the filename prefix sees the same versions `0001`-`0008` for both apps.
- How the old files were applied is not recorded anywhere in the old repo: there is no `supabase/config.toml`, no CLI command in
  scripts, CI or docs. `docs/RESEARCH_RELEASE.md:10` says to "record it in migration history". Whether
  `supabase_migrations.schema_migrations` holds `0001`-`0009` is UNVERIFIED.
- 0009 is **not idempotent** (bare `ADD COLUMN`, `CREATE INDEX`, `CREATE FUNCTION`, `CREATE TRIGGER`, `DROP POLICY` without
  `IF EXISTS`, 0009:4-51). It must never be re-run by accident.
- Before the first `supabase db push` or `migration up` against the shared project, run the history query in 2.11. If old
  versions are present, do not "repair" them away; give the new files a distinct version namespace (timestamps) or apply them
  without the shared history comparison (`docs/notes/SUPABASE_NOTES.md` 5.6).

### 2.11 Read-only verification SQL (run before anything else on the live project)

```sql
-- 1. Triggers on auth.users, and any trigger that calls a public function
select c.relnamespace::regnamespace as tbl_schema, c.relname, t.tgname, t.tgenabled,
       p.pronamespace::regnamespace as fn_schema, p.proname, pg_get_triggerdef(t.oid) as def
from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
where not t.tgisinternal
  and (t.tgrelid = 'auth.users'::regclass or p.pronamespace = 'public'::regnamespace);

-- 2. Every foreign key that references auth.users, with its delete action
select conrelid::regclass as referencing_table, conname,
       case confdeltype when 'a' then 'NO ACTION' when 'r' then 'RESTRICT' when 'c' then 'CASCADE'
                        when 'n' then 'SET NULL' when 'd' then 'SET DEFAULT' end as on_delete
from pg_constraint where contype = 'f' and confrelid = 'auth.users'::regclass;

-- 3. Is migration 0009 applied?
select exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = 'research_sessions' and column_name = 'guest_owner_hash') as m0009_applied;

-- 4. Functions in public: definer flag and who may execute
select p.oid::regprocedure as fn, p.prosecdef as security_definer, p.proconfig,
       has_function_privilege('anon', p.oid, 'execute') as anon_exec,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated_exec
from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' order by 1;

-- 5. RLS state and policies
select relname, relrowsecurity, relforcerowsecurity from pg_class
where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1;
select tablename, policyname, cmd, roles, qual, with_check from pg_policies where schemaname = 'public' order by 1, 2;

-- 6. Table privileges held by anon
select table_name, string_agg(privilege_type, ',' order by privilege_type) as privileges
from information_schema.role_table_grants where table_schema = 'public' and grantee = 'anon' group by 1 order by 1;

-- 7. Extensions; pg_cron jobs only if pg_cron is listed
select extname, extnamespace::regnamespace, extversion from pg_extension order by 1;
-- select jobid, jobname, schedule, command, active from cron.job;

-- 8. Migration history (table may not exist)
select to_regclass('supabase_migrations.schema_migrations') as history_table;
-- select * from supabase_migrations.schema_migrations order by version;

-- 9. Shared-identity state
select (select count(*) from auth.users) as auth_users,
       (select count(*) from public.user_profiles) as old_profiles,
       (select count(*) from auth.users u left join public.user_profiles p on p.id = u.id where p.id is null) as users_without_old_profile,
       (select count(*) from public.user_profiles where role = 'admin') as db_admins,
       (select count(*) from public.user_profiles p join auth.users u on u.id = p.id
         where lower(p.email) is distinct from lower(u.email)) as stale_profile_email,
       (select count(*) from public.api_tokens where revoked_at is null and (expires_at is null or expires_at > now())) as live_api_tokens,
       (select count(*) from public.saved_searches where alert_enabled) as alerting_saved_searches,
       (select count(*) from public.user_profiles where email_alerts_opt_in) as email_opt_ins,
       (select count(*) from public.referrals) as referrals;
```

---

## 3. Scheduled and background activity that spends money or sends email

### 3.1 Vercel cron routes (`vercel.json:3-24`)

All are `GET`, `dynamic = "force-dynamic"`, and refuse without `Authorization: Bearer <CRON_SECRET>`.

| Path | Schedule (UTC) | What it does | Gate | Spend |
|---|---|---|---|---|
| `/api/cron/agents` (`src/app/api/cron/agents/route.ts`, `maxDuration` 150) | `*/5 * * * *` | `runAutonomousAgentCycle(type?, {force})` (`src/lib/intelligence/agents.ts:264-391`): picks the least recently run of 3 hard-coded missions and runs one full research pipeline with `bypassCache: true` (`agents.ts:142`). Query params `type`, `force=true`. | `assertCollectionAllowed()` (`agents.ts:276`), then cadence: one mission per `agentRefreshHours` (default 6, range 1-24); a missing briefing type gets one first attempt 4 minutes apart (`agents.ts:34,328-343`). A blocked gate surfaces as **HTTP 500** every 5 minutes (`route.ts:23-28`). | One briefing cost `$0.1956 - $0.2480` and 46-50 s **[old-doc]** (`docs/LIVE_ACCEPTANCE_RESULTS.md:72`), measured before the qualification step was added. |
| `/api/cron/discover` (`maxDuration` 60) | `30 * * * *` | `scheduleAutonomousDiscoveryCycle()` (`src/lib/discovery/scheduler.ts:99-261`): enqueues up to `maxJobsPerCron` `discovery_search` jobs (priority 60) and one `batch_metrics_refresh` (priority 50) for posts published in the last 48 h. | `assertCollectionAllowed()` (`scheduler.ts:107`), then interval `discoveryIntervalHours` minus 5 minutes (`scheduler.ts:115-135`). A blocked gate returns `{"ok":true,"paused":true,"reasons":[...]}` (`route.ts:17-19`). | None directly; it only enqueues. |
| `/api/cron/worker` (`maxDuration` 120) | `*/30 * * * *` | `runBoundedWorkerBatch(2)` (`src/app/api/cron/worker/route.ts:12`): leases 2 jobs, lease 240 s. | `emergency_stop` checked before leasing (`src/lib/jobs/worker.ts:65-80`); each handler has its own gate (3.4). | Per job. |
| `/api/cron/compliance` | `0 4 * * *` | Inserts one job `compliance_sweep`, `dedupe_key` `compliance_sweep:<ISO hour>`, priority 90 (`route.ts:14-20`). | None in the route. | Via the worker. |
| `/api/cron/alerts` | `0 14 * * *` | Inserts one job `alert_dispatch`, `dedupe_key` `alert_dispatch:<YYYY-MM-DD>`, priority 40 (`route.ts:14-20`). | None in the route. | Email via the worker. |

The schedules `*/5`, `*/30` and hourly imply a paid Vercel plan: on Hobby such expressions fail the deployment **[docs]** (plan itself
UNVERIFIED). `docs/COST_AUDIT.md:73` claims agents and discover run "every 6h"; the cron fires far more often and relies on the
in-code interval checks.

The three missions (`src/lib/intelligence/agents.ts:37-56`): `content_opportunities` on topic `seo`, `trending_now` on `ai-tools`,
`controversial_discussions` on `founders`.

### 3.2 The collection gate

`assertCollectionAllowed()` (`src/lib/ingestion/pipeline.ts:29-66`) throws `CollectionGateBlockedError` unless **all** hold:

1. env `COLLECTION_ENABLED` is `true` (`pipeline.ts:33`)
2. `XAI_API_KEY` is configured (`pipeline.ts:36`)
3. the service-role client is available (`pipeline.ts:39-43`)
4. `system_settings.emergency_stop.value.enabled` is falsy (`pipeline.ts:53`)
5. `system_settings.rights_verified.value.verified` is truthy (`pipeline.ts:56`)
6. `system_settings.collection_enabled.value.enabled` is truthy (`pipeline.ts:59`)

### 3.3 Policy values that change cadence and volume (no deploy needed)

Stored in `system_settings.intelligence_policy`, merged over `collection_policy` (`src/lib/config/intelligence-policy.ts:89-146`).
Schema and defaults (`intelligence-policy.ts:4-27`): `agentRefreshHours` 6 (1-24), `discoveryIntervalHours` 6 (1-24),
`discoveryCooldownHours` 6 (1-72), `freshRefreshMinutes` 360 (30-1440), `initialSearchQueries` 1 (1-3, unused), `maxSearchTurns` 1
(1-2, sent to xAI as `max_turns`), `enableAdaptiveRefinement` true, `minVerifiedSources` 5 (3-12), `dbSufficiencyMinSources` 5
(unused), `dbFreshnessHours` 72 (unused), `semanticCacheTtlHours` 6 (unused), `maxJobsPerCron` 2 (1-15), `maxResultsPerSearch` 8
(5-12), `autoTimelineAuthorsPerDiscovery` 0 (0-5), `maxFreshPostsPerRefresh` 6 (0-24).

- No value turns agents or discovery off; the slowest setting is once per 24 h.
- The old docs say the **Deep Intelligence** preset was active on 2026-12-09 (`docs/CHECKLIST.md:21`,
  `docs/LIVE_ACCEPTANCE_RESULTS.md:7`): `agentRefreshHours` 3, `discoveryIntervalHours` 4, `maxJobsPerCron` 4,
  `maxResultsPerSearch` 10, `maxFreshPostsPerRefresh` 10 and **`autoTimelineAuthorsPerDiscovery` 1**
  (`intelligence-policy.ts:43-64`), which makes each discovery job enqueue one `author_timeline` job (`worker.ts:425-443`).
  Current value UNVERIFIED.

### 3.4 Job handlers (`src/lib/jobs/worker.ts`)

| `job_type` | Lines | Collection gate | What it does | Enqueued by |
|---|---|---|---|---|
| `discovery_search` | 341-454 | yes (343) | One `searchPosts` (timeout 18 s) -> relevance check (chat call) -> performance qualification (extra profile and timeline lookups) -> ingests only qualified posts (233-334). Skips if `created_by` is set, or the query is not `active`, or is `user_search_gap` (342, 364-366). | discover cron; admin `trigger_discovery` |
| `author_timeline` | 456-502 | yes | One handle-scoped timeline search, then the same qualification | `discovery_search` when `autoTimelineAuthorsPerDiscovery > 0` (425-443) |
| `batch_metrics_refresh` | 504-549 | yes | `batchLookupPosts` (up to 6 ids, `x_thread_fetch`), appends snapshots | discover cron |
| `creator_request_ingest` | 551-619 | yes | Profile lookup + timeline of 10, ingested **without** relevance or qualification filtering (585-591) | public `POST /api/creator-requests` (`src/app/api/creator-requests/route.ts:121-135`, priority 70) |
| `compliance_sweep` | 676-709 | yes | Re-fetches 6 posts. `batchLookupPosts` always returns `unavailablePostIds: []` (`src/lib/providers/xai-grok/client.ts:1052-1053`), so this job can never tombstone anything: daily spend with no compliance effect | compliance cron |
| `alert_dispatch` | 711-782 | **no** | Up to 25 saved searches with `alert_enabled` and owner `email_alerts_opt_in`; requires a confirmed email; sends via Resend with idempotency key `saved-search-digest/<id>/<date>`; logs to `alerts` | alerts cron |
| `topic_classify` | 621-674 | **no** | Chat-completion topic classification | nothing |
| `agent_follow_up_lead` | 784-785 | n/a | Skipped | nothing |
| `agent_emerging_topics`, `agent_opportunity_scout`, `agent_refresh_briefings` | 787-793 | via agent cycle | Runs `runAutonomousAgentCycle()` | nothing (only legacy pending rows, if any) |

Worker error handling (`worker.ts:119-177`): a gate-blocked job is **not retryable and goes straight to `dead_letter`**, then the
batch stops; other leased jobs keep their lease until it expires and lose one attempt each time. `CREDITS_EXHAUSTED` (HTTP 402, or 403
mentioning credits, spending limit or balance) writes audit event `xai_credits_exhausted_halt`, tries an ops email (a no-op in
production, no Resend key), dead-letters that job (not retryable, `src/lib/providers/xai-grok/client.ts:383-384`) and stops the
batch. Other failures retry after `min(3600, 2^attempts * 30)` s plus up to 25 s jitter, or after the provider's `retry-after`
(`worker.ts:32-39`), until `attempts >= max_attempts` (4).

With no Resend key in production, each daily `alert_dispatch` run inserts an `alerts` row with `status = 'failed'`,
`error_message = 'EMAIL_API_KEY not configured.'` for every alert-enabled saved search that has new matching posts and an
owner with a confirmed email (`worker.ts:716-768`,
`src/lib/email/mailer.ts:27-30`). **Adding a Resend key to the old project would start those digests immediately.**
A matching saved search can only come from a direct API call: the one UI control that saves a search always sends
`alertEnabled: false` (`src/components/search/search-workbench.tsx:184`), and `alert_enabled` plus the owner's
`email_alerts_opt_in` are set only by `POST /api/saved-searches` with `alertEnabled: true`
(`src/app/api/saved-searches/route.ts:62-63,72-77`). Expect zero or very few; check 9 in 2.11 counts them.

### 3.5 Other paths that spend xAI credit (no cron involved)

| Path | Who can call | What is spent | Affected by the settings rows |
|---|---|---|---|
| `POST /api/intelligence/research` (`maxDuration` 150) and its wrapper `POST /api/ai/research` (`maxDuration` 90) | **Anyone.** Guests 20 per day per hashed IP, users `daily_ai_quota` (column default 25), admins 500 (`src/app/api/intelligence/research/route.ts:69-77`) | Intent-plan chat call **before any gate** (`src/lib/intelligence/engine.ts:999`); up to 4 live searches (`engine.ts:1095`), relevance, qualification lookups, synthesis | Only live search is gated (`engine.ts:1171`). Chat calls still run. |
| `POST /api/intelligence/generate-content` (`maxDuration` 60) | Session owner (account or guest cookie) | One chat completion, `max_tokens` 4000 (`src/lib/intelligence/content-generator.ts:104-113`) | **Not gated** |
| `GET /api/grader?username=` | **Anyone.** 15 per day per IP, users 50 (`src/app/api/grader/route.ts:26-30`) | If the handle is not indexed and collection is active: profile lookup + timeline of 10, ingested unfiltered (`route.ts:43-78`). Then one chat completion when at least one top post has a stored proof (`route.ts:95-104`, `src/lib/ai/client.ts:306`) | Live part gated; the chat call is not |
| `POST /api/creator-requests` | **Anyone** (3 per day anonymous) | Enqueues `creator_request_ingest` | Gated in the worker |
| `POST /api/account/private-analytics` | Signed-in users | Profile lookup + timeline of 10 into `connected_accounts` / `private_account_metrics` | Gated (`route.ts:63`) |
| Admin actions `run_smoke_test`, `trigger_discovery`, `run_intelligence_agent`, `trigger_worker` (`src/app/api/admin/controls/route.ts:312-361`) | Admins | Live searches, forced agent run, worker batch of 3 | Gated |

Quota notes:
- Research and content generation pass `requireDatabase: true` and fail closed when the quota RPC is unavailable
  (`research/route.ts:76`, `generate-content/route.ts:163`). The grader, creator requests, `/api/search`, `/api/v1/*` and
  `/api/mcp` do not: on an RPC error they fall back to an in-memory counter per serverless instance
  (`src/lib/quotas/limiter.ts:58-77`), which limits nothing in practice.
- The guest subject is a hash of the first `x-forwarded-for` value (`limiter.ts:24-30,80-82`).
- The referral bonus (`research_allowance_bonus`) raises only the search and API quotas (`src/app/api/search/route.ts:23`,
  `src/lib/auth/session.ts:136-139`), not the research quota.

### 3.6 DB-only pause levers (exact rows; no code change, effective on the next request)

These are the same writes the old `/admin` page performs (`src/app/api/admin/controls/route.ts:91-158`). They change shared
production data: run them only as an approved cutover step, and save the current values first (`select key, value from
public.system_settings`).

```sql
-- A. Emergency stop: worker leases nothing; every gated path refuses. (controls/route.ts:91-119 also sets B.)
insert into public.system_settings (key, value, updated_at)
values ('emergency_stop', jsonb_build_object('enabled', true, 'reason', 'Cutover', 'triggered_at', now()), now())
on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at;

-- B. Master switch off.
insert into public.system_settings (key, value, updated_at)
values ('collection_enabled', jsonb_build_object('enabled', false, 'reason', 'Cutover'), now())
on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at;

-- C. Optional third lock.
update public.system_settings set value = jsonb_set(value, '{verified}', 'false'::jsonb), updated_at = now() where key = 'rights_verified';

-- D. Stop digest emails regardless of the worker (alert_dispatch is not collection-gated).
update public.saved_searches set alert_enabled = false, updated_at = now() where alert_enabled;

-- E. Housekeeping after A has been active for more than 5 minutes (lease 240 s, function limit 150 s).
update public.jobs set status = 'cancelled', last_error = 'Cancelled at cutover', updated_at = now()
where status in ('pending', 'leased');
update public.discovery_queries set status = 'paused', updated_at = now() where status = 'active';
```

Effect matrix:

| Activity | A `emergency_stop` on | B `collection_enabled` off (A off) |
|---|---|---|
| agents cron | refuses, HTTP 500 every 5 min, no spend | same |
| discover cron | `{"paused":true}`, enqueues nothing | same |
| worker | returns before leasing; pending jobs stay pending | leases; each gated job is dead-lettered; `alert_dispatch` and `topic_classify` still run |
| compliance and alerts crons | still insert one job per day each (rows accumulate) | same |
| user research | live search skipped; intent-plan, relevance and synthesis chat calls still possible | same |
| grader, creator requests, private analytics | live fetch skipped | same |
| content generation, grader AI assessment | **still spend** | **still spend** |

Undo: set `emergency_stop.value.enabled` to false **and** `collection_enabled.value.enabled` to true. Clearing the stop alone does
not re-enable collection (`controls/route.ts:91-119`). Restore `saved_searches.alert_enabled` and `discovery_queries.status` from the
saved ids.

### 3.7 What only Vercel or the key can stop

- Chat-completion spend from the public routes in 3.5 is not covered by any settings row. It stops only when the key those
  deployments hold stops working (revoked in the xAI console) or when no old deployment is reachable: the old project paused
  (its production deployment then answers `503 DEPLOYMENT_PAUSED`), its deployments deleted, or its URLs behind Deployment
  Protection (8.1). Removing `XAI_API_KEY` from the old project's settings affects only deployments built afterwards
  (**[docs]** for `CRON_SECRET`; for other variables `docs/notes/VERCEL_NOTES.md` 4.7: "changing a variable affects only new
  deployments").
- Because revoking a shared key would also stop the new app, the new app needs its own xAI key before cutover (8.4).
- Cron invocations stop with the project's **Disable Cron Jobs** setting, which persists across promotions and Instant Rollbacks
  **[docs]** (8.1). It is a dashboard button; no API or CLI switch for legacy crons was found (`docs/notes/VERCEL_NOTES.md` 2.6).
  Crons only ever target the production deployment; a non-production old deployment receives no cron calls but still answers
  requests sent to its generated URL unless protection covers it.

### 3.8 Measure what the old app is doing now (read-only)

```sql
select key, value, updated_at from public.system_settings order by key;

select date_trunc('day', created_at) as day, provider, coalesce(agent_type, '(none)') as agent_type, operation,
       count(*) as calls, round(sum(coalesce(actual_cost_usd, estimated_cost_usd)), 4) as usd,
       sum(x_posts_fetched) as x_posts, sum(x_users_fetched) as x_users, sum(unique_records_ingested) as ingested,
       count(*) filter (where http_status <> 200) as failed
from public.provider_usage where created_at >= now() - interval '14 days'
group by 1, 2, 3, 4 order by 1 desc, usd desc;

select created_at, action, target_id, metadata from public.audit_events
where action in ('autonomous_intelligence_agent_completed', 'autonomous_intelligence_agent_skipped', 'xai_credits_exhausted_halt',
                 'emergency_stop_activated', 'emergency_stop_cleared')
order by created_at desc limit 60;

select job_type, status, count(*), min(run_after) as oldest_due, max(updated_at) as last_change
from public.jobs group by 1, 2 order by 1, 2;

select query_variant_type, status, count(*), round(avg(yield_score)::numeric, 3) as avg_yield, max(last_run_at)
from public.discovery_queries group by 1, 2 order by 1, 2;
```

---

## 4. Authentication and email flows as implemented

### 4.1 Routes and helpers

Pages: `/auth/login`, `/auth/signup`, `/auth/reset-password`, `/auth/update-password`; route handler `/auth/callback`
(`src/app/auth/`). There is **no** `/auth/confirm`.

```ts
// src/lib/auth/redirects.ts
const DEFAULT_DESTINATION = "/research";                       // :1   (/research itself does redirect("/"), src/app/research/page.tsx:4)
export const RECOVERY_COOKIE = "li-password-recovery";         // :4
export const RECOVERY_PATH = "/auth/update-password";          // :5
researchDestination(value)   // :7-21  only same-origin relative paths; rejects //, control chars, /api/*, /auth/*
authPath(path, destination, extra?)  => `${path}?next=<dest>&...extra`                       // :23-25
authCallbackUrl(origin, flow, destination) => `${origin}/auth/callback?next=<dest>&flow=<confirmation|recovery>`   // :27-29
```

Browser-side calls (`src/components/auth/auth-form.tsx`), all through `@supabase/ssr` browser client, so **Supabase sends the email**:

| Action | Call | Lines |
|---|---|---|
| Sign up | `supabase.auth.signUp({ email, password, options: { emailRedirectTo: authCallbackUrl(window.location.origin, "confirmation", destination), data: referralCode ? { referral_code } : {} } })`. If a session comes back (email confirmation off) it navigates straight to the destination; otherwise shows "Check your email". | 69-91 |
| Resend confirmation | `supabase.auth.resend({ type: "signup", email, options: { emailRedirectTo } })` | 126-132 |
| Sign in | `supabase.auth.signInWithPassword({ email, password })`, then `router.replace(destination)` | 94-110, 38-41 |
| Forgot password | `supabase.auth.resetPasswordForEmail(email, { redirectTo: authCallbackUrl(origin, "recovery", destination) })`; `user_not_found` is hidden | 57-65 |

Referral codes arrive as `/auth/signup?ref=LI########` and must match `/^LI[0-9A-F]{8}$/i` (`src/app/auth/signup/page.tsx:7`).

### 4.2 `/auth/callback` (`src/app/auth/callback/route.ts:5-53`)

Query parameters read: `code`, `token_hash`, `sb_flow_id`, `type`, `next`, `flow`.

```ts
const validType = type === "recovery" || type === "signup" || type === "email";               // :29
const result = code
  ? await supabase.auth.exchangeCodeForSession(code, flowId ? { flowId } : undefined)         // :31  PKCE, same browser only
  : tokenHash && validType ? await supabase.auth.verifyOtp({ token_hash: tokenHash, type }) : null;   // :33  works in any browser
```

- Failure or missing parameters: redirect to `/auth/login?next=...&error=expired-link`, or `/auth/reset-password?...` for recovery
  (`route.ts:14-24,35-36`).
- Recovery is detected as `flow=recovery` or `type=recovery` (`route.ts:12`). A recovery request whose verified session is not a
  recovery session (`type` other than `recovery`, or a PKCE exchange whose `redirectType` is not `recovery`) is treated as expired
  (`route.ts:38-41`).
- Non-recovery success: redirect to `next` (`route.ts:42`).
- Recovery success: sets httpOnly cookie `li-password-recovery` = user id, `sameSite: "lax"`, `maxAge` 900 s, path
  `/auth/update-password`, then redirects to `/auth/update-password?next=...` (`route.ts:44-52`).
- `/auth/update-password` server action: cookie must equal the signed-in user id; password length >= 8; then
  `supabase.auth.updateUser({ password })`; clears the cookie; `redirect(destination)`
  (`src/app/auth/update-password/action.ts:8-32`).
- Tests confirm this contract (`tests/unit/auth-flow.test.ts`).

### 4.3 Supabase Auth settings the old app relies on **[old-doc]**

`docs/RUNBOOK.md:32-36`:

- "Supabase Auth sends signup confirmation and password recovery messages. The app's Resend API integration is for optional digests
  and operations alerts."
- Email confirmation enabled; custom SMTP with the approved sender domain; Site URL = production origin; the callback allowed on
  production and staging origins.
- Token-hash templates. Confirmation link: `{{ .RedirectTo }}&amp;token_hash={{ .TokenHash }}&amp;type=signup`. Recovery link:
  `{{ .RedirectTo }}&amp;token_hash={{ .TokenHash }}&amp;type=recovery`. Click tracking disabled.

The template form `{{ .RedirectTo }}&token_hash=...` only produces a valid URL because the old app's redirect value already
contains a query string (`/auth/callback?next=...&flow=...`). Whether these templates, SMTP and allow-list entries are actually
configured: UNVERIFIED (the runbook describes the intended setup).

Relevant vendor facts **[docs]**:

- `{{ .RedirectTo }}` "Contains the redirect URL passed when `signUp`, `signInWithOtp`, `signInWithOAuth`, `resetPasswordForEmail`,
  or `inviteUserByEmail` is called."
- "If `redirectTo` is missing or Supabase Auth doesn't allow it, Supabase Auth uses a fallback. For a request from a browser, the
  fallback is the root URL of the site that sent it, if that URL is allowed. Otherwise, it's your Site URL."
- "Email tracking in an external email provider rewrites the links in Supabase email templates, and the rewritten links don't work."
- Link scanners can consume `{{ .ConfirmationURL }}` links before the user clicks ("Email prefetching").

### 4.4 What breaks for the old app if shared Auth settings change

| Change | Effect on the old app |
|---|---|
| Old origin removed from the redirect allow-list, or the entry no longer matches a URL with a query string | `{{ .RedirectTo }}` falls back to the site root or the Site URL, so the template renders `https://host&token_hash=...` (no `?`): every confirmation and recovery link is dead. Matching rules for query strings: UNVERIFIED; a `https://legiit-intelligence.vercel.app/**` entry is the safe form. |
| Site URL changed to the new app's origin | Harmless while the old origin stays allow-listed; combined with the row above, old emails point at the new origin with a broken path. Any template using `{{ .SiteURL }}` switches app. |
| Templates changed to the new app's shape, `{{ .SiteURL }}/auth/confirm?token_hash=...&type=...` | The old app has no `/auth/confirm`: 404 on the old origin. If Site URL is the new origin, old-app sign-ups and resets land in the new app and lose `next` and `flow`. |
| Templates changed back to `{{ .ConfirmationURL }}` | Links work only in the browser that started the flow (PKCE `code`, `callback/route.ts:31`); opening the email on another device gives `expired-link`; link scanners can burn the token. |
| `type` in a template changed to anything other than `signup`, `email`, `recovery` | `expired-link` (`callback/route.ts:29`). A token-hash recovery link must carry `type=recovery`: `flow=recovery` with any other type is rejected, and only `type=recovery` sets the cookie that unlocks the new-password page (`callback/route.ts:12,38-52`). |
| Custom SMTP removed or changed | Old confirmation and recovery emails stop or come from a different sender. Built-in sender limits: see `docs/notes/SUPABASE_NOTES.md` 2.9-2.11. |
| Click tracking turned on at the SMTP provider | Rewritten links lose their parameters (`docs/RUNBOOK.md:36`). |
| A Send Email Hook is enabled | Supabase stops rendering templates; the hook receives the old app's `signUp` / `resetPasswordForEmail` requests too and must produce the old link shape. |
| "Confirm email" turned off | The old form handles an immediate session (`auth-form.tsx:85-88`). Admin allowlisting still needs `email_confirmed_at` (`session.ts:30-31`). |
| Sign-ups disabled | Old sign-up form fails with a generic error (`auth-form.tsx:77-83`). |
| Stricter password rules | The old UI only enforces length >= 8; Supabase's `weak_password` is shown as "Choose a stronger password". |
| Legacy API keys disabled, JWT secret rotated | Old app stops working until its three Supabase variables are updated and it is redeployed. Key format in use: UNVERIFIED. |
| `public` removed from the Data API exposed schemas, or no longer the default schema | Every old-app query fails (all `.from()` / `.rpc()` calls target `public` without naming a schema). |

The new design (app-sent emails through `auth.admin.generateLink()`, links to the new app's own `/auth/confirm`,
`docs/ARCHITECTURE.md` section 7) needs none of these changes. Keep it that way until the old app is retired.

### 4.5 Cross-app effects on the same accounts

| Old-app behaviour | Effect on the new app |
|---|---|
| `client.auth.signOut()` with default scope (`src/components/account/account-dashboard.tsx:64`) | Revokes all of that user's sessions, including the new app's |
| `updateUser({ password })` after recovery (`update-password/action.ts:23`) | Revokes the user's other sessions (`docs/notes/SUPABASE_NOTES.md` section 0, item 4) |
| `resetPasswordForEmail` / `resend` | Replaces any outstanding recovery or confirmation token the new app generated for that user, and vice versa (same file, item 10) |
| Account deletion | Hard delete of the identity (2.5) |
| Sign-up through the old UI | Creates the same `auth.users` row the new app will see; no `intel` profile until first visit |

### 4.6 How Resend is used

`src/lib/email/mailer.ts` (109 lines) is the only Resend caller:

```ts
new Resend(env.EMAIL_API_KEY)                                                   // :7-11, from = env.EMAIL_FROM
client.emails.send({ from, to, subject: `Legiit Intelligence Alert: ${searchName}`, html }, { idempotencyKey })   // :52-65  digest
client.emails.send({ from, to: [...ADMIN_EMAILS], subject, text })               // :98-103 ops alert (xAI credit exhaustion, worker.ts:136-139)
```

- Each digest send inserts a `provider_usage` row `{provider: "email", endpoint: "resend/emails", operation: "saved_search_digest"}`
  without awaiting it (`mailer.ts:67-78`).
- No auth email, no welcome email, no unsubscribe link or `List-Unsubscribe` header, no webhook, no suppression handling. The digest
  footer links to `/saved`.
- Production has no Resend key **[live]**, so nothing has been sent from the current deployment. The Resend account's verified
  domains and sending history are UNVERIFIED; the code default sender domain is `legiitintelligence.com`.

---

## 5. How the old app called xAI

Base URL `https://api.x.ai/v1`, default model `grok-4.20-0309-non-reasoning`
(`src/lib/providers/xai-grok/client.ts:20-21`). Two endpoints: Responses with the `x_search` tool for anything that touches X, and
Chat Completions for analysis. No streaming, no `store`, no `reasoning`, no `prompt_cache_key`, no `x-client-request-id`.

### 5.1 Responses request (every X retrieval; `client.ts:305-344`)

```ts
const xSearchTool: Record<string, unknown> = { type: "x_search" };
// optional: from_date / to_date as "YYYY-MM-DD" (ISO string sliced to 10 chars), allowed_x_handles (first 20)

fetch("https://api.x.ai/v1/responses", {
  method: "POST",
  headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
  body: JSON.stringify({
    model,                                  // grok-4.20-0309-non-reasoning
    tool_choice: "required",
    instructions,                           // per-method system text
    input: prompt,                          // plain string
    tools: [xSearchTool],
    max_turns: maxTurns ?? 1,               // 1 everywhere; policy maxSearchTurns may raise search calls to 2
    text: { format: { type: "json_schema", name, strict: true, schema } },
  }),
  cache: "no-store",
  signal: AbortSignal.timeout(timeoutMs ?? 22_000),
});
```

Response fields the code reads (`client.ts:125-156,595-600`): `output_text`; `output[].content[].text`;
`output[].content[].annotations[]` where `type === "url_citation"` (`url`); top-level `citations[]`;
`usage.input_tokens`, `usage.input_tokens_details.cached_tokens`, `usage.output_tokens`,
`usage.output_tokens_details.reasoning_tokens`, `usage.cost_in_usd_ticks`,
`usage.server_side_tool_usage_details.{x_search_calls, x_posts_fetched, x_users_fetched}`; `error` (string or `{message}`).

### 5.2 Structured output schemas

```jsonc
// POST_ITEM_SCHEMA (client.ts:39-84): every key required, additionalProperties false
{ "external_id": "string", "url": "string", "author_username": "string",
  "author_display_name": "string|null", "author_bio": "string|null", "author_followers_count": "integer|null",
  "text": "string", "language": "string",
  "content_format": "text|image|video|link|thread|poll|quote|other",
  "post_type": "original|reply|quote|repost",
  "impressions": "integer|null", "likes": "integer|null", "replies": "integer|null",
  "reposts": "integer|null", "quotes": "integer|null", "bookmarks": "integer|null" }
// XAI_POSTS_JSON_SCHEMA (client.ts:86-96):   { "posts": [POST_ITEM] }
// XAI_PROFILE_JSON_SCHEMA (client.ts:98-123): { found, protected, username, display_name, bio,
//                                               followers_count, following_count, post_count, verified_type }
```

The schema has **no** `published_at`: the publication time is computed from the status id (5.4).

### 5.3 The five retrieval methods

| Method (lines) | `operation` | Tool config | Schema name | Instructions (key sentences, verbatim) | Limits |
|---|---|---|---|---|---|
| `searchPosts` (647-721) | `xai_search_posts` | `from_date` = max(requested start, since-id time, 7 days ago at 00:00 UTC); optional `to_date` | `x_posts_payload` | "Execute ONE focused x_search call (x_semantic_search or x_keyword_search; do NOT call x_thread_fetch) to retrieve up to N real, recent, public ENGLISH X posts matching the topic." / "Keep each post \"text\" verbatim up to the first 380 characters" / "Copy exact observed impressions, likes, replies, reposts, quotes, bookmarks, and author_followers_count ONLY when explicitly shown in x_search results; otherwise return null." With a performance goal it adds "rank concrete examples with the strongest observed response first, such as 10000 observed views, 500 observed likes, or 100 observed reposts" (669). | N = 5..12, default 8; `nextToken` always null (no pagination) |
| `lookupProfileByUsername` (723-855) | `xai_lookup_profile` | none (no handle filter) | `x_profile_payload` | "You MUST invoke x_user_search via the x_search tool to fetch live public X profile data for @handle." / "NEVER answer from memory." | Rejects the answer when `x_users_fetched === 0` (743-746) |
| `lookupProfilesByIds` (857-929) | `xai_batch_lookup_profiles` | sequential single lookups | same | same | max 5 handles |
| `getUserTimeline` (931-988) | `xai_user_timeline` | `allowed_x_handles: [handle]`, `from_date` 30 days ago | `x_timeline_payload` | "Use a handle-scoped keyword or semantic call. Do not use x_thread_fetch for this timeline lookup." | N = 5..12, default 10; optional up to 6 anchor ids |
| `batchLookupPosts` (990-1057) | `xai_batch_lookup_posts` | none | `x_refresh_posts_payload` | "Use x_thread_fetch via x_search to fetch each exact status at the listed permalink." Prompt lists `https://x.com/i/status/<id>` lines. | max 6 ids; `unavailablePostIds` always `[]`: "A missing result cannot confirm removal." (1052-1053) |

`sanitizeXSearchQuery()` strips web-style operators (`site:`, `after:`, `min_faves:`, `OR` chains) before searching
(`src/lib/intelligence/engine.ts:860-871`; `docs/LIVE_ACCEPTANCE_RESULTS.md:80`).

### 5.4 Validation applied to every returned post (`normalizeFromGrokOutput`, `client.ts:409-645`)

1. If usage reports `x_posts_fetched === 0`, the whole answer is discarded as model memory (436-439).
2. `language` must match `^(en([-_][a-z]{2})?|eng|english)$` (463).
3. `external_id` must match `^[1-9]\d{4,18}$` (162-165) and be unique in the batch.
4. **`published_at` is derived from the Snowflake id**: `(BigInt(id) >> 22n) + 1288834974657` ms (35, 215-220); ids shorter than 16
   digits and times outside the requested window are rejected (473-475).
5. Handle must match `^[a-z0-9_]{1,15}$` and not be `i` (479).
6. The model's `url` must parse to the same id and, if it names an author, the same handle (482-484).
7. **Citation cross-check**: the id must appear in a `url_citation` annotation or in `citations[]`. If any citation for that id
   names an author it must be this author; if all citations are the neutral `x.com/i/...` form, the first one is accepted (486-491).
   A neutral citation therefore proves the post exists, not who wrote it.
8. Empty `text` rejected (493-494).
9. Stored shape: author id `handle:<lowercase username>` (497), `canonicalUrl` = the citation URL (563),
   `metrics.observedAt` = request time (577), `conversationId` and `referencedPostExternalId` always null, `entities.urls` always
   empty, `hasMedia` inferred from the model's `content_format` (556-575), `provenance = {provider: "xai_grok", endpoint,
   fetchedAt, citationUrl}` (586-591).

### 5.5 Chat Completions (analysis)

`POST https://api.x.ai/v1/chat/completions` with
`{model, temperature, max_tokens?, response_format: {type: "json_object"}, messages: [system, user]}`
(`callGrokStructuredJson`, `src/lib/intelligence/grok-json.ts:49,137-154`; an older helper `callGrokJson`,
`src/lib/ai/client.ts:75,145-154`, temperature 0.1). Not strict JSON Schema: output is extracted with `extractJsonObject`
(`grok-json.ts:30,227`) and validated with Zod. Defaults: temperature 0.2, timeout 25 s (`grok-json.ts:145,154`). Results can be
cached in `ai_classification_cache` (`grok-json.ts:81,232`).

| `operation` | Where | Settings |
|---|---|---|
| `intelligence_plan_intent` | `src/lib/intelligence/engine.ts:999` | cache prompt version `intent-plan-v7` (`:1008`); runs before the collection gate (`:1171`) |
| `intelligence_semantic_relevance_gate` | `engine.ts:647-750` | temperature 0.05, `max_tokens` 2200, timeout 14 s (`:693-696`), first 24 candidates with text cut to 380 characters (`:678-684`); accept iff `satisfiesObjective && score >= 60 && level in (central, supporting)` (`:726-739`) |
| `intelligence_synthesize_report`, `..._retry` | `engine.ts:1612` | findings kept only when they cite qualified sources (`src/lib/intelligence/evidence.ts:50-60`) |
| `intelligence_generate_original_content` | `src/lib/intelligence/content-generator.ts:104-129` | temperature 0.55, `max_tokens` 4000, timeout 15 s; output URLs filtered against the supplied source set |
| `creator_ai_assessment` | `src/lib/ai/client.ts:296-358` | sources passed as `<untrusted_post id="S1" ...>` blocks |
| `topic_classification_batch` | `src/lib/ai/client.ts:376-431` | no caller enqueues it |

Untrusted post text is wrapped in `<untrusted_post>` tags after `sanitizeUntrustedPostForPrompt()` (`src/lib/ai/client.ts:34-42`),
with a system rule to ignore instructions inside posts.

### 5.6 Cost recording

- `actual_cost_usd = usage.cost_in_usd_ticks / 1e10` (`docs/COST_AUDIT.md:23,61`), stored in `public.provider_usage` by
  `recordProviderUsage()` (`src/lib/ingestion/pipeline.ts:68-121`) with `cost_source` `provider_reported`, `estimated` or `cached`.
- Fallback estimate (`src/lib/intelligence/model-router.ts:15-31,59-104`): USD per 1M tokens input / cached / output:
  `grok-4.20*` and `grok-4.3` 1.25 / 0.20 / 2.50; `grok-4.5` 2.00 / 0.30 / 6.00; `grok-4.6`, `grok-4.7` 2.00 / 0.50 / 6.00; plus
  `$0.005` per X post fetched and `$0.01` per profile fetched.
- Attribution columns: `operation`, `agent_type`, `job_id`, `user_id`, `session_id`. Observed `agent_type` values:
  `background_discovery`, `background_creator_timeline`, `background_metrics_refresh`, `background_compliance`,
  `background_worker`, `user_creator_request`, `user_research`, `agent_<briefing_type>`, `admin_smoke_test`, `user_profile_grader`,
  `user_content_generation`; backfilled rows use `user_research_ai`, `creator_lookup`, `x_search_research` (0008:38-46).
- Known gaps: rows before 0008 hold the real cost in `estimated_cost_usd` (backfilled at 0008:27-47); the admin overview sums
  `estimated_cost_usd` (`src/app/api/admin/overview/route.ts:103`); a failed search is logged with cost 0 even though xAI may have
  billed it (`src/lib/jobs/worker.ts:262-280`); an early bug dropped "~12-15" chat rows (`docs/COST_AUDIT.md:24`).

### 5.7 Error mapping (`client.ts:360-404`)

| HTTP | Code | Retryable |
|---|---|---|
| 429 | `RATE_LIMITED` (uses `retry-after`, default 60 s) | yes |
| 402, or 403 whose message matches `/credits\|spending limit\|balance/i` | `CREDITS_EXHAUSTED` | no; halts the worker batch |
| 401 | `UNAUTHORIZED` | no |
| other 403 | `ENTITLEMENT_DENIED` | no |
| 5xx | `UPSTREAM_SERVER_ERROR` | yes |
| other 4xx | `UPSTREAM_BAD_REQUEST` | no |

### 5.8 Empirical observations recorded by the old team **[old-doc]**

All measured 2026-12-09 on `grok-4.20-0309-non-reasoning`; none re-run for this audit.

**Capabilities and limits (`docs/XAI_GROK_CAPABILITIES.md`)**

| Observation | Line |
|---|---|
| Post search returned 6 real posts with `url_citation` annotations and live metrics, "$0.062 / call"; `author_followers_count` "often null in post search; enriched via `x_user_search`" | 9 |
| Profile lookup needs `tool_choice: "required"` and no `allowed_x_handles` filter; one lookup reported `x_users_fetched: 3`, `followers_count: 999102`, "$0.035 / call"; `following_count`, `post_count`, `listed_count`, `account_created_at` unavailable | 10 |
| Timeline via `allowed_x_handles: [handle]` ("supports up to 20 handles"): `x_posts_fetched: 6`, "6/6 posts matched citation annotations", "$0.041 / call" | 11 |
| `x_thread_fetch` refresh of status `2130239484029816883` three minutes later: "impressions: 14569 -> 14607, likes: 159 -> 160, bookmarks: 355 -> 356", "$0.027 / call" | 12 |
| "Without it [`tool_choice: "required"`], profile lookups can answer from stale pretraining memory (`x_users_fetched: 0`)." | 16 |
| "Without it [strict structured output], `x_search` returns narrative Markdown instead of machine-parseable JSON." | 17 |

**Cost and efficiency (`docs/COST_AUDIT.md`, audit date December 9, 2026)**

- "60 HTTP 200 calls totaling $4.419380 actual provider-reported USD"; "~$4.94 across ~68 live calls, which exhausted the initial ~$5
  xAI credit balance" (23-25).

| Operation | Calls | Cost | Share | Avg / call | Avg latency | Returned |
|---|---:|---:|---:|---:|---:|---:|
| `xai_search_posts` | 41 | $3.732555 | 84.46% | $0.0910 | 15,279 ms | 251 |
| `xai_user_timeline` | 7 | $0.435158 | 9.85% | $0.0622 | 12,951 ms | 57 |
| `xai_lookup_profile` | 7 | $0.235654 | 5.33% | $0.0337 | 1,708 ms | 7 |
| `intelligence_semantic_relevance_gate` | 3 | $0.012467 | 0.28% | $0.0042 | 2,140 ms | 3 |
| `intelligence_plan_intent` | 2 | $0.003546 | 0.08% | $0.0018 | 1,450 ms | 2 |
| Total | 60 | $4.419380 | 100% | $0.0737 | | 320 |

(lines 31-36)

- "99.64% ($4.4034) of logged spend was `/v1/responses`"; chat completions "0.36% ($0.0160)" (38).
- Waste: parser bug "10" calls "$1.025857", "0 posts saved"; 60 s timeout tests "26" calls "$1.544001"; cron worker "22" calls
  "$1.753136", "173 fetched / 164 unique ingested"; grader "2" calls "$0.096386" (44-47).
- Unit cost: "$0.0155 / unique post ($0.0210 / unique creator)"; productive only "$0.0113 / unique post"; "14 zero-result calls
  totaling $1.1986 / 27.1% waste" (52-53).
- Duplicates: "299 `post_metrics` snapshots across 285 unique posts = 14 duplicate post observations (4.68% duplicate rate)";
  discovery "4 duplicates out of 120 fetched (3.33%)" (54).
- Two parallel searches "~$0.18"; `maxTurns: 2` "~$0.12/call" versus `maxTurns: 1` "~$0.065" (68).
- Removing 3 automatic `author_timeline` jobs per discovery saved "~$0.29 per discovery batch"; "cancelled 24 queued backlog jobs" (72).
- Background burn "~$35-$57/day ($1,050-$1,700/mo)" before, "~$0.85-$1.20/day (~$26-$36/mo)" after, "~97% reduction" (74).
- Pricing quoted there: `x_search` "$5.00 / 1,000 X posts fetched ... not deduplicated across calls"; profiles "$10.00 / 1,000";
  Batch API "20% discount" (15-17).

**Live acceptance run (`docs/LIVE_ACCEPTANCE_RESULTS.md`, verified 2026-12-09, "historical measurements from the previous product version")**

- Coverage afterwards: "678 active verified public English X posts, 529 active discovered creators, 3 live autonomous homepage
  briefings, 32 research sessions, 43 research turns, 46 deduplicated queries, 4 active cached reports" (9).
- Relevance: "11-12 verified central SEO posts ... 9 off-topic posts filtered out before ranking" (19); a browser run returned
  "12 verified relevant sources (6 off-topic rejected)" (51). Roughly one third to one half of what Grok returned for a plain topic
  query was off-topic.
- **Metric availability: "followers: Unavailable across 12/12 posts" and "Views, likes, replies, reposts, and bookmarks unavailable
  for 8 of 12 posts" (28).**
- Multi-turn: turn 1 "$0.176, 43.8s"; follow-up "$0.0112, 17.4s"; 5 drafted posts "$0.0162, 14.8s" (24).
- Refinement after a deliberately bad query recovered "7 verified technical SEO posts in 47.4s ($0.1137)" (25).
- Background growth "285 posts / 210 creators -> 678 posts / 529 creators" (26).
- Reuse: "$0.255 -> $0.0927 (-64%)", "59s -> 29s (-51%)" (27).
- Briefings: "$0.248008 / 46.2s", "$0.242264 / 50.2s", "$0.195604 / 48.6s" (38-40).

| Operation | Cost | Latency | Line |
|---|---|---|---|
| Fresh user query (2 parallel searches + relevance + report) | $0.1466 - $0.2550 | 41 - 49 s | 65 |
| Query reusing 6 stored posts + 1 live search | $0.0927 | 29.0 s | 66 |
| Round-2 refinement recovery | $0.1137 | 47.4 s | 67 |
| Follow-up turn on session evidence | $0.0112 - $0.0118 | 15 - 17 s | 68 |
| Turn generating 5 posts | $0.0162 - $0.0189 | 14.8 - 20.4 s | 69 |
| 3 drafts from one opportunity | $0.0073 | 14.6 s | 70 |
| One homepage briefing | $0.1956 - $0.2480 | 46 - 50 s | 72 |
| Post-refill total | $5.729809; all-time "$10.149189" | | 73 |

- Fixes made during that run: snake_case versus camelCase report keys; `max_tokens` headroom "1100 / 2200 / 4500 / 4000"; the
  380-character cap "cutting search latency ~50% and search cost ~40%"; query sanitising (79-80).
- A generated draft example was titled "My Founder Hook Tests: From 800 Reach to 14.2K" (52): first-person results with invented
  numbers. The current drafting prompt forbids this (`src/lib/intelligence/content-generator.ts:114-122`).

### 5.9 How this lines up with `docs/notes/XAI_NOTES.md`

| Open point in XAI_NOTES | Legacy evidence |
|---|---|
| S1: does `tool_choice: "required"` with `x_search` still finish? | The old app used exactly `tool_choice: "required"`, `max_turns: 1`, strict `json_schema` on `grok-4.20-0309-non-reasoning` for every retrieval and logged at least 60 successful calls plus 730 ingested posts. It works on that model. Behaviour on `grok-4.7` is still UNVERIFIED. |
| 0.8 / S6: are engagement metrics real data? | Partly. The thread-fetch refresh shows counts moving plausibly within 3 minutes (5.8), which a memorised answer would not. But in topic search 8 of 12 posts had no metrics and 12 of 12 had no follower count. Expect metrics mainly from handle-scoped and thread-fetch calls. Still a transcription: nothing in the response verifies a number. |
| 0.2: "One search returns at most 10 posts" | The old code asked for up to 12 (`maxResultsPerSearch` 5-12). Requests above 10 cannot be satisfied by one search. |
| Dates must be `YYYY-MM-DD` | The old code already sliced ISO strings to 10 characters (`client.ts:306-310,680-681`). |
| Reading one known post bills the whole thread | Consistent with "$0.027 / call" for a single status and with the instruction to omit surrounding thread material (`client.ts:1034`). |
| `max_turns` is not a strict limit | The old docs report cost per call, not `x_search_calls` per call, so they neither confirm nor refute it. Check `provider_usage.x_search_calls` (3.8). |

---

## 6. Data quality of the historical research data

### 6.1 Where it lives and how big it is

| Data | Table | Volume |
|---|---|---|
| Posts | `public.posts` | 730 active **[live]** |
| Creators | `public.profiles` | 572 active **[live]**; about 1.28 posts per creator |
| Post metric snapshots | `public.post_metrics` | about 1.05 per post on 2026-12-09 ("299 ... across 285", `docs/COST_AUDIT.md:54`); current count UNVERIFIED |
| Creator snapshots | `public.profile_metrics` | one per ingest of a profile |
| Performance proof | `posts.provenance -> 'performanceQualification'` | count UNVERIFIED; expected to be a small minority |
| Legacy scores | `public.scores` | one per post and formula version |
| Topic links | `public.post_topics` | mostly `classifier_source = 'keyword'`, `confidence = 0.65` |
| Research output | `research_sessions`, `research_turns`, `intelligence_briefings` | 32 sessions, 43 turns, 3 briefings on 2026-12-09 **[old-doc]** |

Collection window: the first logged calls in the cost audit are timestamped `08:21-08:35 UTC` (`docs/COST_AUDIT.md:44`, audit dated
December 9, 2026) and the newest post row was created 2026-12-09T16:32Z **[live]**. The whole corpus appears to come from roughly
one day of collection through one model with a 7-day search window (first ingest date UNVERIFIED; check A below returns it). It
is a sample of one week of X, not a history.

### 6.2 Field-by-field trust

| Field | How it was produced | Trust |
|---|---|---|
| `posts.external_id` | Model output, accepted only if the same id appears in an xAI citation (5.4 step 7) | High that the post existed |
| `posts.published_at` | Computed from the id | High |
| `posts.canonical_url` | The citation URL | High; may be the neutral `https://x.com/i/...` form with no handle |
| Author (`profiles.username`, `posts.author_external_id`) | Model output; verified only when a citation names the handle, the result came from a handle-scoped timeline, or a later re-check matched text | Medium; unverified where the citation is neutral |
| `profiles.external_id` | `handle:<lowercase username>`, **not** X's numeric user id | A renamed account becomes a new creator; a reused handle merges two people |
| `posts.text` | Model transcription, cut at about 380 characters | Medium; truncated; never the full thread |
| `latest_*`, `post_metrics.*` | Model transcription "only when explicitly shown", otherwise null | Low to medium; frequently null; a single observation per post |
| `post_metrics.observed_at`, `latest_metrics_observed_at` | The app's request time (or the proof's `observedAt`) | Fine as "seen at" |
| `profiles.followers_count` | From post search (usually null) or from `x_user_search` (better) | Low unless `provenance` shows a profile lookup |
| `profiles.bio`, `display_name`, `verified_type` | Model transcription; bio cut to under 100 characters | Low |
| `following_count`, `post_count`, `listed_count`, `account_created_at` | Never available | Empty |
| `content_format`, `post_type`, `has_media`, `media_types` | Model's classification | Low |
| `conversation_id`, `referenced_post_external_id`, `entities.urls`, `embedding` | Never populated | Empty |
| `post_metrics.source_provider` | Written as `xai_grok` (`src/lib/ingestion/pipeline.ts:199`); the column default `x_official` is wrong for any row that omitted it | Check |
| `scores.outlier_score` and friends | Legacy formula needing 10 same-author samples (`src/lib/scoring/engine.ts:3-5,124-255`); with 1.28 posts per creator it is almost never computable. The current app ignores the stored value on read and substitutes the proof's baseline multiple or null (`src/lib/search/performance.ts:33-47`) | Do not use |
| `post_topics` with `keyword` | Stamped with the topic of the discovery query that found the post (`pipeline.ts:465-476`, `worker.ts:309-313,484-487`), not a per-post classification | Do not use |

Write behaviour that damages history: the post upsert overwrites every column including `provenance` on conflict
(`pipeline.ts:427-454`), so an unfiltered re-ingest (grader, creator request) can erase a stored proof; qualified posts have
their `latest_*` values pinned to the proof while later snapshots still append (`pipeline.ts:234-246`).

### 6.3 How posts were validated: the current qualification rules

Two unrelated engines exist. Only the first is used for recommendations today.

**A. Performance qualification** (`src/lib/intelligence/performance-proof.ts:8-17`, `src/lib/intelligence/performance.ts:122-229`,
described in `docs/RESEARCH_EVIDENCE.md:7-9`):

```ts
SMALL_CREATOR_FOLLOWER_LIMIT = 25_000; MINIMUM_COMPARABLE_POSTS = 3; MINIMUM_BASELINE_MULTIPLE = 3;
PERFORMANCE_RULES = { views:   { relativeFloor: 1_000, absoluteFloor: 10_000, audienceRatio: 3 },
                      likes:   { relativeFloor: 100,   absoluteFloor: 500,    audienceRatio: 0.05 },
                      reposts: { relativeFloor: 30,    absoluteFloor: 100,    audienceRatio: 0.02 } };
```

1. Must have passed relevance (score >= 60, central or supporting), have an observation time, consistent counts (no count above
   views) and, if views are known, views >= 1,000; and at least one metric at its `relativeFloor`. Otherwise gap `metricFloor`
   (`performance.ts:132-138`).
2. Author must be verified (`authorUnverified` otherwise, `performance.ts:143-148`).
3. Route `creator_baseline`: at least 3 comparable posts by the same author, same `content_format` and `post_type`, published
   **before** the target within 30 days, observed at an age between the target's age and that age plus `max(4 h, age / 2)`
   (`performance.ts:153-164`); the target must be >= 3x their median and >= the relative floor.
4. Route `absolute_threshold`: only when the follower count is known and <= 25,000: value >= the absolute floor and >=
   followers x ratio (`performance.ts:213-223`).
5. Otherwise gap `audienceUnverified` or `comparisonUnavailable` (`performance.ts:224-228`).

The proof is stored as `posts.provenance.performanceQualification` = `{version: 1, metric, value, floor, followers, method,
comparator?: {median, multiple, sampleSize, sourceUrls, minAgeHours, maxAgeHours}, observedAt, authorUsername, authorVerification,
postId, ...}` and re-validated on read by `isPerformanceQualification()` (`performance-proof.ts:52-103`).

**B. Legacy scoring** (`src/lib/scoring/engine.ts`): `FORMULA_VERSION "v1.0.0"`, `MIN_OUTLIER_SAMPLES = 10` (`:3-5`). Still computed
and stored in `public.scores` for every ingested post (`src/lib/ingestion/pipeline.ts:486-489,508-564`). On read the current code
no longer trusts it for "outlier": the `outlier_desc`
sort, the `minOutlier` filter and the leaderboard use the proof's `comparator.multiple` (`src/lib/search/filters.ts:570-598`,
`src/lib/search/details.ts:351-400`), and the displayed outlier figure is replaced by that multiple or null
(`src/lib/search/performance.ts:33-47`). The stored velocity and acceleration values are still used for the "Fastest Velocity" and
"Accelerating" sorts and filters (`filters.ts:577-611`). A proof made by the audience route has no comparator, so such posts sort
last and show no multiple.

How a stored proof is re-checked on read: `indexedPerformanceQualification()` requires the proof to parse, to name this post, and
to still match the row's `latest_*` values and `latest_metrics_observed_at` (`src/lib/search/performance.ts:5-31`). This is why
qualified rows keep their metrics pinned (6.2).

### 6.4 Known failure classes and their root causes

**"Gardening posts for SEO" (off-topic results)**

- The launch test itself was written against it: "verify genuinely relevant SEO findings with zero unrelated gardening, generic
  marketing, or hashtag-spam content" (`docs/LAUNCH.md:13`), and the relevance prompt still names it: "unrelated industry (e.g.
  gardening/crypto pump when researching SEO)" (`src/lib/intelligence/engine.ts:702`).
- Root causes:
  1. Background discovery queries are the first three non-stopword words of a topic **name** plus one generic variant
     `"<term> framework playbook case study lessons"` (`src/lib/discovery/scheduler.ts:11-34`). "AI Tools & Workflows" becomes
     "AI Tools Workflows" (`tests/integration/ingestion-and-rbac.test.ts:17-29`).
  2. The first production ingest had no gate at all: "173 fetched / 164 unique ingested" (`docs/COST_AUDIT.md:46`). Those rows
     are still in the index.
  3. Every ingested post was stamped with the query's topic at confidence 0.65 (6.2).
  4. Three paths still ingest whole timelines with no relevance or performance check: creator requests
     (`worker.ts:585-591`), the public grader (`src/app/api/grader/route.ts:63-69`), private analytics.
  5. Relevance is one non-strict LLM call per batch of up to 24 candidates (`json_object` + Zod, `engine.ts:678-696`), and its
     verdict is the only topical test: a loosely related post the model calls "central" is accepted and nothing double-checks it.
     A failed call does not let junk through (nothing from that batch is accepted, `engine.ts:1297-1319`; the customer reads
     "their relevance could not be checked", `engine.ts:1745`); it produces an empty answer instead.
  6. Stored posts are found again through plain English full-text search on `posts.text`
     (`src/lib/search/filters.ts:473-478`), which matches words, not meaning.

**"11 views" (weak posts recommended)**

- Regression fixtures describe the failure exactly:
  - `tests/e2e/app.spec.ts:63-75,90-92,115`: a post with `impressions: 11`, `likes: null`, yet `relevanceLevel: "central"`,
    `relevanceScore: 95`, `satisfiesObjective: true`; a finding that cites it ("Unqualified promotion") must not be shown.
  - `tests/unit/performance-qualification.test.ts:96-111`: 78 views, 11 views, no metrics, 550 likes on 78 views, 500 likes on 500
    views and a missing observation time are all rejected before any paid lookup.
  - `tests/unit/indexed-performance.test.ts:61-82`: a row with stored legacy `outlier_score: 42` but no valid proof must not appear
    as a standout, and legacy outlier values must never be displayed as proof.
- Root causes:
  1. Until the redesign, topical relevance was the only acceptance test, and performance was deliberately kept out of it: "NEVER
     reject a genuinely on-topic, substantive post just because its likes, views, replies, or follower count are modest or
     unavailable" (`engine.ts:703`); the planner was forbidden to use numeric thresholds (`engine.ts:1021`); the old team recorded
     this as a fix, "Protected Topical Relevance From Arbitrary Metric Cutoffs" (`docs/LIVE_ACCEPTANCE_RESULTS.md:82`). A
     perfectly on-topic post with 11 views therefore reached the report as evidence.
  2. Metrics were missing for most search results (5.8), and "missing" was treated as acceptable rather than as "unknown".
  3. The stored legacy outlier value is a ratio against a handful of the creator's own posts and says nothing about reach. The
     regression test above implies it was once shown as proof **[inference]**; the earlier code is not in the clone.
  4. Any ordering (engagement with nulls last, recency) always puts something first, even when every candidate is weak. Nothing
     said "there is no strong example here".

**Other weaknesses to keep in mind**

- One snapshot per post: no growth curve, so "velocity" and "acceleration" in the old UI are almost always empty.
- The comparison window in rule 3 is so narrow that a baseline rarely exists; with follower counts mostly unknown, rule 4 rarely
  applies either. The result is the opposite failure, nothing qualifies (7, row 4).
- Tombstones are manual only; the daily compliance job cannot detect deletions (3.4).
- Drafted content in `research_turns.generated_content` from before the prompt fix can contain invented first-person numbers.

### 6.5 Integrity checks to run before reusing any legacy row (read-only)

```sql
-- A. Posts: shape, provenance, plausibility
select
  count(*)                                                                             as posts,
  count(*) filter (where pl.slug <> 'x')                                               as not_x,
  count(*) filter (where po.deletion_state <> 'active')                                as not_active,
  count(*) filter (where po.external_id !~ '^[1-9][0-9]{15,18}$')                      as bad_id,
  count(*) filter (where po.language <> 'en')                                          as not_english,
  count(*) filter (where po.provenance->>'provider' is distinct from 'xai_grok')       as not_from_grok,
  count(*) filter (where po.provenance->>'citationUrl' is null)                        as no_citation,
  count(*) filter (where po.canonical_url not like 'https://x.com/%/status/' || po.external_id) as url_id_mismatch,
  count(*) filter (where po.canonical_url like 'https://x.com/i/%')                    as author_not_proven_by_url,
  count(*) filter (where po.post_type <> 'original')                                   as not_original,
  count(*) filter (where length(po.text) >= 379)                                       as text_probably_truncated,
  count(*) filter (where po.latest_impressions is null)                                as no_views,
  count(*) filter (where po.latest_impressions is null and po.latest_likes is null and po.latest_reposts is null) as no_metrics,
  count(*) filter (where po.latest_impressions < 1000)                                 as views_under_1000,
  count(*) filter (where po.latest_impressions is not null and greatest(coalesce(po.latest_likes, 0), coalesce(po.latest_reposts, 0),
        coalesce(po.latest_replies, 0), coalesce(po.latest_quotes, 0), coalesce(po.latest_bookmarks, 0)) > po.latest_impressions)
                                                                                       as contradictory_counts,
  count(*) filter (where po.provenance ? 'performanceQualification')                   as has_proof,
  count(*) filter (where po.provenance->'performanceQualification'->>'method' = 'creator_baseline')   as proof_baseline,
  count(*) filter (where po.provenance->'performanceQualification'->>'method' = 'absolute_threshold') as proof_absolute,
  min(po.published_at) as first_published, max(po.published_at) as last_published,
  min(po.created_at) as first_ingested, max(po.created_at) as last_ingested
from public.posts po join public.platforms pl on pl.id = po.platform_id;

-- B. published_at must equal the time encoded in the id (tolerance 1 s); expect 0
select count(*) as published_at_not_from_id
from public.posts
where external_id ~ '^[1-9][0-9]{15,18}$'
  and abs(extract(epoch from published_at) * 1000 - (floor(external_id::numeric / 4194304) + 1288834974657)) > 1000;

-- C. Stored proofs: list them and flag proofs whose value no longer equals the stored metric
select po.external_id, po.canonical_url, q->>'method' as method, q->>'metric' as metric,
       (q->>'value')::bigint as proof_value, (q->>'floor')::bigint as floor, q->>'followers' as followers,
       q->>'authorVerification' as author_verification, q->'comparator'->>'multiple' as multiple,
       q->'comparator'->>'sampleSize' as sample_size, q->>'observedAt' as observed_at,
       case q->>'metric' when 'views' then po.latest_impressions when 'likes' then po.latest_likes
                         when 'reposts' then po.latest_reposts end as stored_value
from public.posts po cross join lateral (select po.provenance->'performanceQualification' as q) x
where po.provenance ? 'performanceQualification' and po.deletion_state = 'active'
order by proof_value desc;

-- D. Snapshot depth and provider labels
select snapshots, count(*) as posts
from (select post_id, count(*) as snapshots from public.post_metrics group by 1) s group by 1 order by 1;
select source_provider, count(*) from public.post_metrics group by 1;

-- E. Creators
select count(*)                                                                      as profiles,
       count(*) filter (where external_id !~ '^handle:[a-z0-9_]{1,15}$')             as unexpected_id_shape,
       count(*) filter (where username_lower is distinct from substr(external_id, 8)) as handle_mismatch,
       count(*) filter (where followers_count is null)                               as followers_unknown,
       count(*) filter (where deletion_state <> 'active' or is_protected)            as not_public
from public.profiles;
select posts_per_creator, count(*) as creators
from (select author_profile_id, count(*) as posts_per_creator from public.posts where deletion_state = 'active' group by 1) s
group by 1 order by 1;

-- F. Topic links, duplicates, removals
select classifier_source, count(*), round(avg(confidence)::numeric, 2) from public.post_topics group by 1;
select content_hash, count(*) from public.posts group by 1 having count(*) > 1 order by 2 desc limit 20;
select deletion_state, count(*) from public.posts group by 1;
select deletion_state, is_protected, count(*) from public.profiles group by 1, 2;
select request_type, status, count(*) from public.deletion_requests group by 1, 2;

-- G. Research output volume
select (select count(*) from public.research_sessions) as sessions,
       (select count(*) from public.research_sessions where user_id is not null) as account_sessions,
       (select count(*) from public.research_turns) as turns,
       (select count(*) from public.intelligence_briefings where is_active) as active_briefings,
       (select count(*) from public.user_business_profiles) as business_profiles;
```

### 6.6 What to import, and how

| Legacy data | Recommendation | Reason |
|---|---|---|
| Removal list: posts and profiles with `deletion_state <> 'active'` or `is_protected`, plus `deletion_requests` | **Must carry over** as a suppress list keyed by status id and by handle | The old product promised removal within 24 hours (`docs/X_PROVIDER_RIGHTS.md:11`). Re-collecting a removed post in the new app would break that promise. |
| `provider_usage` (xAI rows) | Import or keep queryable as cost history | Only real record of per-operation cost and latency. Use `coalesce(actual_cost_usd, estimated_cost_usd)`. |
| `user_business_profiles` (4 free-text fields) | Import for the same user id | Customer-entered, low risk, saves re-asking. |
| `referrals` and `user_profiles.referral_code` | Import only if the new referral scheme honours `LI########` links already shared | Otherwise old links silently stop crediting. |
| `api_tokens` | Import only if the new API keeps the `li_live_` format and unsalted SHA-256 lookup; otherwise announce and expire | Hash is `sha256(token)` hex; prefix is the first 14 characters. Scopes: `search:read`, `creators:read`, `trends:read`, `posts:read`, `mcp:read`. |
| Posts with a valid version-1 proof (check C) | Import as **leads to re-observe**, labelled legacy, never as verified examples | The proof was built from a single transcribed observation; the rules differ from the new engine's. |
| Other posts and all creator handles | Optional seed list for discovery (handle and status id only) | Identity fields are trustworthy; nothing else is. Re-reading 730 posts through thread fetch would cost money for a one-week sample. |
| `topics` (100 rows) | Use the slug, name and category list as vocabulary if wanted | The list is fine; the discovery queries derived from it were the problem. |
| `research_sessions`, `research_turns` | Do not migrate into the new research tables. Offer a read-only archive or an export if customers ask | Old report JSON shape; many reports predate qualification ("Earlier research"); 32 sessions in total. |
| `saved_searches`, `bookmarks`, `watchlists` | Skip unless check 9 in 2.11 shows real usage | The old app can create saved searches and bookmarks only from pages that are no longer linked and has no page that shows them; watchlists have no UI at all; filters use legacy sort keys such as `outlier_desc`. |
| `post_metrics`, `profile_metrics` | Do not import as observations | One snapshot per post, model-transcribed, frequently null. |
| `scores`, `baselines`, `post_topics`, `discovery_queries`, `query_dedupe_ledger`, `research_semantic_cache`, `ai_classification_cache`, `intelligence_briefings`, `jobs`, `usage_quotas`, `feature_flags`, `system_settings` | Do not import | Derived, stale, empty, or the direct cause of a known failure. |

Import mechanics: read from `public`, write only to `intel`, never alter `public` (`docs/ARCHITECTURE.md` section 5). Mark every
imported row with its origin so it can be excluded from rankings and removed in one statement.

---

## 7. Product and UX lessons

| Problem | Root cause in the old app | Rule for the new app |
|---|---|---|
| **Irrelevant results** | Topic-name keyword queries (`src/lib/discovery/scheduler.ts:11-34`); ungated first ingest (`docs/COST_AUDIT.md:46`); topic stamped from the query, not the post (`src/lib/ingestion/pipeline.ts:465-476`); unfiltered timeline ingests (`worker.ts:585-591`, `grader/route.ts:63-69`); retrieval of stored posts by word match (`src/lib/search/filters.ts:473-478`); a single soft LLM relevance call | Judge relevance per post against the customer's actual question, store the verdict and the reason with the post-topic link, and never let a row enter the shared library without it. No side door for "requested creators". |
| **Weak posts recommended** | Relevance was the only bar and performance was deliberately excluded from it (`engine.ts:703,1021`), so an on-topic post with 11 views became cited evidence (`tests/e2e/app.spec.ts:63-75`); missing metrics were accepted as fine; a stored "outlier" ratio said nothing about reach; every sort order produces a "top" item even when all candidates are weak (6.4) | "Unknown" is not "good". A post with no observed metric can be shown as a topical lead but never as a strong example. Show the measurement and when it was seen next to every recommendation, and say plainly when nothing strong was found. |
| **Influencer domination** | The search prompt asks to "rank concrete examples with the strongest observed response first" using absolute counts (`client.ts:669`); stored candidates ordered by raw engagement (`scheduler.ts:234`, `filters.ts`); the small-creator preference is only the third sort key and applies only when the follower count is known, which it usually is not (`engine.ts:789-817`) | Rank on performance relative to the creator's size or own baseline, obtain the follower count before ranking (a profile lookup, not post search), and reserve explicit room for smaller creators. |
| **Over-restrictive qualification returns nothing** | Baseline needs 3 same-author, same-format, same-type posts inside a narrow age window (`performance.ts:153-164`); the audience route needs a known follower count <= 25,000 (`performance.ts:213-223`); a full brief needs 3 posts from 2 authors (`src/lib/intelligence/evidence.ts:62-65`); briefings need 3 authors (`agents.ts:33`). Typical answer: "No posts met the evidence standard for strong performance." (`engine.ts:1740`). Live symptom: no new post row since 2026-12-09 while collection is on (0.1) | Use tiers instead of a single pass/fail gate (strong evidence, some evidence, topical only), always return the best available material with an honest label, and say what would make it stronger. Measure the pass rate; an empty result is a defect to investigate. |
| **Feed and research disagree** | Five selection rules over one table. (1) Homepage briefings: 3 hard-coded missions on `seo`, `ai-tools`, `founders` (`agents.ts:37-56`) needing 3 independent authors (`agents.ts:33`), unrelated to the customer's own topic. (2) Homepage fallback when no briefing is eligible: up to 3 posts with an audience-route proof observed in the last 24 h (`agents.ts:508-556`, `src/lib/intelligence/qualified-archive.ts:45,61`), so it empties a day after the last qualification. (3) Research: live search then qualification; ideas and standout questions may answer from one example, other questions need 3 posts from 2 authors (`engine.ts:1483-1487`). (4) `/search`: every indexed row by recency, qualified or not (default `recent_desc`, `src/lib/search/filters.ts:95,340`). (5) `/trending`, `/leaderboards`, `/topics/[slug]`: only rows with a proof, ordered by baseline multiple (`src/app/trending/page.tsx:31`, `src/lib/search/details.ts:301,351-360`). The same post can be a standout on one page, absent from the next and unlabelled on a third | One selection, scoring and labelling function used by every surface. The feed is research run in advance on the customer's own topics, not a separate product with its own rules. |
| **Login lands on account settings** | Historical: fixed on 2026-12-09 ("updated post-login/signup redirect to `/`, and aligned Supabase Auth `site_url`", `docs/LIVE_ACCEPTANCE_RESULTS.md:83`); the earlier code is not in the clone (UNVERIFIED). Still present: default destination is `/research`, which only redirects to `/` (`redirects.ts:1`, `research/page.tsx:4`); `/account` sends signed-out visitors to `/auth/login?next=/account` (`src/app/account/page.tsx:17`); the removed OAuth flow defaulted to `/account` (0001:562); with a wrong Site URL or allow-list, Supabase's fallback drops `next` entirely (4.3) | One post-login destination constant, used by sign-in, confirmation and recovery. Honour `next` only for a short allow-list of product pages. Never depend on Supabase's Site URL for where the customer lands. Test confirm and reset links opened in a different browser. |
| **Duplicated pages** | A redesign left the previous product deployed: `/search`, `/trending`, `/topics`, `/topics/[slug]`, `/leaderboards`, `/platforms`, `/developers`, `/referrals`, `/grader`, `/request-creator`, `/creators/[username]`, `/posts/[id]` are reachable but not in navigation (`src/components/layout/site-header.tsx:19-49` links only `/`, `/saved`, `/admin`, `/account`); `/research` is an alias of `/`; two research APIs (`/api/intelligence/research`, `/api/ai/research`); `/saved` is titled "My research" and lists research sessions, while saved searches and bookmarks can be created from the unlinked pages but never viewed, and watchlists exist only as an API; `/account`, `/account/tokens` and `/developers` overlap | Delete a surface when its replacement ships. One route per job, one API per action, every page reachable from navigation or removed. |
| **Technical jargon in customer copy** | See the list below | Customer copy names what the customer gets. No vendor, model, tool, table, flag or formula names; no "indexed", "deterministic", "provider", "pipeline", "adapter". Internal state goes to the operator view only. |

Jargon found in customer-facing text:

| Location | Text |
|---|---|
| `src/components/search/empty-state-panel.tsx:15,20,25,31` | "Insufficient index coverage for this query yet"; "xAI Grok x_search collection is pending activation"; "External data connection not configured yet"; badge "Provider Error" |
| `src/app/topics/page.tsx:31,37` | "100 broad English discovery topics seeded automatically for autonomous creator and post discovery."; "Connect Supabase and apply migrations (`0001`-`0004`) to load the 100 seeded English topics." |
| `src/app/platforms/page.tsx:21,68` | "powered by the xAI Grok API (`api.x.ai` + ..."; "Disabled by feature flag · Zero fabricated results" |
| `src/app/search/page.tsx:10` | "deterministic outlier, velocity, acceleration, format, and follower filters" |
| `src/app/trending/page.tsx:18-21` | "Fastest Velocity", "Accelerating", "Newest Indexed" |
| `src/app/posts/[id]/page.tsx:119,139,200` | "Formula v1.0.0 · No viral probability claims"; "Basis: ..."; "Timestamped Metric Snapshots" |
| `src/app/grader/page.tsx:92,98,123,167` | "Powered by xAI Grok x_search"; "deterministic engagement efficiency"; "Analyzing via Grok..."; "Verified Live via Grok x_search" |
| `src/app/request-creator/page.tsx:62-63` | "Platform: X (Official API v2)" (also false: that API was removed) and "once their adapters leave development" |
| `src/app/developers/page.tsx:26,46-48` | "deterministic outlier metrics ..."; "Redistribution compliance: When `public_redistribution_enabled` is off, API and MCP responses return Post IDs, canonical `x.com` URLs, and derived deterministic analytics" (a database flag name in customer copy) |
| `src/app/admin/page.tsx:21` | "This operations control plane is strictly protected by server-side role authorization." |
| `src/app/layout.tsx:32` | Open Graph: "inspect transparent outlier and velocity metrics" |
| `src/lib/search/filters.ts:342-343` | "sampled English X index" |
| `src/app/api/cards/creator/[username]/route.ts:73` | "Verified Public X Metrics via xAI Grok x_search · Sampled Coverage Only · Free Public Launch" |
| `src/lib/utils.ts:10-52` | every missing value renders as "Unavailable" |
| `src/lib/intelligence/engine.ts:1737-1756` | report text shown to customers names the model: "Grok found N relevant posts", "Linked sources are excerpts returned by Grok from public X posts." |

Further lessons from the code:

- **Dead controls mislead operators.** Four policy fields and eleven feature flags do nothing (2.9, 2.7); the admin page still
  presents them. Every operator control in the new app should be covered by a test that proves it changes behaviour.
- **Docs drifted from code within two days** (`_v2` versus `_v5` key, cron cadence, "semantic cache" claims, acceptance check for a
  cache that no longer exists). Generate operational facts from code or keep them next to it.
- **Paid work ran inside request handlers** with `maxDuration` up to 150 s (`src/app/api/intelligence/research/route.ts`), and an
  early version "timed out before saving reports" after paying for the searches (`docs/COST_AUDIT.md:45`). Persist before and
  after each paid call.
- **A pause must hold work, not destroy it.** The old pause dead-letters jobs (3.4). The new design's "Held jobs stay queued"
  (`docs/ARCHITECTURE.md` section 8) is the right behaviour; test it.
- **A public health endpoint leaks operating state** (collection switches, integration status, corpus size) to anyone (0.1).
- **Generated drafts invented first-person results** until the prompt forbade it (5.8). Keep the "no invented numbers or
  experiences" rule and check drafts for digits that are not in the sources.

---

## 8. Cutover and rollback checklist (draft, specific to this infrastructure)

Scope: Vercel project serving `https://legiit-intelligence.vercel.app`, its five crons, Supabase project `tlqrfqqusbgoyclvpczg`
(shared `auth`, old data in `public`, new data in `intel`), one xAI team and one Resend account.

### 8.1 Vendor facts this checklist relies on **[docs]**

Crons
- "Vercel makes an HTTP GET request to your project's production deployment URL"; user agent `vercel-cron/1.0`; schedules are UTC.
- "Vercel will not retry an invocation if a cron job fails." "Cron jobs do not follow redirects." "Cron job delivery is best
  effort" and "can also occasionally invoke the same scheduled run more than once."
- "The **Disable Cron Jobs** setting applies to the project and persists across deployment promotions and Instant Rollbacks."
  Location: project, **Observability**, **Schedules**, **Cron Jobs** tab.
- Hobby: "Cron jobs can only run once per day. Expressions like `0 * * * *` ... or `*/30 * * * *` ... will fail deployment".
- "Cron Jobs are a legacy feature and will be migrated to Schedules in the future."

Secrets and deployments
- `CRON_SECRET` is sent as `Authorization: Bearer <value>`. "A deployment captures `CRON_SECRET` from your project settings when it
  builds, and keeps that copy for its lifetime." "Editing `CRON_SECRET` in project settings changes nothing until your next
  deployment." "Every new deployment picks up the latest environment variable values."
- "Rolling back restores the target deployment's copy of `CRON_SECRET` along with its cron job definitions."
- Every deployment has a generated URL that can be used "for as long as your set deployment retention policy allows. This URL is
  **publicly accessible by default**, but you can configure it to be private using deployment protection."

Instant Rollback
- "Vercel restores the cron job definitions associated with the target deployment."
- "Vercel won't update environment variables if you change them in the project settings and will roll back to a previous build."
- "After a rollback, Vercel turns off auto-assignment of production domains. This means new pushes to your production branch won't
  replace the rolled-back deployment."
- Pro and Enterprise can roll back to any deployment that served production; Hobby only to the immediately previous one.

Domains
- A domain is removed from a project in the project's Domains settings, or with
  `curl --request DELETE --url https://api.vercel.com/v9/projects/<project-id-or-name>/domains/<domain-name>` (needs a Vercel token).
  **Do not use remove-then-add to move `legiit-intelligence.vercel.app`**: see the move call below.

Not read by this audit: Vercel's pages on environment variables, deployment protection and deployment retention returned a bot
checkpoint (HTTP 403) on 2026-12-11. The statements above come only from the cron, rollback, generated-URL and domain pages.

Cross-referenced from `docs/notes/VERCEL_NOTES.md` (researched the same day from Vercel's docs bundle and OpenAPI spec; nothing
in it was run against an account; not re-fetched here; the numbers in parentheses are sections of that file):
- Environment variables (4.7): "Values are applied at deployment creation: **changing a variable affects only new deployments**".
- Deployment Protection (4.12): Standard Protection "protects every URL except production domains"; production domains
  "include custom domains ... and the `.vercel.app` domains assigned to production"; the generated per-deployment URL of a
  production deployment is protected; "All Deployments" also protects production domains. New projects start with Standard
  Protection; the old project's setting is UNVERIFIED (read `ssoProtection` from `GET /v9/projects/{id}`).
- Moving a domain between projects of one team (4.8): `POST https://api.vercel.com/v1/projects/<old-project>/domains/<name>/move`
  with body `{"projectId":"<new-project-id>"}`, or add it to the destination project and confirm **Move Domain**. "Deleting the
  domain before reassigning it can interrupt traffic", and a released `.vercel.app` name "can be taken by anyone". That the move
  works for a `.vercel.app` name exactly as for a custom domain is UNVERIFIED there until tried.
- Pause (4.9): `POST https://api.vercel.com/v1/projects/<project-id>/pause` (and `/unpause`); "the production deployment answers
  `503 DEPLOYMENT_PAUSED`"; service returns "within a few minutes" after resume. Whether preview deployments keep serving and
  whether crons still fire while paused is UNVERIFIED there.
- Legacy crons (2.6): no API endpoint or CLI subcommand disables them; the state is readable at `GET /v9/projects/{id}`
  (`crons.enabledAt`, `crons.disabledAt`, `crons.definitions[]`).

### 8.2 Decision to make first

| Option | Consequences |
|---|---|
| **A. New Vercel project for the new app; move the domain at cutover** | Both apps can run side by side on different hostnames. Old env variables and crons stay untouched until the switch. Rollback = move the domain back and re-enable old crons. Requires the domain move (move call in 8.1, never remove-then-add; UNVERIFIED for `.vercel.app` names until tried, so rehearse it with a throwaway name first). The old project can be paused once the domain has left it. |
| **B. Deploy the new app into the existing Vercel project** | Domain stays. The new production deployment's `vercel.json` replaces the five old cron definitions. Env names differ (1.7): add the new ones; set a new `CRON_SECRET` before the first new build. Rollback = Instant Rollback to the old deployment, which **brings the five old crons and the old `CRON_SECRET` copy back** (unless Disable Cron Jobs is on) and runs with the environment that deployment was built with. |

In both options the old deployments keep their build-time secrets and remain reachable (at generated URLs unless Deployment
Protection covers them, and at any production domain still assigned to the old project) until they are deleted, protected or,
in option A, the old project is paused (8.1). Option B cannot use pause: the new app lives in the same project.

### 8.3 Before the new app touches the shared project (read-only)

- [ ] Run 2.11 (triggers, FKs to `auth.users`, 0009 status, function grants, policies, anon grants, extensions, migration history, identity counts).
- [ ] Run 3.8 (settings rows, 14-day spend, agent history, queue, discovery queries). Record the answers in the operations doc.
- [ ] Read the Auth configuration without changing it: Site URL, redirect allow-list, confirmation and recovery templates, SMTP,
      "Confirm email", OTP expiry (`docs/notes/SUPABASE_NOTES.md` 5.4). Save a copy.
- [ ] Record the Data API exposed schemas; `public` must stay first when `intel` is added.
- [ ] Confirm the Vercel plan and note the current production deployment id of the old app (rollback target).
- [ ] Decide what happens to: old `li_live_` API tokens, shared `/research/<slug>` links, `?ref=LI...` links, the old `/api/v1/*`
      and `/api/mcp` endpoints, public creator card images (`/api/cards/creator/<username>`).
- [ ] If check 3 in 2.11 says 0009 is **not** applied: treat as a security finding (anon-callable tombstone and queue RPCs) and fix
      it as an old-app task, outside the new app's migrations.

### 8.4 Rules while both apps run

- [ ] New migrations create objects only in `intel`; nothing in `public` or `auth`; no trigger on `auth.users`.
- [ ] Every `intel` FK to `auth.users(id)` is `ON DELETE CASCADE` or `SET NULL`.
- [ ] New sign-ups never send `referral_code` or `display_name` in user metadata (2.5).
- [ ] The new app never calls `signUp`, `resetPasswordForEmail`, `resend`, `signInWithOtp`; it signs out with `scope: 'local'`.
- [ ] No change to Site URL, templates, SMTP, hooks, or the allow-list entries the old app needs. Adding an allow-list entry for the
      new origin is additive and safe.
- [ ] A different `CRON_SECRET` value for the new deployment. Different cron paths already (`/api/cron/tick` versus the old five).
- [ ] One xAI key is shared by both apps unless a second key is issued: both apps then draw on the same credit and rate limits, and
      the old app's spend shows up only in `public.provider_usage`. Issue a separate key for the new app before cutover: it makes
      spend attributable and is the precondition for revoking the old key in 8.5 step 9.
- [ ] Do not add a Resend key to the old Vercel project (it would switch on the old daily digests, 3.4).
- [ ] Migration versions: resolve the `0001`-`0008` collision before the first push (2.10).

### 8.5 Cutover

1. [ ] Announce a short freeze of old-app admin actions.
2. [ ] Old Vercel project: turn on **Disable Cron Jobs** (dashboard only, 8.1). Without dashboard access, step 3 alone stops
       the gated spend; the crons then keep firing harmlessly (agents answers 500, discover answers `paused`).
3. [ ] Database: apply levers A, B and D from 3.6; wait 5 minutes; apply E. Verify with
       `curl https://legiit-intelligence.vercel.app/api/health` that `collection.active` is `false` and `emergencyStop` is `true`.
4. [ ] Confirm silence: no new `provider_usage` rows with `provider = 'xai_grok'` and a background `agent_type` for 30 minutes
       (3.8). Rows from `user_research`, `user_content_generation` or `user_profile_grader` can still appear until traffic moves.
5. [ ] Final legacy export for import (6.6), then run the import into `intel`.
6. [ ] Switch traffic: option A, move the domain to the new project with the move call (8.1), not remove-then-add; option B,
       promote the new deployment.
7. [ ] If the hostname is reused, the new app should answer the old auth link shape for a short time: links already sent by Supabase
       look like `/auth/callback?next=...&flow=...&token_hash=...&type=signup|recovery`. A small compatibility route that
       forwards `token_hash` and `type` to the new `/auth/confirm` logic avoids dead links (token lifetime: UNVERIFIED, see the
       project's OTP expiry).
8. [ ] Redirect the old public paths that may be bookmarked or shared: `/auth/login`, `/auth/signup?ref=...`, `/saved`,
       `/account`, `/research/<slug>`, `/posts/<id>`, `/creators/<username>`, `/topics/<slug>`. The old sitemap listed only `/`,
       `/privacy`, `/terms` (`src/app/sitemap.ts`), so search-engine exposure is small.
9. [ ] Close the old deployments. Changing variables in the old project is not enough (8.1). Option A: pause the old project
       (its production domains then answer 503) and make sure Standard Protection is on so generated and preview URLs ask for a
       Vercel login. Option B: make sure Standard Protection is on (the old production deployment is then reachable only through
       its protected generated URL), or delete the old deployments. In either option, revoking the xAI key the old deployments
       were built with also works (only possible without harming the new app if the new app has its own key, 8.4). Check from
       outside: an old URL must return 503, a login page or 401, not the app. This is the step that stops the ungated
       chat-completion paths (3.7) and makes a leaked old cron secret useless. Keep one old deployment available (paused or
       protected, not deleted) for as long as rollback must remain possible.
10. [ ] Enable the new app's scheduler. Watch the first hour of its provider calls against the budget.

### 8.6 Rollback (old app back in service)

- [ ] Stop the new app's scheduler first (its own pause switch), so two systems never collect at once.
- [ ] Traffic: option A, unpause the old project if step 9 paused it (service returns "within a few minutes", 8.1), then move
      the domain back with the same move call; option B, Instant Rollback to the recorded deployment id, then remember that
      auto-assignment of production domains stays off until the rollback is undone.
- [ ] Old secrets: an old deployment runs with the variables it was built with, so nothing needs restoring in Vercel for a
      rollback to it. If its xAI key was revoked in step 9, issue a new key, set it in the old project and build a new deployment
      of the old code (a redeploy "captures whatever your project settings hold now", including the current `CRON_SECRET`).
      If Deployment Protection was switched on in step 9: Standard Protection leaves production domains public, so the
      restored production domain is served normally; "All Deployments" would put it behind a login (8.1). Check from outside.
- [ ] Database: set `emergency_stop.value.enabled = false` **and** `collection_enabled.value.enabled = true`; restore
      `rights_verified` if lever C was used; restore `saved_searches.alert_enabled` and `discovery_queries.status` from the saved
      ids. Cancelled and dead-lettered jobs do not come back; the crons re-create the recurring ones.
- [ ] Old Vercel project: turn **Disable Cron Jobs** off.
- [ ] Nothing in `intel` needs to be undone for the old app to work, provided 8.4 was followed. Accounts created in the new app
      already have a `public.user_profiles` row (2.5) and can sign in to the old app.
- [ ] Auth settings were never changed, so there is nothing to restore there.

### 8.7 Retiring the old app (after the rollback window closes)

Order matters. These are changes to `public` and `auth`, so they are a separate, explicitly approved operation and not part of the
new app's migrations (`docs/ARCHITECTURE.md` section 5: "Never touch `public` or `auth`").

1. [ ] Old deployments no longer reachable (paused, protected or deleted, 8.5 step 9); old cron setting left disabled.
2. [ ] Take a database backup. Export anything still wanted from `public` (6.6).
3. [ ] `drop trigger on_auth_user_created on auth.users;` **first**. From this moment new accounts get no `public.user_profiles` row.
4. [ ] Then, if `public` is being cleaned: revoke the public-read policies or drop the tables, children before parents; drop
       `handle_new_user()` and the other functions in 2.3. Keep the `extensions` schema objects (`pgcrypto`, `pg_trgm`, `vector`) if
       the new app uses them.
5. [ ] Only now change shared Auth settings if wanted (Site URL to the final origin, templates, SMTP), since no other app depends
       on them.
6. [ ] Revoke the old xAI key if a separate one was issued; revoke unused Resend keys; delete any local copy of the old cron secret (1.2).
7. [ ] Remove the old project's Vercel environment variables and, finally, the old project.

---

## 9. UNVERIFIED (needs the live project or an operator)

Database
- Whether migration 0009 is applied; whether 0001-0009 are recorded in `supabase_migrations.schema_migrations`; how they were applied.
- Whether `on_auth_user_created` exists and is enabled in production (strongly implied: no application code inserts
  `user_profiles`, and the old app treats a user without that row as signed out).
- Current values of every `system_settings` row and the active policy preset; current role grants on `public`; exposed schemas.
- Row counts beyond the two in the health response; number of stored performance proofs; number of live API tokens, alerting saved
  searches, referrals, business profiles, account-owned research sessions.
- Whether `pg_cron` or other schedulers exist in the project outside these migrations.

Spend and activity
- Whether the old crons are currently spending, and how much per day; why no post has been added since 2026-12-09T16:32Z; the xAI
  credit balance.
- `x_search_calls` per request under `max_turns: 1`.

Auth and email
- Actual Supabase Auth settings: Site URL, redirect allow-list entries and how query strings are matched, templates, SMTP provider
  and sender domain, "Confirm email", OTP expiry, hooks, password rules, key format (legacy JWT keys or new-format keys).
- Resend account state: verified domains, existing keys, suppression list, whether `legiitintelligence.com` is verified.
- The pre-fix login redirect behaviour (only the fix note survives in the shallow clone).

Vercel
- Plan; team and project identifiers; whether `legiit-intelligence.vercel.app` is the generated project domain; which other
  production domains the old project has; configured environment values (only presence flags are visible through `/api/health`).
- Whether the project-domain move call works for a `.vercel.app` name (documented for "domains"; open in
  `docs/notes/VERCEL_NOTES.md` section 8 as well). Rehearse before cutover.
- Whether Deployment Protection is enabled on the old project and at which level, and the project's deployment retention policy
  (which decides how long old generated URLs keep answering). No generated URL of the old project is recorded in the old repo,
  so this could not be probed from outside.
- Whether pausing a project also stops cron dispatch and preview traffic (open in `docs/notes/VERCEL_NOTES.md` section 8).
- Vercel's environment-variable, deployment-protection and deployment-retention pages were not readable by this audit on
  2026-12-11 (bot checkpoint, HTTP 403); statements about them in 8.1 are taken from `docs/notes/VERCEL_NOTES.md`, not re-fetched.

xAI
- Everything in 5.8 is the old team's measurement from 2026-12-09; nothing was re-run. Behaviour of the same request shape on
  current default models is untested.

---

## 10. Sources

Old repository (read in full unless noted): `supabase/migrations/0001`-`0009`; `vercel.json`; `.env.example` (names only);
`package.json`; `src/lib/**`; `src/app/api/**` (cron, admin, v1, mcp, intelligence, account, grader, creator-requests, health);
`src/app/auth/**`; `src/components/auth/auth-form.tsx`; `src/components/account/account-dashboard.tsx`; main pages and
components under `src/app/` and `src/components/`; `docs/*.md` (all twelve); `scripts/x-smoke-test.ts`;
`scripts/acceptance-12-tests.ts` (head, tail, outline); `tests/unit/auth-flow.test.ts`, `security.test.ts`,
`xai-grok-provider.test.ts` (titles), targeted sections of `performance-qualification`, `indexed-performance`,
`autonomous-discovery`; `tests/integration/ingestion-and-rbac.test.ts`; `tests/e2e/app.spec.ts`.
Only skimmed: `src/app/api/admin/cost-intelligence/route.ts` (450 lines; its table reads at lines 72-91 were checked), brand and
start-up docs, UI components other than those cited.
Not opened: any `.env*` file other than `.env.example` (names only, values masked), and the temp file mentioned in 1.2.
A second pass on 2026-12-11 checked every full `path:line` citation mechanically (file exists, line within range: 243 path and
150 migration citations, no failures) and re-read the passages behind the quoted figures, prompts, SQL column names and vendor
quotes. The 41 short-name citations (`engine.ts:703`, `route.ts:42` and similar) cannot be checked mechanically; most of
their line ranges were re-read by hand, together with the "no code uses X" statements in 2.2, 2.7 and 2.9 (repo-wide searches).

Live: `GET https://legiit-intelligence.vercel.app/api/health` once, 2026-12-11T08:21:12Z, no credentials.

Vendor docs fetched 2026-12-11 with a generic user agent:
- Vercel: `https://vercel.com/docs/cron-jobs.md`, `/docs/cron-jobs/manage-cron-jobs.md`, `/docs/cron-jobs/usage-and-pricing.md`
  (canonical paths now under `/docs/schedules/cron-jobs/`; "Cron Jobs are a legacy feature and will be migrated to Schedules in the
  future."), `/docs/instant-rollback.md`, `/docs/domains/working-with-domains/remove-a-domain.md`,
  `/docs/domains/working-with-domains/add-a-domain.md`, `/docs/deployments/generated-urls.md`, `/docs/llms.txt`.
- Supabase: `https://supabase.com/docs/guides/auth/redirect-urls.md`, `/docs/guides/auth/auth-email-templates.md`,
  `https://supabase.com/llms.txt`.
- Cross-referenced, not re-researched: `docs/notes/SUPABASE_NOTES.md`, `docs/notes/XAI_NOTES.md`, `docs/ARCHITECTURE.md`, and
  `docs/notes/VERCEL_NOTES.md` sections 2.6 (disabling crons), 4.7 (environment variables), 4.8 (domains and aliases), 4.9 (pause),
  4.10 (rollback), 4.12 (deployment protection) as they stood on 2026-12-11 08:55 UTC. Section numbers in those files may move.
