YOUR TASK: build the public website: home page with real examples, platforms, public topic pages, shared snapshots, developer documentation, legal pages, removal requests, sitemap, robots, metadata and the global error pages.

READ: docs/build/phase4/pages-common.md (binding), docs/DESIGN_SYSTEM.md §5 ("Home") and §6, docs/INTERFACES.md (for the developer page), docs/build/phase2/c.md (public.ts) and e2.md (sharing, removals), and the source of src/lib/feed/public.ts, src/lib/share, src/lib/removals, src/lib/creators/public.ts.

YOUR FILES
- src/app/page.tsx (replace the placeholder) and src/app/(marketing)/** (/platforms, /topics, /topics/[slug], /developers, /privacy, /terms, /removal), src/app/r/[token]/** (public shared snapshots: research reports and drafts; noindex; "Create your free account" call to action), src/app/sitemap.ts, src/app/robots.ts, src/app/not-found.tsx, src/app/error.tsx, src/app/global-error.tsx, src/app/opengraph-image.tsx (brand card) and metadata in src/app/layout.tsx (only the metadata export and the <head> concerns; keep everything else in that file working)
- src/components/marketing/**
- tests/e2e/public-site.spec.ts

WHAT TO BUILD
- Home: one clear promise and one primary action (Create free account), then REAL examples from the library (getHomepageExamples: a breakout with its numbers and the creator's usual results; an emerging subject with its evidence) — when the library has none yet, show the explanation of what customers will see without inventing any example; how it works in three plain steps; why the evidence can be trusted (measured numbers, compared with each creator's own usual results, sources linked); platforms (X now, others in development); closing call to action. No stock imagery, logo walls, testimonials or invented statistics.
- /developers: the REST API (base URL, authentication with keys from Settings, every endpoint from docs/INTERFACES.md §2 with an example, link to /api/v1/openapi.json), the MCP server (URL /api/mcp, how to add it to an MCP client with the key as a bearer token, the tools list), the browser extension (download link /downloads/legiit-intelligence-extension.zip, install and connect steps). Keep it accurate to the interfaces doc.
- /privacy and /terms in plain English, accurate to what the product does (public X data read through a third-party AI service, account data, email, cookies for sign-in only, deletion, removal requests, no sale of data); mark them clearly as needing the owner's legal review at the top of the source file (a comment, not on the page).
- /removal: the public removal request form (post or creator), what happens next.
- Sitemap: home, platforms, developers, legal, public topics and public creators (only what the data layers mark public).
