YOUR TASK: build the MCP server at /api/mcp exactly as docs/INTERFACES.md §3 specifies, so customers can use Legiit Intelligence from MCP clients (Claude, Cursor and others) with their API key.

READ: docs/build/phase4/pages-common.md (binding where relevant), docs/INTERFACES.md IN FULL, docs/ARCHITECTURE.md §6, docs/notes/NEXT_CONVENTIONS.md (route handlers), and the source of src/lib/auth/api-keys.ts and the data layers the tools call. No MCP SDK is installed and you may not add one: implement the protocol by hand.

YOUR FILES
- src/lib/mcp/** (protocol.ts: JSON-RPC 2.0 parsing and responses, version negotiation; tools.ts: the twelve tools with JSON Schema inputs generated from zod and compact results; server.ts: dispatch)
- src/app/api/mcp/route.ts
- tests/unit/mcp-*.test.ts, tests/integration/mcp.test.ts

PROTOCOL (Streamable HTTP, stateless, JSON responses)
- POST /api/mcp with a JSON-RPC request (or a batch if the negotiated version allows it) → application/json response. Notifications (no id) → 202 with no body. GET → 405 (no server-initiated stream). DELETE → 405.
- initialize: answer with the client's requested protocolVersion when it is one of 2025-03-26, 2025-06-18 or 2025-11-25, otherwise 2025-06-18; capabilities { tools: { listChanged: false } }; serverInfo { name: "legiit-intelligence", version }; instructions: one short paragraph on what the tools measure.
- Methods: initialize, notifications/initialized, ping, tools/list, tools/call; anything else → -32601. Invalid JSON → -32700; invalid params → -32602. Tool failures are returned as a successful result with isError: true and a customer-safe message.
- Authentication: Authorization: Bearer <API key> on every request (401 with WWW-Authenticate: Bearer when missing or invalid); per-tool scope checks; the same rate limits and allowances as the REST API. Validate the Origin header when present (allow the site's own origin and absent origins; refuse others) per the transport's security guidance.
- Tool results: compact JSON in structuredContent plus a short text summary in content; full reports only with detail: "full"; get_research supports wait_seconds ≤ 50 (poll the stored run, never block a worker).
- Tests: initialize/version negotiation, tools/list, every tool with the demo provider, scope refusal, bad key, cross-account isolation, malformed requests.
## Integration notes from the layers already built (binding; same as the REST API brief)

- Browser extension (docs/build/reports/extension-build-report.md, extension/lib/api.js): requests carry
  `X-Legiit-Client: extension/<version>`. Record such requests as coming from the extension: research session
  origin "extension", SaveSource "extension", creator report `via: "extension"`. `GET /me` returns the account
  email and name, the key's scopes and the allowances. `POST /investigate` answers 202 `{session_id, run_id}`;
  `POST /creators/reports` answers 202 `{report_id}`; errors are `{error:{code,message}}`, a 429 carries
  `allowance_reached` or `rate_limited` with `Retry-After`. /api/v1 never redirects and always answers JSON.
  Check the extension's unit tests still pass against your responses (`npx vitest run tests/unit/extension-*`).
- Collections: a "paused" refusal (customer research paused by the operator) maps to 503; "unavailable" is not
  retried automatically; saved posts are labelled by `classLabel`, never by `evidence.role`. Saving an unknown
  post reads it at once (confirmed email, 40 a day) and is refused while customer research is paused.
- Creators: pass the client address (clientIp) for anonymous creator reports and call
  `after(() => requestWorkerRun())` after queueing any job (research, follow-up, content, creator report, save
  read).
- Research start (src/lib/research/sessions.ts startResearch) never wakes the worker itself: request code does.
