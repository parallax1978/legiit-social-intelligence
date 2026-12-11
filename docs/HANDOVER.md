# Handover

Written 2026-12-11 for whoever continues this build. Read this first, then `docs/CHECKLIST.md`.

## 1. The job

Build, test and deploy **Legiit Intelligence**: a social media intelligence product that finds genuinely
successful content on X, explains why it worked and turns it into original content ideas. It replaces the
existing app at `legiit-intelligence.vercel.app` (old repository `parallax1978/legiit-intelligence`, which is
reference only: nothing is copied from it). Full scope is unchanged: see the owner's specification in the
session transcript and the acceptance list in `docs/CHECKLIST.md` §9.

Fixed choices: Next.js + TypeScript on Vercel, the existing Supabase project (`tlqrfqqusbgoyclvpczg`, shared with
the old app), xAI Grok with its native X search for all research and writing, Resend for email. No official X
API, no scraping providers, no OpenAI. English only, free registration, no payments. X is the only live
platform; Facebook, Instagram, TikTok and YouTube are shown as "In development".

## 2. Rules the owner set (do not break these)

- The owner is a business owner, not a developer. Write to them briefly, in business terms: what works, what
  improved, what is unresolved, what it costs, what you need. No command logs.
- **Credentials: one item at a time, fully explained before any dialog appears.** Every request states
  Service, Credential, Purpose, Get it here (direct link), Instructions (what to click), Provide it here
  (where, and the variable name if any). Verify each one works before asking for the next. Never show a
  generic access or connector dialog. Tools that open a dialog for the owner (credential requests, environment
  changes, adding a repository, documentation cards, questions) count: explain first, every time.
- Say beforehand if anything needs a session restart. Keep working on whatever is not blocked.
- Work only on branch `claude/gracious-faraday-8g4uoy`. No pull request unless asked.
- Never invent posts, numbers, dates or creators. Unknown is not zero. No production data that is made up.
- Do not delete or blindly reuse the old app's accounts or data. Migrations must be non-destructive.
- Both apps must not spend xAI credit on background work at the same time after cutover.
- The owner's latest instruction (2026-12-11): **execution over research and specification. Prove that Grok
  reliably finds genuinely high-performing content before building supporting features.** Scope is not reduced.

## 3. Architecture in brief

Detail lives in `docs/ARCHITECTURE.md` (master), `docs/RESEARCH_ENGINE.md`, `docs/BACKGROUND_AGENTS.md`,
`docs/INTERFACES.md`, `docs/DESIGN_SYSTEM.md`. The essentials:

- **Database:** one isolated Postgres schema, `intel`, inside the shared Supabase project. Nine migrations in
  `supabase/migrations`. Private data is readable only by its owner (row-level rules plus explicit filters in
  code); writes go through the server after an ownership check. The old app's `public` schema is not touched.
- **Provider layer (`src/lib/xai`):** the only code that talks to Grok. Sixteen operations (plan, search,
  timeline, re-read posts, profile, relevance, analysis, report, routing, answers, content, topics, lenses,
  briefings, creator reports). Every request is written to a cost ledger with the provider-reported cost.
  An offline demo provider exists for tests and is impossible to enable in production.
- **Measurement core (`src/lib/intel`):** pure code, no AI. Validates what Grok returns (post id, handle,
  citation, date decoded from the id), computes each creator's usual performance from their own recent posts,
  and puts every post into exactly one of four classes: **Breakout** (far above the creator's own usual, with a
  reliable history), **High performer** (strong reach for the niche), **Emerging** (early signal, not proof),
  **Discussion** (on-topic, ordinary reach). A post with no visible view count is never a proven example. The
  same function is used by user research and background research, so the feed and research cannot disagree.
- **Library (`src/lib/corpus`):** posts, creators, timestamped observations, baselines, topics, and reuse of
  fresh searches. It grows from every piece of research.
- **Research engine (designed, not built):** a durable state machine on a Postgres job queue:
  plan → several search angles → relevance → missing numbers → classification → creator history checks →
  refine if the evidence is thin → write the report from evidence that code selected. AI writes; code decides
  what counts. A figure guard removes any number in AI text that the evidence does not contain.
- **Background intelligence (designed, not built):** topic sweeps are the same engine run without a user,
  followed by seven "lenses" that turn evidence into findings for the Today page. Topics come from what
  customers research and follow, not from an owner-maintained list.
- **Operations:** every limit, frequency, depth, model and pause switch is in one policy object
  (`src/lib/settings/policy.ts`) that the admin console will edit; three presets exist.

## 4. What is built

See `docs/CHECKLIST.md` §1 for the table. In short: database, design system, measurement core (157 unit tests),
policy, run and findings storage are done. Provider layer, library layer and accounts layer (sign-up, email
confirmation, sign-in, password reset, deletion, API keys, limits, email templates) are built and in review.
The job queue layer is being built. No customer-facing page beyond sign-in exists yet, and the research engine
itself is not built: it is specified to the file level in `docs/build/phase2/*.md`.

## 5. Live validation of discovery

Done on 2026-12-11 with real Grok searches in five industries (SEO, AI, fitness, entrepreneurship, gaming). Full
write-up and the per-industry reports: `docs/validation/README.md`.

**Verdict: the approach works.** Per run: 20–36 on-topic posts (82–91% of what was retrieved), every one with
real view counts, 6–18 proven examples each from a different creator, strongest finds between 126K and 5.3M
views, many from accounts whose normal post gets a few hundred views. About $0.85 and three to five minutes per
run, cost as reported by xAI. 62 posts hand-checked against X: all exist, numbers exact on 61.

Three weaknesses, with causes confirmed and fixes specified there:

1. Follower counts came back empty: restricting a search to one account silently disables Grok's profile lookup.
2. "Breakout" was almost never awarded: one search returns at most 10 posts, so creator histories were too short
   for the rule that needs 8 comparable older posts.
3. One post in 62 carried another post's id (a mix-up inside one result list). Featured examples need one
   confirming re-read by id before they are shown.

Fix status is tracked in `docs/CHECKLIST.md` §2. The tool facts learned (four tools, 10 posts per search,
which fields each returns, what is billed) are in the write-up and should guide every prompt that searches.

## 6. Remaining work, in order

1. Finish and review the foundation layers (job queue, then review fixes for provider, library, accounts).
2. Act on the live validation findings above (prompt and engine changes), re-run the five industries.
3. Build the research engine: `docs/build/phase2/a1.md` (collection) and `a2.md` (conversation and reports).
   Shared rules for all builders are in `docs/build/phase2/common.md`.
4. Build the Research workspace page and the Today page on top of it; then onboarding and settings.
5. Background intelligence: `b1.md`, `b2.md`. Data for the remaining pages: `c.md`, `d.md`, `e1.md`, `e2.md`.
6. Admin console, REST API, MCP server, browser extension, public and legal pages.
7. Reviews (privacy between accounts, data integrity, cost, customer wording), browser tests on desktop and
   mobile in light and dark, clean production build.
8. Production: audit the live Supabase project read-only, apply migrations, deploy, test real email, cut over,
   switch off the old app's background jobs, keep the rollback path.

## 7. Outstanding decisions

| Decision | Recommendation |
|---|---|
| Deploy into the old Vercel project or a new one | New project; move the domain at cutover; rollback is moving it back. Old app stays intact (`docs/notes/LEGACY_AUDIT.md` §8). |
| How the scheduler is triggered | Per-minute Vercel cron if the plan allows it; otherwise a database-side schedule in Supabase calling the tick endpoint. Depends on the Vercel plan, unknown until there is Vercel access. |
| How the xAI key reaches production | The build environment never sees the key's value. Either the owner adds `XAI_API_KEY` to the new Vercel project, or it is copied from the old project through the Vercel API if readable. |
| When to pause the old app's background collection | At cutover at the latest. Today it is still switched on, although it has stored no new post for about two days. Tell the owner. |
| Old app's exposure | The old public post index is readable by anyone with the public key, and one old security migration may be unapplied. Report to the owner in plain terms; do not change the old schema without their say. |
| First topics for background research at launch | Start from what the first users follow plus topics that research touches; no fixed owner list. |
| MCP server: library or hand-written | See `docs/notes/MCP_NOTES.md` when present. |
| Test inbox for real email delivery | Ask the owner which address is authorised. |

## 8. Access

| Item | State |
|---|---|
| xAI API key | **Available.** Saved on the cloud environment "Legiit Social Intelligence" and attached automatically to requests to `api.x.ai`. Code that wants `XAI_API_KEY` gets a placeholder (see §9). |
| Vercel access token | Not yet requested. Needed for deployment. `https://vercel.com/account/tokens`, host `api.vercel.com`. |
| Supabase access token | Not yet requested. Needed to audit the live project and apply migrations. `https://supabase.com/dashboard/account/tokens`, host `api.supabase.com`. |
| Resend API key | Not yet requested. The old project has none configured. |
| Authorised test inbox | Not yet asked. |

## 9. Working in this environment

- Local stack: `npx supabase start` (API 54321, database 54322, mail catcher 54324), migrations apply on start.
  Local settings are in `.env.local` (not in the repository).
- Checks: `npx tsc --noEmit`, `npx eslint`, `npx vitest run` (unit), `npm run test:integration` (needs the local
  stack; run suites one at a time, they share one database). Run `npx next typegen` before `tsc` on a clean
  checkout.
- Live discovery test:
  `NODE_USE_ENV_PROXY=1 XAI_API_KEY=xai-proxy-injected npx tsx --conditions=react-server scripts/live/discovery.ts --niche seo,ai --out docs/validation`
  (add `INTEL_FAKE_PROVIDER=1` and drop the key for a free offline rehearsal).
- This Next.js version differs from older ones. Read `docs/notes/NEXT_CONVENTIONS.md` before writing pages.

## 10. Traps already found

- The shared Supabase project has a trigger on new accounts that belongs to the old app. It reads the
  sign-up metadata keys `referral_code` and `display_name`: **never put those keys in user metadata**, and never
  create or replace that trigger or its function. If it fails, sign-up breaks for both apps.
- The new app sends its own emails (generate a link server-side, send through our mailer). Never call the
  Supabase methods that make Supabase send email itself, and sign out with local scope only, or the old app's
  sessions are affected. Details: `docs/notes/SUPABASE_NOTES.md`.
- The old app hard-deletes accounts from the shared sign-in table. All our references cascade or set null.
- The new deployment needs its own scheduler secret, different from the old app's.
- Old and new migration files share numbers 0001–0009: apply ours through the Supabase management API, not
  with a push from the command line.
- Search results often come back without view or follower counts. The design answers this with the
  "missing numbers" step and creator history checks; see §5 for what the live runs showed.
