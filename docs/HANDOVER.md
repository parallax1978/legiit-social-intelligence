# Handover

Written 2026-12-11 for whoever completes this build. Read this first, then `docs/CHECKLIST.md`.
Everything described here is committed and pushed on branch `claude/gracious-faraday-8g4uoy`.

## 1. The job

Build, test and deploy **Legiit Intelligence**: a social media intelligence product that finds genuinely
successful content on X, explains why it worked and turns it into original content ideas. It replaces the
existing app at `legiit-intelligence.vercel.app` (old repository `parallax1978/legiit-intelligence`, which is
reference only: nothing is copied from it). **The full scope of the owner's specification is unchanged**; the
acceptance list is in `docs/CHECKLIST.md` §9.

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
- The owner's latest instructions (2026-12-11): **no further research or architectural analysis; execute.**
  Complete the entire application on this foundation, with the full scope preserved.

## 3. Architecture in brief

Detail lives in `docs/ARCHITECTURE.md` (master), `docs/RESEARCH_ENGINE.md`, `docs/BACKGROUND_AGENTS.md`,
`docs/INTERFACES.md`, `docs/DESIGN_SYSTEM.md`. The essentials:

- **Database:** one isolated Postgres schema, `intel`, inside the shared Supabase project. Nine migrations in
  `supabase/migrations`. Private data is readable only by its owner (row-level rules plus explicit filters in
  code); writes go through the server after an ownership check. The old app's `public` schema is not touched.
- **Provider layer (`src/lib/xai`):** the only code that talks to Grok. Sixteen operations (plan, search,
  timeline, re-read posts, profile, relevance, analysis, report, routing, answers, content, topics, lenses,
  briefings, creator reports). Every request is written to a cost ledger with the provider-reported cost.
  An offline demo provider exists for tests and cannot be enabled in production.
- **Measurement core (`src/lib/intel`):** pure code, no AI. Validates what Grok returns (post id, handle,
  citation, date decoded from the id), computes each creator's usual performance from their own recent posts,
  and puts every post into exactly one of four classes: **Breakout** (far above the creator's own usual, with a
  reliable history), **High performer** (strong reach for the niche), **Emerging** (early signal, not proof),
  **Discussion** (on-topic, ordinary reach). The same function serves user research and background research, so
  the feed and research cannot disagree.
- **Library (`src/lib/corpus`):** posts, creators, timestamped observations, baselines, topics, and reuse of
  fresh searches. It grows from every piece of research.
- **Job queue (`src/lib/jobs`):** durable Postgres queue with a worker and a scheduler: retries with backoff,
  leases, pause switches, running limits, a billing pause when the provider reports no credit.
- **Research engine (designed, not built):** a state machine on the job queue:
  plan → several search angles → relevance → missing numbers → classification → creator history checks →
  follower lookups → confirming re-read of featured posts → refine if the evidence is thin → write the report
  from evidence that code selected. AI writes; code decides what counts. A figure guard removes any number in AI
  text that the evidence does not contain.
- **Background intelligence (designed, not built):** topic sweeps are the same engine run without a user,
  followed by seven "lenses" that turn evidence into findings for the Today page. Topics come from what
  customers research and follow, not from an owner-maintained list.
- **Operations:** every limit, frequency, depth, model and pause switch is in one policy object
  (`src/lib/settings/policy.ts`) that the admin console will edit; three presets exist.

## 4. What is built

Verified on the final code at the handover: type-check clean, lint clean, **556 unit tests and 138 integration
tests passing** (integration tests run against a local copy of Supabase with real sign-in and a mail catcher).

| Part | State | Where |
|---|---|---|
| Architecture, contracts, design system and brand | Done | `docs/*.md`, `src/components`, `src/app/dev/preview` |
| Database (isolated schema, 9 migrations, privacy rules) | Done locally; not applied to production | `supabase/migrations` |
| Measurement core (validation, baselines, four classes, trends, originality, figure guard) | Done, 100 unit tests | `src/lib/intel`, `src/lib/research/figures.ts` |
| Operating policy and three presets | Done | `src/lib/settings` |
| Research run storage, progress, findings storage | Done, tested | `src/lib/research/runs.ts`, `src/lib/agents` |
| Provider layer for Grok, demo provider, cost ledger | Built, 302 unit tests, **proven live** (§5); not independently reviewed | `src/lib/xai` |
| Library layer | Built, 57 unit and 36 integration tests; not independently reviewed | `src/lib/corpus` |
| Job queue, worker, scheduler | Built, 44 unit and 51 integration tests; not independently reviewed. **The 16 job handlers are placeholders** that the engine build replaces | `src/lib/jobs` |
| Accounts: sign-up, email confirmation, sign-in, password reset, deletion, API keys, usage limits, email templates, unsubscribe | Built, 53 unit and 37 integration tests. **Security review done: 20 findings, none fixed yet** (§6) | `src/lib/auth`, `src/lib/email`, `src/lib/limits`, `src/app/(auth)/actions.ts` |
| Live discovery test tool | Done | `scripts/live/discovery.ts` |

Each layer's own build report (exports, what was checked, what was not) is in `docs/build/reports/`.

**Not built yet:** the research engine, background intelligence, every customer-facing page (only the design
preview page and the account server actions exist), the admin console, the web routes for the scheduler and
worker, the REST API, the MCP server, the browser extension. Nothing is deployed. The instructions for the
engine, background intelligence and page data are written to the file level in `docs/build/phase2/*.md`.

## 5. Live validation of discovery

Done on 2026-12-11 with real Grok searches. Full write-up, the per-industry reports and the facts learned about
Grok's tools: `docs/validation/README.md`.

**Verdict: Grok reliably finds genuinely high-performing, on-topic content with accurate numbers.**

Results:

- Round 1, five industries (SEO, AI, fitness, entrepreneurship, gaming): 82–91% of retrieved posts on-topic,
  every post with real view counts, 6–18 proven examples per run from different creators, strongest finds from
  126K to 5.3M views. About $0.85 and three to five minutes per run.
- Round 2, after the fixes (SEO, fitness, gaming): 93–94% on-topic; 2–5 Breakouts and 5–16 High performers per
  run; 10–17 proven examples from 8–15 creators; 18 of 37 proven examples from accounts under 10K followers; all
  six automatic checks pass. **About $1.80 and four to five minutes per run with every safeguard.**
- Hand check against X: 104 posts across both rounds. All exist. Numbers correct on all but two posts, and
  those two were the same kind of mix-up (below).
- Total xAI credit spent on validation: about $12.50. All costs are as reported by xAI per request.

Confirmed capabilities:

- Search returns views, likes, replies, reposts, quotes and bookmarks for every post.
- Engagement thresholds in the search query (`min_faves:` and similar) find strong posts cheaply.
- The planner writes its own look-alike exclusions (for SEO: gardening seeds, people named Seo, Seoul).
- A creator's own recent posts can be read (20 posts in two searches) to establish what is normal for them.
- Follower counts are available through user search only, about three cents per creator.
- Every request reports its own cost.

Fixes implemented and confirmed live:

1. **Follower counts** were empty because restricting a search to one account silently disables Grok's profile
   lookup. Fixed in `src/lib/xai/grok.ts` (the account is named in the query instead). Now found for 25 of 29.
2. **Breakouts** were almost never awarded because one search returns at most 10 posts, too few history.
   Fixed in `src/lib/xai/prompts.ts` (two pages of 10). Now 2–5 per run.
3. **A post carrying another post's id** (1 in 62). Fixed with a confirming re-read of featured posts by id, in
   `scripts/live/discovery.ts`. In round 2 it removed 1 of 24 posts, and the hand check confirmed that removal
   was right. **This step exists only in the test tool and must be built into the engine.**

## 6. Outstanding issues

Security (accounts layer), full detail in `docs/build/reports/accounts-security-review.md`. **Fix findings 1–6
before sign-up is opened to the public:**

1. **Critical.** A password typed at sign-up by someone who does not own the address stays valid after the real
   owner confirms, and confirmation happens on a plain link visit (mail scanners can trigger it). Fix: confirm
   with a button press, and never keep a password typed before confirmation.
2. Major. Operator access is granted automatically from the `ADMIN_EMAILS` list and never withdrawn.
3. Major. Two requests reveal whether an email address is registered (disappears with fix 1).
4. Major. One visitor can use up the sign-in service's shared request budget, so real links show as expired.
5. Major. Lockout, the sign-up switch and the password-change rule exist only in this app; the sign-in service
   behind it is publicly reachable. Needs project-level settings and a decision.
6. Major, needs the owner's decision. "Delete my account" also removes the login the old app uses.
7. Fourteen minor findings (redirect check, rate-limit clean-up, unsubscribe order, API-key limits and others).

Discovery:

8. Creator history did not count for 3 of 15 creators and came back empty for 1 (accounts that post many times
   a day; likely cause and suggested fix in `docs/validation/README.md`, "Still open").
9. Follower lookups are one request per creator; a combined lookup would be cheaper.
10. `isProvenExample()` in `src/lib/intel/qualify.ts` can count a High performer that has no view count (classed
    through its engagement) as a proven example. The intended rule is that a post without a view count is never
    a proven example. It had no effect in the live runs (every post had a view count). One of the two must change.
11. About 3 requests in 100 to xAI end mid-answer. The provider marks them retryable; the engine's jobs must
    retry them (the job queue already supports this).

Code quality:

12. Independent reviews of the provider, library and job queue layers were not carried out. The accounts review
    found real problems, so these are worth doing before those layers carry production traffic.
13. A production build (`next build`) has never been run. `src/proxy.ts` imports server-only modules, which the
    conventions note warns about; it compiled in development only.
14. Suggestions from the build reports that were not applied: three small database additions for the library
    (`docs/build/reports/library-build-report.md`, last section); `patchPolicy` in `src/lib/settings/store.ts`
    can overwrite the stored policy with defaults after a failed read (`jobs-build-report.md`, last section);
    the test tool's special case for the demo provider is no longer needed (`provider-build-report.md`).

The old app (tell the owner at cutover planning; change nothing there without their say):

15. Its background collection is still switched on. It has no email key configured. Its old public post index
    is readable by anyone holding the public key. Detail: `docs/notes/LEGACY_AUDIT.md`.

## 7. Remaining implementation tasks, in order

1. Fix accounts security findings 1–6 (§6), then the minor ones.
2. Build the research engine: `docs/build/phase2/a1.md` (collection) and `a2.md` (conversation and reports),
   shared rules in `common.md`. Add what the live validation proved necessary: confirming re-read of featured
   posts, follower lookups for featured and history-checked creators, two-page creator history, `limit 10` and
   engagement thresholds in search prompts, retries for dropped connections. Replace the 16 placeholder job
   handlers. Add the scheduler and worker web routes (`jobs-build-report.md` says exactly how).
3. Build the Research workspace page and the Today page on top of it; then sign-up and sign-in screens,
   onboarding and settings.
4. Re-run the live check in all five industries through the real engine; inspect posts by hand again.
5. Background intelligence: `b1.md`, `b2.md`. Data for the remaining pages: `c.md`, `d.md`, `e1.md`, `e2.md`.
6. Remaining pages: creators, saved, watchlists, rankings, public homepage with real examples, public topic and
   creator pages, shared reports, legal and removal pages, "In development" markers.
7. Admin console (controls, presets, pauses, cost monitoring), with a test proving each control changes behaviour.
8. REST API, MCP server, browser extension, with written instructions.
9. Reviews (privacy between accounts, data integrity, cost, customer wording), browser tests on desktop and
   mobile in light and dark, clean production build.
10. Production: read-only audit of the live Supabase project, apply migrations, deploy, test real email with an
    authorised inbox, cut over, switch off the old app's background jobs, keep the rollback path.
11. Final delivery to the owner: production address, usage instructions, examples of real research, measured
    costs, admin instructions, genuine limitations.

## 8. Outstanding decisions

| Decision | Recommendation |
|---|---|
| Deploy into the old Vercel project or a new one | New project; move the domain at cutover; rollback is moving it back. Old app stays intact (`docs/notes/LEGACY_AUDIT.md` §8). |
| How the scheduler is triggered | Per-minute Vercel cron if the plan allows it; otherwise a database-side schedule in Supabase calling the tick route. Depends on the Vercel plan, unknown until there is Vercel access (`docs/notes/VERCEL_NOTES.md`). |
| How the xAI key reaches production | The build environment never sees the key's value. Either the owner adds `XAI_API_KEY` to the new Vercel project, or it is copied from the old project through the Vercel API if readable. |
| When to pause the old app's background collection | At cutover at the latest. Tell the owner it is still on. |
| Account deletion and the old app's login (security finding 6) | For accounts that existed before this app: remove this app's data and block the account here, leave the shared login alone. Needs the owner's yes. |
| How operators are appointed (security finding 2) | Explicit grant by script or by an existing operator, checked against the list on every use. |
| Default research depth and its cost | A run with every safeguard costs about $1.80. Recommended: confirm and look up followers only for featured posts (as now), reuse stored creator histories, and let the admin presets set how many creators are checked. |
| Breakout on a short creator history | Today a Breakout needs 8 comparable older posts. For accounts that post rarely, consider allowing it at 10 times normal on 5 or more posts, with the history length stated. Not changed. |
| Free second check through X's public embed service | It confirms a post's author, text and likes for free, but it would be a second source beside Grok, which the owner's brief does not allow by default. Ask before using it; until then the confirming re-read goes through Grok (about three cents per featured post). |
| First topics for background research at launch | Start from what the first users follow plus topics that research touches; no fixed owner list. |
| MCP server: library or hand-written | No notes were written. Use the official MCP TypeScript SDK and its current documentation. |
| Test inbox for real email delivery | Ask the owner which address is authorised. |

## 9. Access

| Item | State |
|---|---|
| xAI API key | **Available.** Saved on the cloud environment "Legiit Social Intelligence" and attached automatically to requests to `api.x.ai`. Code that wants `XAI_API_KEY` gets a placeholder (see §10). |
| Vercel access token | Not yet requested. Needed for deployment. `https://vercel.com/account/tokens`, host `api.vercel.com`. |
| Supabase access token | Not yet requested. Needed to audit the live project and apply migrations. `https://supabase.com/dashboard/account/tokens`, host `api.supabase.com`. |
| Resend API key | Not yet requested. The old project has none configured. |
| Authorised test inbox | Not yet asked. |

Ask for each only when the work reaches it, one at a time, with the six-part explanation in §2.

## 10. Working in this environment

- All background build and research agents were stopped at the handover. Nothing is running against the
  repository, and no work exists outside the branch.
- Local test stack: `npx supabase start` (API 54321, database 54322, mail catcher 54324); migrations apply on
  start. It lives in the cloud container and has to be started again in a new session.
- Local settings are not in the repository. Recreate `.env.local` and `.env.test.local` from `.env.example`:
  the Supabase address and the two keys come from `npx supabase status`; add
  `NEXT_PUBLIC_SITE_URL=http://localhost:3000`, `EMAIL_TRANSPORT=mailpit`, `MAILPIT_URL=http://127.0.0.1:54324`,
  `INTEL_FAKE_PROVIDER=1`, `ADMIN_EMAILS=owner@example.test`, any `CRON_SECRET`, and an `EMAIL_FROM`.
- Checks: `npm run check` (type-check, lint, unit tests) and `npm run test:integration` (needs the local stack;
  run suites one at a time, they share one database). Run `npx next typegen` before the type-check on a clean
  checkout.
- Live discovery test (spends xAI credit, about $1.80 per industry):
  `NODE_USE_ENV_PROXY=1 XAI_API_KEY=xai-proxy-injected npx tsx --conditions=react-server scripts/live/discovery.ts --niche seo --out docs/validation/after-fixes`
  (add `INTEL_FAKE_PROVIDER=1` and drop the key for a free offline rehearsal).
- This Next.js version differs from older ones. Read `docs/notes/NEXT_CONVENTIONS.md` before writing pages.
  Other verified notes: `docs/notes/XAI_NOTES.md`, `SUPABASE_NOTES.md`, `VERCEL_NOTES.md`, `LEGACY_AUDIT.md`.

## 11. Traps already found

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
- Grok's search tools: at most 10 posts per search (3 unless asked for more); posts never carry follower counts;
  restricting the tool to named accounts disables user search; a post with an X article returns different text
  on a re-read. Details: `docs/validation/README.md`.
