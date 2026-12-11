YOUR TASK: build the public REST API /api/v1 exactly as docs/INTERFACES.md §2 specifies, with its OpenAPI 3.1 document generated from the same zod schemas.

READ: docs/build/phase4/pages-common.md (binding where relevant), docs/INTERFACES.md IN FULL, docs/ARCHITECTURE.md §6 (API keys, actors, abuse controls), docs/notes/NEXT_CONVENTIONS.md (route handlers), and the source of src/lib/auth/api-keys.ts (actorFromApiKey, apiRateLimit), src/lib/auth/errors.ts (ApiError), src/lib/limits, and every data layer the endpoints call (research sessions/followup/content, feed listing/topics, corpus reads, creators, saved).

YOUR FILES
- src/lib/api/** (http.ts: key authentication with scopes, JSON parsing with zod, snake_case mapping, errors in the documented shape and status codes, cursor pagination, rate-limit headers; openapi.ts: the OpenAPI 3.1 document built from the zod schemas; one module per resource as needed)
- src/app/api/v1/** (every endpoint in the table, plus /api/v1/openapi.json public)
- tests/unit/api-*.test.ts, tests/integration/api.test.ts

RULES
- Every endpoint authenticates with an API key (Authorization: Bearer) except openapi.json; the key's scope must cover the endpoint (read, write, research); errors never reveal whether another account's resource exists (404 for both); allowance and rate-limit responses use 429 with the documented codes and a Retry-After header.
- Long work returns 202 with ids to poll. Unknown numbers are null. Timestamps ISO 8601 UTC. Lists return { data, next_cursor }.
- Integration tests cover: every endpoint's happy path with the demo provider, scope refusal, missing/invalid/revoked key, cross-account isolation (account B cannot read A's sessions, saved items, drafts, reports), validation errors, pagination.
