# Production facts (checked 2026-12-11)

Read-only checks against the live services. No values of secrets are recorded here.

## Supabase project `tlqrfqqusbgoyclvpczg` ("Legiit Intelligence", us-east-1, Postgres 17)

- Access from the build environment: a Supabase access token is saved on the cloud environment for
  `api.supabase.com`. Read-only SQL: `POST /v1/projects/{ref}/database/query` with `"read_only": true` (runs as
  `supabase_read_only_user`). Helper used: a small script that refuses anything but SELECT/WITH.
- Schemas: auth, extensions, graphql, graphql_public, public, realtime, storage, vault. **No `intel` schema yet.**
- Accounts: 1 (confirmed) at the time of the check.
- Triggers: `auth.users` → `on_auth_user_created` → `public.handle_new_user` (the old app's; never touch it).
  `public.user_profiles` references `auth.users` with ON DELETE CASCADE.
- The old app's migration 0009 is applied. `anon` holds no privileges on any `public` table.
- Extensions: pg_stat_statements, pg_trgm, pgcrypto, plpgsql, supabase_vault, uuid-ossp, vector. **No pg_cron,
  no pg_net.**
- Auth settings (shared with the old app): email confirmation required (`mailer_autoconfirm` false), sign-ups
  open, minimum password length 6, `security_update_password_require_reauthentication` false, CAPTCHA off, no
  custom SMTP (the built-in mailer; the new app sends its own email through Resend), email rate limit 2/hour on
  the built-in mailer, verify 30 and token refresh 150 per 5 minutes per IP. Site URL and redirect list point at
  the old app's Vercel addresses.
- Data API (PostgREST) exposes `public, graphql_public`. **`intel` must be added** (`PATCH /v1/projects/{ref}/postgrest`
  with `db_schema: "public,graphql_public,intel"`) when the migrations are applied.

## The old app's background spending

- `public.system_settings`: `collection_enabled` true, `emergency_stop` false (set by the old team on 2026-12-09).
- xAI spend recorded by the old app: $21.86 on 2026-12-09, $5.49 on 2026-12-10, $2.59 on 2026-12-11 up to 10:30
  UTC. Discovery searches and metrics refreshes still run every 30–60 minutes.
- Pause levers: `docs/notes/LEGACY_AUDIT.md` §3.6 (owner approval needed; at cutover at the latest).

## Vercel

- Team `team_7SlVWGwWDiLA110VQIDDB6xg` (slug `osowriter-80907a70`). Old project `legiit-intelligence`
  (`prj_LBtS7pTBocRfDbe7EkThBRejZ103`), Next.js, Node 26.x, linked to GitHub `legiit-intelligence` (branch main).
- Its crons run every 5 minutes (`/api/cron/agents`), so the team's plan allows frequent schedules.
- The access token saved for `api.vercel.com` can read the project, its deployments and environment variable
  names, but **cannot create projects** and cannot read the team or user. Approach chosen: deploy the new app as
  preview deployments of the existing project; at cutover promote the validated deployment to production
  (instant rollback = promote the previous deployment). Production crons then come from the new app's
  `vercel.json`, which also stops the old app's crons.
- Environment variables already on the project (names only): XAI_API_KEY, XAI_MODEL, CRON_SECRET,
  TOKEN_ENCRYPTION_KEY, ADMIN_EMAILS, COLLECTION_ENABLED, NEXT_PUBLIC_APP_URL (production and preview);
  POSTGRES_*, SUPABASE_*, NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (production only). The new app also needs NEXT_PUBLIC_SITE_URL,
  APP_SECRET, RESEND_API_KEY and EMAIL_FROM, and the Supabase variables for the preview target.

## Deploying (checked 2026-12-11)

- The Vercel command-line tool refuses the project-scoped token ("can't read your account"). Deployments are
  created through the REST API instead: upload each tracked file (`POST /v2/files`), then
  `POST /v13/deployments` with `project` set to the existing project and no `target` (a preview). A preview of the
  foundation built and reached READY on Vercel (Node 26.x, Next.js 16.5.1) on the first attempt.
- Previews are behind Vercel Authentication ("all except custom domains"), so automated checks of a preview need
  a Protection Bypass for Automation secret, which only the owner may create or approve. The production domain is
  not behind that protection, so the worker's calls to itself work once a deployment is promoted.
- Production already has the variables the new app reads for Supabase (`NEXT_PUBLIC_SUPABASE_URL`,
  `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`), xAI (`XAI_API_KEY`), `CRON_SECRET` and
  `ADMIN_EMAILS`. Still to add: `APP_SECRET` (generated, never shown), `NEXT_PUBLIC_SITE_URL`, `RESEND_API_KEY`
  and `EMAIL_FROM` (the owner adds the Resend key directly in Vercel). Previews lack the Supabase variables.
- Variables the old app used and the new app ignores: `XAI_MODEL`, `TOKEN_ENCRYPTION_KEY`, `COLLECTION_ENABLED`,
  `NEXT_PUBLIC_APP_URL`, `POSTGRES_*`, `SUPABASE_JWT_SECRET`, `SUPABASE_SECRET_KEY`, `SUPABASE_PUBLISHABLE_KEY`.

## Applied to production (2026-12-11, 11:55 UTC)

- Migrations 0001–0010 applied to the live project through the Management API, one transaction per file, after a
  pre-flight check that refuses anything that drops or truncates outside the `intel` schema. Result: 45 tables and
  33 functions in `intel`, identical to the tested local database; 12 agents seeded. Table privileges match the
  local database exactly: `anon` none, `authenticated` read-only on 17 tables (row-level security limits each
  customer to their own rows), `service_role` full.
- The Data API now exposes `public, graphql_public, intel` (the update reported a time-out but the setting reads
  back as applied).
- Not touched: anything in `public` or `auth`, the old app's trigger on new accounts, auth settings.

## Vercel variables added (2026-12-11, 12:20 UTC; values never displayed)

- `APP_SECRET`: fresh 48-byte random value, Production and Preview, type sensitive.
- `NEXT_PUBLIC_SITE_URL` = https://legiit-intelligence.vercel.app, Production.
- Preview only, copied server-to-server from the Supabase Management API: `NEXT_PUBLIC_SUPABASE_URL`,
  `NEXT_PUBLIC_SUPABASE_ANON_KEY` (encrypted), `SUPABASE_SERVICE_ROLE_KEY` (sensitive).
- The old app reads none of these names (docs/notes/LEGACY_AUDIT.md §variables), so the live site is unaffected.

## Switch-over runbook (prepared 2026-12-11; each step needs the owner's go-ahead)

The new app is deployed into the existing Vercel project as a preview first. Previews run no cron jobs, so until the
switch-over only the old app spends on background work. Production cron jobs belong to whichever deployment is
promoted, so promoting the new app stops the old app's crons in the same moment.

1. **Check the preview.** Smoke checks (pages, sign-up email, one research question, the API, the MCP endpoint). A
   protected preview can only be checked by a browser that is signed in to Vercel, or with a Protection Bypass for
   Automation secret (Vercel → Project → Settings → Deployment Protection). With the bypass on, Vercel gives every
   deployment `VERCEL_AUTOMATION_BYPASS_SECRET`, and the worker's wake-up call uses it automatically.
2. **New scheduler secret.** In the old app the `CRON_SECRET` value also unlocks quota bypasses on two public routes
   (LEGACY_AUDIT §0.2 item 4). Give the project a fresh `CRON_SECRET` before the production build. Deployments
   keep the copy they were built with, so the old production deployment is not affected.
3. **Promote** the checked deployment to production (Vercel → Deployments → ⋯ → Promote). The production domain
   then serves the new app and the per-minute tick (`vercel.json`) starts.
4. **Stop the old app's background spending** with the database levers in LEGACY_AUDIT §3.6 (A and B; D for its
   digest emails). Save the current `public.system_settings` rows first. Old deployment addresses stay reachable;
   these levers make every money-spending path in the old code refuse.
5. **Watch** Admin → Health and Costs for an hour: scheduler and worker heartbeats every minute, no errors, spend
   in line with the chosen preset.
6. **Afterwards (security hygiene).** Rotate the project's legacy JWT secret or move to the new API keys (the old
   one was exposed in a build log on 2026-12-11); raise the auth server's per-address limits and set
   `AUTH_*_PER_MINUTE` to match; turn on "secure password change"; consider CAPTCHA on sign-up.

**Rollback:** promote the previous production deployment (the old app) in Vercel. It is instant, and the old
crons resume with it. Lift the §3.6 levers again by restoring the saved `system_settings` rows. The `intel` schema
is separate and can stay; the old app never reads it.
