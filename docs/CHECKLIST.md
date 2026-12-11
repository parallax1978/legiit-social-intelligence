# Implementation checklist

Status key: **Done** (built and tested) · **Built** (code exists and its own tests pass; independent review or
review fixes still open) · **Ready** (instructions written, not started) · **Open** (not started).

Last updated: 2026-12-11, at the handover. The order below is the order of work. Start with `docs/HANDOVER.md`.

## 1. Foundation

| Item | Status | Where |
|---|---|---|
| Product architecture and contracts | Done | `docs/ARCHITECTURE.md`, `docs/INTERFACES.md`, `docs/RESEARCH_ENGINE.md`, `docs/BACKGROUND_AGENTS.md` |
| Brand and design system (colours, type, shell, evidence components) | Done | `docs/DESIGN_SYSTEM.md`, `src/components`, `src/app/dev/preview` |
| Database: isolated `intel` schema, 9 migrations, row-level privacy rules | Done (local); not yet applied to production | `supabase/migrations` |
| Measurement core: validation of retrieved posts, baselines, the four performance classes, trends, originality, figure guard | Done, 100 unit tests | `src/lib/intel`, `src/lib/research/figures.ts` |
| Operating policy and presets (Balanced, Deep Intelligence, Aggressive Database Growth) | Done | `src/lib/settings/policy.ts` |
| Research run storage, progress, findings storage | Done, integration tests | `src/lib/research/runs.ts`, `src/lib/agents` |
| Whole project at the handover: type-check clean, lint clean, 556 unit tests and 138 integration tests passing | Done | `npm run check`, `npm run test:integration` |
| Provider layer (the only code that talks to Grok), offline demo provider, cost ledger | Built, 302 unit tests, proven live; independent review not done | `src/lib/xai`, `docs/build/reports/provider-build-report.md` |
| Library layer (posts, creators, observations, baselines, topics, reuse of fresh searches) | Built, 57 unit and 36 integration tests; independent review not done | `src/lib/corpus`, `docs/build/reports/library-build-report.md` |
| Job queue, worker, scheduler | Built, 44 unit and 51 integration tests; the 16 job handlers are placeholders until the engine is built; independent review not done | `src/lib/jobs`, `docs/build/reports/jobs-build-report.md` |
| Accounts: sign-up, email confirmation, sign-in, password reset, account deletion, API keys, usage limits, email templates, unsubscribe | Built, 53 unit and 37 integration tests; **security review done, 20 findings not yet fixed (1 critical, 5 major)** | `src/lib/auth`, `src/lib/email`, `src/lib/limits`, `src/app/(auth)`, `docs/build/reports/accounts-security-review.md` |
| **Fix the accounts security findings** (1 critical and 5 major must be fixed before sign-up opens) | Open | `docs/build/reports/accounts-security-review.md` |
| Independent review of the provider, library and job queue layers | Open | |
| Scheduler and worker web routes (`/api/cron/tick`, `/api/worker/run`), health route | Open | `docs/build/reports/jobs-build-report.md`, last section |
| A production build (`next build`) has never been run | Open | |

## 2. Live validation of discovery (the priority)

| Item | Status | Where |
|---|---|---|
| Live test script: real searches, relevance, missing numbers, creator history, classification, measured cost | Done | `scripts/live/discovery.ts` |
| xAI key available to the build environment | Done (saved on the cloud environment, checked) | |
| Live runs: SEO, AI, entrepreneurship, fitness, gaming | Done: positive. About $0.85 and 3–5 minutes per run | `docs/validation/README.md` |
| Hand check of posts against X | Done: 62 posts, all exist, numbers exact on 61, one wrong author | `docs/validation/README.md` |
| Fix: follower counts (profile lookups must not be restricted to one account) | Done, confirmed live: 25 of 29 creators found | `src/lib/xai/grok.ts` |
| Fix: creator history of 20 posts in two pages (10 posts per search is the limit) | Done, confirmed live: 2–5 Breakouts per run | `src/lib/xai/prompts.ts` |
| Fix: confirming re-read of featured posts by id | Done in the live test script and confirmed live (caught the one wrong post in 24); **must become an engine step** | `scripts/live/discovery.ts`, `docs/build/phase2/a1.md` |
| Re-run after the fixes: SEO, fitness, gaming | Done: all automatic checks pass. About $1.80 and 4–5 minutes per run with every safeguard. 42 posts hand-checked | `docs/validation/after-fixes` |
| Re-run after the fixes: AI, entrepreneurship | Open (both passed in round 1; re-run when the engine exists) | |
| Creator history for accounts that post many times a day (3 of 15 histories did not count, 1 came back empty) | Open | `docs/validation/README.md`, "Still open" |
| One request that looks up followers for several creators | Open | |

## 3. Research engine

| Item | Status | Instructions |
|---|---|---|
| Collection engine (plan, search, relevance, missing numbers, creator history, refinement, recovery) | Ready | `docs/build/phase2/a1.md` |
| Conversation and report writing (start research, follow-ups, report rules, content drafts) | Ready | `docs/build/phase2/a2.md` |

## 4. Background intelligence

| Item | Status | Instructions |
|---|---|---|
| Topic sweeps and the seven lenses (standouts, momentum, voices, debates, creators, patterns, opportunities) | Ready | `docs/build/phase2/b1.md` |
| System agents (metric refresh, explorer, briefings, digests, housekeeping), onboarding, email notifications | Ready | `docs/build/phase2/b2.md` |

## 5. Data behind the pages

| Item | Status | Instructions |
|---|---|---|
| Today feed, topics, homepage examples, public topic pages | Ready | `docs/build/phase2/c.md` |
| Creator reports, history, public creator pages, rankings, handle verification | Ready | `docs/build/phase2/d.md` |
| Saved items and watchlists | Ready | `docs/build/phase2/e1.md` |
| Sharing, referral statistics, removal requests | Ready | `docs/build/phase2/e2.md` |

## 6. Pages

| Item | Status |
|---|---|
| Sign-up, sign-in, password reset, email confirmation pages | Server actions and link handling built with the accounts layer; the page screens themselves are open |
| Onboarding (natural language, skippable) | Open |
| Today (default page after sign-in) | Open |
| Research workspace | Open |
| Creators, saved, watchlists, rankings | Open |
| Public homepage with real examples, public topic and creator pages, shared report pages | Open |
| Account settings (profile, email preferences, API keys, deletion) | Open |
| Admin console (controls, presets, pauses, cost monitoring, queues, health) with a test proving each control changes behaviour | Open |
| "In development" markers for Facebook, Instagram, TikTok, YouTube | Open |
| Legal, removal request, error and empty states, sitemap | Open |

## 7. API, MCP, browser extension

| Item | Status |
|---|---|
| REST API `/api/v1/*` with scoped keys and rate limits, written reference | Open (keys and limits exist in the accounts layer) |
| MCP server `/api/mcp` | Open (no notes were written; use the official MCP TypeScript SDK and its current documentation) |
| Browser extension (save or investigate a post on X), install and test instructions | Open |

## 8. Production

| Item | Status |
|---|---|
| Vercel access | Open — needs a Vercel access token (ask the owner; one item) |
| Supabase access for migrations | Open — needs a Supabase access token (ask the owner; one item) |
| Resend key for email | Open — the old project has none configured (ask the owner; one item) |
| Read-only audit of the live Supabase project before touching it | Open (`docs/notes/LEGACY_AUDIT.md` §2.11, §3.8) |
| Apply migrations to production, expose the `intel` schema | Open |
| Deploy, validate, cut over, keep rollback | Open (`docs/notes/LEGACY_AUDIT.md` §8, `docs/notes/VERCEL_NOTES.md`) |
| Switch off the old app's background collection at cutover | Open |
| Real email registration and password recovery with an authorised test inbox | Open |

## 9. Acceptance checks (from the specification, section 15)

All open until the engine and pages exist: relevance in SEO, meaningful performance, lesser-known creators,
no mislabelled breakouts, trend evidence, refinement, background findings, library growth, feed and research
agreeing, original recommendations, follow-ups, five industries, sources supporting findings, measured costs,
real email flows, cross-user privacy with several accounts, desktop and mobile in light and dark, admin,
creator analytics, sharing, referrals, API, MCP, extension, safe reuse of Supabase, working production deployment.
