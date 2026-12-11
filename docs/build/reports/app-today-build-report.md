# App frame, onboarding and Intelligence dashboard: build report

## Files written (all within my ownership)
- Frame: `src/app/(app)/{layout,loading,error}.tsx`; `src/components/shell/{AppGate,Fallbacks,ReloadButton}.tsx` (new). I also changed `AppNav.tsx` and `Frames.tsx`: the nav reads `usePathname()` inside Suspense, with static fallbacks (`TopNavFallback`, `BottomTabsFallback`). Without this, every dynamic route (`/today/drafts/[id]`, `/research/[id]` …) logged "usePathname() outside Suspense blocks prerendering". Existing exports are unchanged.
- Dashboard: `src/app/(app)/today/{page.tsx,actions.ts,research.ts}`, `today/drafts/[id]/{page,DraftContent,DraftWatcher}.tsx`. Components in `src/components/today/`: TodayContent, TodaySkeleton, FindingCard, FindingControls, FindingText, EvidenceDisclosure, BriefIdea, DraftButton, AskBox, SeenTracker, ShowMore, WarmingUp, ProgressWatcher, wording.ts, progress.ts, action-types.ts. In `src/components/topics/`: TopicRail, TopicControls.
- Onboarding: `src/app/(app)/welcome/{page,WelcomeContent,WelcomeForm}.tsx`, `welcome/actions.ts`.
- Polling: `src/app/api/app/today/progress/route.ts`, `src/app/api/app/today/drafts/[id]/route.ts`.
- Test: `tests/e2e/today.spec.ts`.

## Exported functions (main ones)
- Server actions (`today/actions.ts`), all returning `Promise<ActionResult>` (`{ ok: boolean; message?: string }`) unless noted:
  - `saveFindingAction(id)`, `unsaveFindingAction(id)`, `dismissFindingAction(id)`, `restoreFindingAction(id)`, `markSeenAction(ids: string[])`
  - `followTopicAction(topicId)`, `removeTopicAction(topicId)`
  - `addTopicAction(prev: TopicFormState, fd): Promise<TopicFormState>`
  - `askAction(prev, fd): Promise<TopicFormState>`: calls startResearch with origin "app", then redirects to `/research/<sessionId>`.
  - `draftAction(findingId, idea: IdeaInput | null)`: calls createDraft, then redirects to `/today/drafts/<id>`.
- Welcome actions: `submitInterestsAction(prev, fd)` (submitInterests, then redirect to /today), `skipWelcomeAction()`, `followFromWelcomeAction(topicId)` (follows the topic and sets onboarding to completed).
- `research.ts` (server-only bridge): `askQuestion(actor, q)`, `draftFromFinding(actor, findingId, idea)`, `readDraft(actor, id)`.
- `GET /api/app/today/progress` returns `{ topics[{id,name,status}], resolving, signature }`, or 401 / 503 as JSON. `GET /api/app/today/drafts/[id]` returns `{ id, status }`, or 401 / 404 / 503. Both send `no-store`.

## Behaviour
- Signed-out visitors are sent to `/login?next=<path>`. Accounts without a password go to /reset-password. If the session service is unavailable, the page says "We're busy". The operator link is for verified admins only.
- /today has:
  - the date in the customer's time zone and the brief headline, or honest fallbacks;
  - What to know, What to create (each idea with "Draft this"), From the audience and Creators to watch, each with an empty state;
  - per finding: Save, Hide with Undo, "New", seen tracking and scoped evidence (`ev-<findingId>-P1`), with low-reach posts never shown;
  - a warm-up progress panel with a watcher, and shortcuts at the top on phones.
- /welcome has the question with examples, Skip for now, suggested topics, and X live with the other platforms marked "in development".

## Checks run (real results)
- `npx tsc --noEmit`: exit 0, no errors in the project.
- `npx eslint` on all my files and the spec: exit 0, 0 problems.
- `npx playwright test tests/e2e/today.spec.ts` (desktop at 1440 and Pixel 7, 14 tests):
  - Run A: 14/14 passed.
  - Run B: 8 passed, 1 failed (mobile "welcome" sign-in), 5 not run. I did not capture the cause. Earlier, a failed sign-in showed "We're busy", which is the shared per-IP sign-in limit (30 per 15 minutes for every suite on 127.0.0.1).
  - Mobile rerun: 7/7. Run C: 14/14.
- curl while signed out: /today, /welcome and /today/drafts/<uuid> return 200 with a client redirect to login; both APIs return 401 JSON.
- Playwright screenshots at 375 and 1440, light and dark, all reviewed, with no console or page errors: /welcome, /today popular, warm-up (my own uniquely named candidate topic, deleted afterwards), /today with SEO, and the draft page pending and ready.
- Cleanup after the runs: no `today-*@example.test` users, no orphan jobs, no warm-up topics left.

## Not verified or left out
- I did not exercise the success path of "Ask anything" (start research, open `/research/[id]`). It would run research against the shared library, and /research pages are not in the tree yet. Only its refusal path is tested.
- I did not exercise the success path of a /welcome description end to end, because the onboarding job creates topics and sweeps. Only validation and Skip are tested.
- I saw the warm-up to ready refresh only as rendering, not as a live transition.
- There are no unit tests for `wording.ts` or `progress.ts`: no unit test file is in my ownership.

## Assumptions about other layers
- The a2 services (`sessions.ts` startResearch, `content.ts` createDraft and getDraft) appeared during my build and match my calls.
- `/research/[id]`, `/creators/[handle]` and `/check-email?for=signup` are built by others.
- Visiting /today and drafting starts the worker (product behaviour). In the shared dev database, that run also picks up other engineers' queued jobs.

## Changes needed in files I don't own
1. **`src/lib/ui/cn.ts`**: plain `twMerge` treats the custom sizes (`text-small`, `text-item`, `text-lead`, `text-title`, `text-label`, `text-section`) as colours. `cn("text-small text-muted")` silently drops the size, and `buttonClass(…,"sm")` drops the variant's text colour. Fix: use `extendTailwindMerge({ extend: { classGroups: { "font-size": [{ text: ["small","item","lead","title","label","section"] }] } } })`. I used `clsx` in my components to work around it.
2. **`src/components/evidence/Prose.tsx` / `PostEvidence.tsx`**: `EvidenceRef` links to a fixed `#evidence-P1` and `showAlias` sets that same id. These collide when several findings are on one page. Add an optional `href` / `anchorId` prop; I wrote a scoped chip instead.
3. **`src/proxy.ts`**: sending signed-out visitors on app paths to login with a real 307 would remove the client-side redirect with status 200. It would also stop the dev log line "Could not validate `instant`", which every signed-in route currently logs when visited signed out.
4. **Auth limits (`src/lib/limits/rate.ts`)**: local e2e suites share one IP bucket, which makes sign-in flaky. Consider a higher limit, or an override for local and test use.
