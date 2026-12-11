YOUR TASK: build the creator pages (grader, history, public creator pages, rankings, handle verification) and the customer's collections (Saved, Watchlists).

READ: docs/build/phase4/pages-common.md (binding), docs/DESIGN_SYSTEM.md §5 ("Creators", "Saved, Watchlists, Rankings"), docs/build/phase2/d.md and e1.md, and the source of src/lib/creators (report.ts, history.ts, public.ts, rankings.ts, verify.ts, types.ts), src/lib/saved, src/lib/watchlists.

YOUR FILES
- src/app/(app)/creators/page.tsx (the tool: enter any public handle or profile link; recent reports), src/app/creators/[handle]/** (one page for everyone: the public creator page when the creator is public; for the signed-in customer who requested a report, also their report status, history, "refresh" and "watch" actions; signed-out visitors to a non-public creator get a not-found page), src/app/rankings/** (public voluntary rankings), src/app/(app)/creators/verify/** if verification needs its own screen
- src/app/(app)/saved/**, src/app/(app)/watchlists/**
- src/components/creators/**, src/components/saved/**, src/components/watchlists/**
- src/app/api/app/creators/** (report status polling)
- tests/e2e/creators-collections.spec.ts

WHAT TO BUILD
- Creator report: typical reach (this creator's usual results), consistency, breakout rate, what the best posts have in common, best posts as evidence, tracked history over time, limitations. A clear note on every creator page: public data only, not affiliated with the creator, entering a handle does not claim ownership. No private analytics of any kind.
- Rankings: only creators who opted in through verification; explain how to join (verification code in the public bio).
- Saved: one library of saved posts, findings, research and drafts with notes and tags, filters, remove; saving a post by link. Watchlists: creators and topics, add/remove, what changed since the last visit where the data layer provides it.
