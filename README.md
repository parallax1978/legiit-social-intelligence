# Legiit Intelligence

Social media intelligence for X: finds genuinely successful content, explains why it worked and turns it into
original content ideas. Next.js and TypeScript on Vercel, Supabase for data and sign-in, xAI Grok with native
X search for all research, Resend for email.

**Start here:** [`docs/HANDOVER.md`](docs/HANDOVER.md), then [`docs/CHECKLIST.md`](docs/CHECKLIST.md).

| Document | What it holds |
|---|---|
| `docs/HANDOVER.md` | State of the build, rules, outstanding issues, remaining tasks and decisions |
| `docs/CHECKLIST.md` | Implementation checklist with the status of every part |
| `docs/ARCHITECTURE.md` | Master architecture |
| `docs/RESEARCH_ENGINE.md`, `docs/BACKGROUND_AGENTS.md`, `docs/INTERFACES.md`, `docs/DESIGN_SYSTEM.md` | Detailed designs and contracts |
| `docs/validation/` | Live validation of discovery with real Grok searches, with measured costs |
| `docs/build/phase2/` | File-level build instructions for the parts not built yet |
| `docs/build/reports/` | Build reports per layer and the accounts security review |
| `docs/notes/` | Verified notes on xAI, Next.js, Supabase, Vercel and the previous app |

## Commands

```bash
npm run check
```

Type-check, lint and unit tests.

```bash
npm run test:integration
```

Integration tests against the local Supabase stack (`npx supabase start` first; run suites one at a time).

Settings are listed in `.env.example`. Every one is optional at build time; a missing one only disables the
feature that needs it.
