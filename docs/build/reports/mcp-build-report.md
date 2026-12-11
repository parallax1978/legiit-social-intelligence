MCP BUILD REPORT (phase 4, /api/mcp)

FILES WRITTEN (all new; nothing else touched)
- src/lib/mcp/protocol.ts (pure): versions, JSON-RPC shapes, parsing, Origin/Accept checks, initialize, tool results.
- src/lib/mcp/definitions.ts (pure): the 12 tools, strict zod schemas, JSON Schema listing, argument parsing.
- src/lib/mcp/format.ts (pure): compact customer-worded outputs and short summaries.
- src/lib/mcp/poll.ts (pure): bounded polling.
- src/lib/mcp/library.ts (server-only): library search with a keyset cursor.
- src/lib/mcp/auth.ts (server-only): Bearer key, scopes, per-minute limit, batch charging.
- src/lib/mcp/tools.ts (server-only): the 12 tool handlers.
- src/lib/mcp/server.ts (server-only): the transport.
- src/app/api/mcp/route.ts: POST, GET, DELETE; maxDuration 60; after() and revalidateTag as hooks.
- Tests: tests/unit/mcp-protocol, mcp-definitions, mcp-format, mcp-poll and mcp-server (.test.ts); tests/integration/mcp.test.ts.

MAIN EXPORTS
- handleMcpPost(request: Request, hooks: McpHooks, opts?: McpOptions): Promise<Response>
- handleMcpOther(request: Request, opts?: McpOptions): Response
- McpHooks = { schedule(task: () => Promise<unknown>): void; revalidateCreator?(handle: string): void }
- callTool(name: ToolName, rawArguments: unknown, ctx: ToolContext): Promise<ToolCallOutcome>
- authenticateMcp(request: Request): Promise<McpAuth>; chargeExtraMessages(actor: Actor, extra: number)
- searchLibrary(actor: Actor, search: LibrarySearch): Promise<LibraryPage>; encodeLibraryCursor / decodeLibraryCursor
- listTools(version), inputJsonSchema(name), parseArguments(name, args)
- negotiateVersion(requested), initializeResult(requested), classifyMessage(value), parseBody(text), originAllowed(origin, allowed), toolSuccess(summary, data), toolFailure(code, message, extra?)
- pollUntil(read, done, { waitMs, deadline?, intervalMs?, clock?, sleep? })
- Formatters (view, detail) to object, plus one-line summaries: postOut, searchOut, feedOut, reportOut, runOut, sessionOut, draftOut, creatorReportOut, savedOut, usageOut

BEHAVIOUR
- Stateless Streamable HTTP. Responses are JSON only, with no session id.
- Check order: Origin (403), Accept (406), Content-Type (415), MCP-Protocol-Version (400 if unsupported; missing means 2025-03-26), size (413, 256 KiB), key (401 with WWW-Authenticate: Bearer, 429 with Retry-After, 503), JSON (-32700), shape (-32600).
- Notifications only: 202, no body. GET/DELETE: 405 with Allow: POST. Unknown method: -32601.
- initialize echoes 2025-03-26, 2025-06-18 or 2025-11-25, else answers 2025-06-18, with {tools:{listChanged:false}}, serverInfo legiit-intelligence 1.0.0 and instructions.
- Batches are accepted only under 2025-03-26, at most 20 messages. Each extra message counts against the key's per-minute limit.
- Invalid arguments give -32602 before 2025-11-25. From 2025-11-25 on they give an isError result, as that version asks.
- Every tool result carries content [summary text, JSON text] and structuredContent. Full reports come only with detail "full". get_research and get_draft accept wait_seconds up to 50; they poll the stored row within a 50-second request deadline.
- Every key sees all 12 tools; scope is checked per call (isError, code "forbidden", naming the permission).
- "paused" and "unavailable" are tool errors with those codes (REST: 503 for paused); nothing is retried automatically.
- Saved posts carry classLabel; save_item on an unknown link reads the post; grade_creator passes the client IP; create_content passes origin "mcp".
- Every queued job (research, follow-up, investigation, content, creator report, save read) schedules a single requestWorkerRun through after().

CHECKS RUN (real output)
- npx tsc --noEmit -p .: 0 errors.
- npx eslint src/lib/mcp src/app/api/mcp tests/integration/mcp.test.ts tests/unit/mcp-*.test.ts: clean.
- Unit tests, 5 files: 61/61 passed, run twice.
- Integration test tests/integration/mcp.test.ts: 19/19 passed, run twice (about 8 s per run). It covers:
  - initialize and version negotiation, and tools/list;
  - every tool on the demo provider;
  - scope refusal; bad, revoked and expired keys;
  - cross-account isolation, pause, batches and malformed requests.
  After each run psql showed none of my rows left.
- Live dev server, probes that change nothing:
  - GET /api/mcp returned 405 with Allow: POST.
  - POST without a key returned 401 with WWW-Authenticate.
  - A foreign Origin returned 403.

NOT VERIFIED / LEFT OUT
- Not tried with a real MCP client; no tool called through the live server (it would queue real work).
- No SSE stream, resources, prompts or listChanged notifications (not asked for).
- INTERFACES §3 refers to docs/notes/MCP_AND_EXTENSION_NOTES.md, which does not exist. I worked from INTERFACES and the brief.
- Incident: an early integration run investigated a post with the default question. The demo provider named a topic and accounts after the question's words ("genuinely-break-out", demo_out_*). I deleted the rows that run created: 1 topic, its 4 search-ledger rows and 9 creators. The test now cancels that run before it runs; only a question unique to the test file is carried through.
- Not mine, left alone: topic "made-way" with demo_way_* creators; a run, session and draft for user 1b0851e5-a75f-4eed-8298-3f2df902a7d7.

ASSUMPTIONS ABOUT OTHER LAYERS
- actorFromApiKey enforces the per-minute key limit, the bad-key throttle and revocation and expiry. I only call it.
- search_library trusts the stored classification; it does not reassess.
- The research, content, creator-report and saved layers queue their own jobs and never wake the worker.
- REST also sends X-RateLimit-Reset as Unix seconds. I checked src/lib/api/http.ts and it does.

CHANGES NEEDED IN FILES I DO NOT OWN
1. src/lib/auth/api-keys.ts: actorFromApiKey(request, scope) requires one scope, but MCP needs "any valid key" followed by a check per tool. My workaround looks up the key's scopes by hash first, then passes a scope the key holds. Suggestion: accept scope null to mean "any".
2. There is no shared library search in the data layers. REST (src/lib/api/library.ts) and MCP (src/lib/mcp/library.ts) now each have their own. A single function in src/lib/corpus would keep their filters identical.
3. docs/INTERFACES.md §3: fix or remove the reference to the missing notes file.
4. src/lib/xai/fake.ts: the demo provider names topics and creators after the question's words, so any test whose question is not unique leaves shared rows behind. Either add a run-specific token to those names or document the behaviour in common.md.
