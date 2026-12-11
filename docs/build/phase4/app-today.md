YOUR TASK: build the signed-in frame, onboarding and the Intelligence dashboard ("Today"): the page every customer lands on after signing in, answering "What should I know and create today?".

READ: docs/build/phase4/pages-common.md (binding), docs/DESIGN_SYSTEM.md §5 ("Welcome", "Intelligence dashboard"), docs/BACKGROUND_AGENTS.md §5–§6, docs/build/phase2/c.md and b2.md (the data you render), and the source of src/lib/feed (today.ts getToday, state.ts, topics.ts), src/lib/agents (onboarding.ts, briefing.ts), src/lib/saved, src/lib/research/sessions.ts (starting research from the "Ask anything" box), src/lib/auth (getActor, requireActor, requireVerifiedActor, profile).

YOUR FILES
- src/app/(app)/layout.tsx (signed-in frame using AppFrame/TopNav/BottomTabs/AccountMenu; signed-out visitors are sent to /login?next=<path>; customers who have not chosen a password yet are sent to /reset-password; the frame shows the "admin" link only to operators), src/app/(app)/loading.tsx, src/app/(app)/error.tsx
- src/app/(app)/today/**, src/app/(app)/welcome/**
- src/components/today/**, src/components/topics/**
- src/app/api/app/today/** (polling of first-research progress, if you need it)
- src/components/shell/** (you may extend the nav and frames: add Rankings/Watchlists/Referrals/Settings entries where DESIGN_SYSTEM places them; keep existing exports working)
- tests/e2e/today.spec.ts

WHAT TO BUILD
- /welcome: one natural-language question ("What do you create, and for whom?") with examples; optional; "Skip for now" always visible; submitting hands the text to the onboarding service (it resolves topics and starts background research) and lands on /today. Also lets the customer pick suggested topics directly.
- /today: date and the briefing headline (what matters today); "What to know" (standouts with evidence, momentum), "What to create" (ideas grounded in findings, each with "Draft this" that starts content generation through the research/content service and links to the result), "From the audience", "Creators to watch"; per finding: save, dismiss (hide), mark seen, open its evidence; right rail on desktop (stacked on mobile): the customer's topics with add/remove and their status (ready / researching / queued) and a compact "Ask anything" box that starts research and opens /research/[id]. While the first research runs: honest progress (what is being researched, what will appear), never fake content. Empty states for a customer without topics (invite to /welcome) and for topics with no findings yet.
- Everything the dashboard shows comes from getToday and the feed services: one qualification system, so the feed and research never disagree.
