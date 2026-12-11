# Implementation checklist

Status key: **Done** (built and tested) · **Built** (code exists, review or tests still open) · **Running** (being
built now) · **Ready** (instructions written, not started) · **Open** (not started).

Last updated: 2026-12-11. The order below is the order of work. Item 2 comes before everything after it.

## 1. Foundation

| Item | Status | Where |
|---|---|---|
| Product architecture and contracts | Done | `docs/ARCHITECTURE.md`, `docs/INTERFACES.md`, `docs/RESEARCH_ENGINE.md`, `docs/BACKGROUND_AGENTS.md` |
| Brand and design system (colours, type, shell, evidence components) | Done | `docs/DESIGN_SYSTEM.md`, `src/components`, `src/app/dev/preview` |
| Database: isolated `intel` schema, 9 migrations, row-level privacy rules | Done (local); not yet applied to production | `supabase/migrations` |
| Measurement core: validation of retrieved posts, baselines, the four performance classes, trends, originality, figure guard | Done, 157 unit tests | `src/lib/intel`, `src/lib/research/figures.ts` |
| Operating policy and presets (Balanced, Deep Intelligence, Aggressive Database Growth) | Done | `src/lib/settings/policy.ts` |
| Research run storage, progress, findings storage | Done, integration tests | `src/lib/research/runs.ts`, `src/lib/agents` |
| Provider layer (the only code that talks to Grok), offline demo provider, cost ledger | Built; review running | `src/lib/xai` |
| Library layer (posts, creators, observations, baselines, topics, reuse of fresh searches) | Built; review running | `src/lib/corpus` |
| Job queue, worker, scheduler | Running | `src/lib/jobs` |
| Accounts: sign-up, email confirmation, sign-in, password reset, account deletion, API keys, usage limits, email templates, unsubscribe | Built; review running | `src/lib/auth`, `src/lib/email`, `src/lib/limits`, `src/app/(auth)` |

## 2. Live validation of discovery (the priority)

| Item | Status | Where |
|---|---|---|
| Live test script: real searches, relevance, missing numbers, creator history, classification, measured cost | Done | `scripts/live/discovery.ts` |
| xAI key available to the build environment | Done (saved on the cloud environment, checked) | |
| Live runs: SEO, AI, entrepreneurship, fitness, gaming | See `docs/validation/README.md` | `docs/validation` |
| Hand check of representative posts against X | Open | |
| Decision: is the discovery approach good enough to build the engine on as designed? | See `docs/HANDOVER.md` | |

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
| Sign-up, sign-in, password reset, email confirmation pages | Built (with the accounts layer) |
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
| MCP server `/api/mcp` | Open (notes: `docs/notes/MCP_NOTES.md` when finished) |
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
