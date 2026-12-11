# Interfaces: REST API, MCP server, browser extension

All three act for one customer through an **API key** and reach exactly the same data-access functions
as the web app (`src/lib/*`). They add no privileges of their own.

## 1. API keys

- Created and revoked in the app (Settings → Developer keys, /settings/developer-keys). Shown once; only a SHA-256 hash is stored.
- Format: `li_<8 public chars>_<32 secret chars>`. The public part identifies the key in lists.
- Scopes: `read`, `research`, `write`. A key created for the extension gets all three.
- Sent as `Authorization: Bearer <key>`.
- Limits: `usage.apiRequestsPerMinute` per key; research, reports and drafts count against the same
  daily allowances as in the app. Every response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining`,
  `X-RateLimit-Reset`.

## 2. REST API (`/api/v1`)

Conventions: JSON in and out; `snake_case` fields; ISO 8601 UTC timestamps; unknown numbers are `null`;
lists return `{ "data": [...], "next_cursor": string | null }`; errors return
`{ "error": { "code": string, "message": string } }` with a matching HTTP status
(400 invalid_request, 401 unauthorized, 403 forbidden, 404 not_found, 409 conflict,
422 unprocessable, 429 rate_limited / allowance_reached, 503 unavailable).
Long work returns `202` with an id to poll.

| Method and path | Scope | Purpose |
|---|---|---|
| `GET /me` | read | Account and remaining allowances |
| `GET /topics` · `POST /topics` `{ name }` · `DELETE /topics/{id}` | read / write | Followed topics |
| `GET /feed?kind=&topic=&limit=&cursor=` | read | Findings for followed topics (the dashboard as data) |
| `GET /findings/{id}` | read | One finding with its evidence |
| `GET /posts?q=&topic=&class=&since=&limit=&cursor=` | read | Search the library of measured posts |
| `GET /posts/{id}` | read | A post, its assessment and its observation history |
| `POST /research` `{ question, depth?, session_id? }` | research | Start research → `202 { session_id, run_id }` |
| `GET /research` | read | Research sessions |
| `GET /research/{session_id}` | read | Session with messages and reports |
| `GET /research/runs/{run_id}` | read | Status, progress, report |
| `POST /research/{session_id}/messages` `{ text }` | research | Follow-up question or content request → `202 { message_id }` |
| `DELETE /research/{session_id}` | write | Delete a session |
| `POST /investigate` `{ post_url, question? }` | research | Research one X post → `202 { session_id, run_id }` |
| `POST /creators/reports` `{ handle }` | research | Creator report on a public handle → `202 { report_id }` |
| `GET /creators/reports/{id}` | read | Report status and result |
| `GET /creators/{handle}` | read | Latest public summary for a creator, if one exists |
| `GET /saved` · `POST /saved` `{ post_url \| post_id \| finding_id \| session_id, note?, tags? }` · `DELETE /saved/{id}` | read / write | Saved items |
| `POST /drafts` `{ session_id \| finding_id, kind, platform?, count?, instructions? }` | research | Generate original content → `202 { draft_id }` |
| `GET /drafts` · `GET /drafts/{id}` | read | Generated content |
| `GET /openapi.json` | none | OpenAPI 3.1 description (public) |

Response objects reuse the app's contracts: `EvidenceItem`, `Report`, `Finding`, `DraftContent`
(`src/lib/research/types.ts`, `src/lib/feed/types.ts`). The OpenAPI document is generated from the
same zod schemas, so documentation and behaviour cannot drift.

Saving a post by URL that is not yet in the library stores the post id and author handle from the URL
and schedules one measurement; the extension and API never submit numbers themselves.

## 3. MCP server (`/api/mcp`)

Streamable HTTP transport, stateless, JSON responses. Authentication: the same API key as a Bearer
token. Implementation: `src/lib/mcp/` (protocol handling in `protocol.ts`, tool list in `definitions.ts`, tools in `tools.ts`).

| Tool | Scope | What it does |
|---|---|---|
| `search_library` | read | Find measured posts by subject, class, recency |
| `get_feed` | read | Current findings for the customer's topics |
| `start_research` | research | Start research; returns ids immediately |
| `get_research` | read | Status and, when finished, the report (optional `wait_seconds` ≤ 50) |
| `ask_followup` | research | Ask a follow-up inside a session |
| `investigate_post` | research | Research one X post by URL |
| `grade_creator` | research | Start a creator report for a public handle |
| `get_creator_report` | read | Report status and result |
| `save_item` | write | Save a post, finding or session |
| `create_content` | research | Generate original content from a session or finding |
| `get_draft` | read | Generated content |
| `get_usage` | read | Remaining allowances |

Tool descriptions state plainly what is measured and what is interpretation. Tool results are compact
JSON plus a short text summary; long reports are returned in full only when asked (`detail: "full"`).

## 4. Browser extension (`/extension`)

Manifest V3, Chromium browsers, no build step. It does three things on X:

- **Save** the post you are looking at to your Legiit Intelligence library.
- **Investigate** it — starts research on whether it is a genuine breakout and why.
- **Report on the creator** — starts a creator report for the post's author.

Design constraints:

- It sends only the post URL (or handle). It never reads or submits numbers from the page.
- Minimal permissions: `storage`, `activeTab`, `contextMenus`, and host access only to the Legiit
  Intelligence site. No access to X page content beyond the tab's URL.
- The customer connects it by creating an extension key in Settings → Developer keys (/settings/developer-keys) and pasting it into
  the extension's options. The key is kept in `chrome.storage.local`.
- Distribution: loaded unpacked or from a zip the app serves. There is no store listing, and the
  product does not claim one.

Install and test instructions live in `extension/README.md` and on the Developers page.
