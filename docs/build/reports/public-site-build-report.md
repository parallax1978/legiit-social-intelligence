PUBLIC SITE BUILD REPORT

FILES WRITTEN
- src/app/page.tsx
- src/app/(marketing)/layout.tsx, platforms/page.tsx, topics/page.tsx, topics/[slug]/page.tsx, developers/page.tsx, privacy/page.tsx, terms/page.tsx, removal/page.tsx, removal/actions.ts
- src/app/r/[token]/page.tsx
- src/app/sitemap.ts, robots.ts, not-found.tsx, error.tsx, global-error.tsx, opengraph-image.tsx
- src/app/layout.tsx: only the metadata changed. The static `metadata` is now `generateMetadata()`, with metadataBase from env.siteUrl(), the title template, robots, Open Graph and Twitter card.
- src/components/marketing/: MarketingShell.tsx, Home.tsx, Findings.tsx, EvidenceText.tsx, Shared.tsx, Legal.tsx, RemovalForm.tsx, CallToAction.tsx, CodeBlock.tsx, platforms.tsx, data.ts (server-only), developer-docs.ts, cn.ts, og/Inter-SemiBold.otf and og/OFL.txt (Inter is under the SIL Open Font License)
- tests/e2e/public-site.spec.ts
- docs/build/reports/public-site-build-report.md

EXPORTED FUNCTIONS
- data.ts:
  - isTopicSlug(value: string): boolean
  - loadHomeContent(): Promise<HomeContent>
  - loadPublicTopic(slug: string): Promise<TopicContent>
  - loadTopicDirectory(cursor: string | null): Promise<DirectoryContent>
  - prebuiltTopicSlugs(): Promise<string[]>
  - publicSitemapEntries(): Promise<SitemapEntries>
  - DIRECTORY_PAGE_SIZE = 48
- developer-docs.ts: ENDPOINT_GROUPS, MCP_TOOLS, SCOPE_LABEL, curlExample(base: string, endpoint: Endpoint): string
- EvidenceText.tsx:
  - evidenceAnchor(scope, alias): string
  - findingScope(id): string
  - aliasesOf(items): Set<string>
  - citedAliases(texts): Set<string>
  - components RefText, RefChip, ScopedEvidence({items, scope, cited?, visible?, variant?, columns?, className?})
- Findings.tsx: evidenceLevelText(finding): string; components Interpretation, StandoutFinding, MomentumFinding, PatternFinding, VoiceFinding, OpportunityFinding, CreatorFinding, FindingView, StandoutClass
- removal/actions.ts: requestRemovalAction(_previous: FormState, formData: FormData): Promise<FormState>
- cn.ts: cn(...inputs: ClassValue[]): string
- Components: MarketingShell, Band, PageIntro, the Home* sections, the Shared* views, LegalPage, RemovalForm, CallToAction, CodeBlock, PlatformList, PlatformStatus.

CHECKS RUN (real results)
- npx tsc --noEmit: exit 0, no output. This was the final run, after every edit.
- npx eslint on all of my files and the spec: exit 0, 0 problems.
- npx playwright test tests/e2e/public-site.spec.ts covers 13 tests on each of the desktop and mobile projects, 26 in all. They passed on two runs in a row (26 passed, then 26 passed).
  - An earlier run failed 26 out of 26. The dev server had been killed (SIGKILL; I did not cause or restart it). After someone else restarted it, a run had 25 passed and 1 failed: a robots-meta read raced a dev reload. I made that check retry.
- After the runs, the database holds no rows from this test: no share-*@example.test users, no shares, no removal_requests, no removal audit entries, no removal rate-limit windows.
- curl: 200 for every public route; an unknown topic shows the noindex not-found UI; an unknown path returns 404.
- Playwright screenshots at 375 and 1440, light and dark, for every page. There is no sideways scrolling and no console errors. The dev log shows no errors from my routes.

WHAT THE SPEC COVERS
- Home (promise, sign-up, examples or explanation, three steps, platform statuses, no images); topic directory and page (canonical, chips resolve); not-found.
- /developers against every endpoint and tool parsed from INTERFACES.md §2 and §3, with a curl example each and no real key.
- Legal anchors, robots, sitemap, OG image, and a guard against internal wording.
- Removal: invalid link rejected; a real request stored once, id never shown; request, audit row and rate-limit use cleaned up.
- Shared research (with a withdrawn post), draft, revoked and malformed links: noindex, call to action, view count.

UNVERIFIED OR LEFT OUT
- The shared creator-report view (it reuses ReportBody) is type-checked only and has not been rendered in a browser.
- error.tsx and global-error.tsx have not been triggered in a browser.
- The directory's invalid-cursor state and the "unavailable" data states have not been exercised.
- No unit tests: none are in my file list.

ASSUMPTIONS ABOUT OTHER LAYERS
- getHomepageExamples, getPublicTopic, listPublicTopics, listPublicCreators, and listFindings({publicTopicsOnly}) plus getPosts (for the emerging subject) behave as typed.
- ReportBody is imported from src/components/creators/ReportSections.tsx.
- /api/v1 and /api/mcp do not exist yet. /developers documents INTERFACES.md as written.
- Public pages are cached (tags public-site, public-home, public-topics, public-topic:<slug>, public-sitemap): hours on success, seconds or minutes after a failure.

CHANGES NEEDED IN FILES I DO NOT OWN
1. src/lib/ui/cn.ts (bug, app-wide): tailwind-merge reads the type roles as text colours. For example, cn("text-small text-muted") returns "text-muted".
   - Effect: size="sm" primary buttons lose text-white and show dark text on the gradient in the light theme (the header's "Create free account"). Many shared labels lose their size.
   - Fix: extendTailwindMerge({ extend: { classGroups: { "font-size": [{ text: ["display","headline","title","section","item","lead","body","small","label"] }] } } }).
   - Until then my files use src/components/marketing/cn.ts, and MarketingShell forces white text on the header's gradient button. Remove both workarounds after the fix.
2. src/components/shell/Frames.tsx MarketingHeader: below 420px its controls overflow the screen by 45px. Hide "Sign in" or tighten the gaps there. MarketingShell hides "Sign in" below 420px until that is fixed.
3. Frames.tsx MARKETING_LINKS and the footer: add "Topics" (/topics).
4. docs/INTERFACES.md §1 says keys are made on the "Developers page". They are made at /settings/developer-keys.
5. The feed and creators layers: when public findings or pages change, call revalidateTag for public-topic:<slug>, public-topics, public-home and public-sitemap so updates show sooner.
6. PostEvidence compact cards: the "High performer" label wraps onto two lines in narrow cards. This is minor.

CONTENT FLAGS FOR THE OWNER
- Privacy and terms carry a LEGAL REVIEW REQUIRED comment in the source. Legal needs to fill in the entity, a contact address, sub-processors, retention periods and governing law. The site has no contact address yet.
- Privacy lists the theme and referral cookies as well as sign-in cookies, because the app sets them.
- Removal requests send no automatic email, so the pages do not promise one.
