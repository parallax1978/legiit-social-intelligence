YOUR TASK: build the Research workspace: where customers ask questions, watch research happen, read the report with its evidence, ask follow-ups, generate original content, investigate a single X post, save and share.

READ: docs/build/phase4/pages-common.md (binding), docs/DESIGN_SYSTEM.md §5 ("Research workspace"), docs/RESEARCH_ENGINE.md §1, §4 (progress keys and wording), §3.6–3.8, docs/build/phase2/a2.md (the services you call), docs/notes/LEGACY_AUDIT.md §7 (product lessons), and the source of src/lib/research (sessions.ts, followup.ts, content.ts, views.ts, types.ts), src/lib/saved, src/lib/share, src/lib/limits (allowances and their messages).

YOUR FILES
- src/app/(app)/research/** (/research and /research/[id])
- src/components/research/**
- src/app/api/app/research/** (status polling for live progress, follow-up answers and drafts)
- tests/e2e/research.spec.ts

WHAT TO BUILD
- /research: a composer ("What do you want to find out?") with depth choice (quick / standard / deep, each with a plain explanation of time and thoroughness), example questions, an "Investigate a post" entry that accepts an X post link, the remaining allowance for today in plain words, platform choice showing X live and the others "In development"; the list of past research (title, status, date), with delete.
- /research/[id]: the conversation as a document: question, live progress steps (ProgressSteps with the engine's stable keys and wording, updating by polling without full reloads), then the report: answer first, then findings, patterns, trends, audience, opportunities, limitations, each claim linked to its evidence (EvidenceRefs), the evidence list grouped by class (Breakout, High performer, Emerging, Discussion — never mixed, labelled honestly, with "how we know"), suggested follow-ups, a composer for follow-up questions and content requests (content drafts rendered with copy buttons and the evidence they draw on). Explicit Share (creates a public link through the sharing service, shows it with copy and revoke) and Save actions. Failed and partial research explain what happened and offer the next step. Allowance reached: a clear message with when it resets.
- Never show internal words (see common.md). Long reports must remain readable on a phone.
