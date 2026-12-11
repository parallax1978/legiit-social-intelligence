# xAI (Grok) API notes: Responses API + native X Search (`x_search`)

Researched 2026-12-11 for a server-side TypeScript app that uses Grok's X Search as its only source of X data.

**How to read this file**

- No live API call was made: there was no API key in the research environment. Nothing below was observed against the live API. API facts are *stated by an xAI primary source* fetched on 2026-12-11; the exceptions are labelled where they occur: `UNVERIFIED` items, local checks (`[M]`, zod), recommendations (7.3, 8), derived estimates and one recollection (4.3).
- Source tags: `[D]` docs.grok.com page, `[O]` OpenAPI spec (`https://docs.grok.com/openapi.json`, OpenAPI 3.1.0), `[S]` official TypeScript SDK source (`@grok/sdk` 0.2.14, npm tarball), `[C]` xAI cookbook (docs.grok.com/cookbook pages and `xai-org/xai-cookbook` sources), `[P]` official Python SDK source (`xai-sdk` 1.21.0 wheel from PyPI; it speaks gRPC, not REST), `[M]` local mock test written for these notes.
- `UNVERIFIED` means no primary source states it, or sources conflict. Section 10 lists every such item with a smoke test to run once a key exists.
- Naming: the docs now say "SpaceXSI" and "Grok API" and live at `docs.grok.com`. The API host is still `api.x.ai`.

## 0. Facts that shape the design

1. **`x_search` is an LLM tool, not a data API.** Raw tool output (the posts) is never returned on the Responses API `[D tools/streaming-and-sync]`. A response contains: the model's text or JSON, `custom_tool_call` items (function name + JSON arguments, no output), `url_citation` annotations (URLs of posts and users), and usage counts. Every post field except the ID inside a cited URL is transcribed by the model. The only documented way to receive raw X Search output is xAI's gRPC API through the Python SDK (`include=["x_search_call_output"]`, section 6.3); no REST or TypeScript equivalent is documented.
2. **No pagination, no cursor, no completeness guarantee.** The model writes its own queries and results vary between runs `[D tools/x-search]`. One search returns at most 10 posts `[C x-sentiment-tracker]`. Treat the output as a sample; exact mention counts or volumes cannot be measured.
3. **Billing is per item fetched**: $5 per 1k posts and $10 per 1k user profiles, plus tokens. Counts include parent and quoted posts and every post of a fetched thread, and are not de-duplicated `[D pricing, tools/x-search]`.
4. **Cost is known only when the request ends** (`usage.cost_in_usd_ticks`). A running request cannot be stopped at a budget; bound it with `max_turns` and check the budget before each request `[C topics-to-morning-briefing]`.
5. **There is no cheap "fast" model any more.** The cheapest text model is $1.25 in / $2.50 out per 1M tokens (`grok-4.3`, `grok-4.20-*`). The old `grok-4-fast*`, `grok-4-1-fast*`, `grok-3` and `grok-4-0709` slugs were retired on 2026-05-15 and now run as `grok-4.3` at `grok-4.3` prices `[D migration/may-15-retirement]`.
6. **Grok does not know today's date** without search tools; put the date in the prompt `[D models, C]`.
7. **No rule about storing, displaying or attributing X content exists in the API docs.** See section 7.
8. **Engagement metrics are not evidenced.** No xAI page or cookbook returns likes, reposts, replies, views, bookmarks or follower counts as data. The only post fields xAI's own examples extract are `post_id`, `username`, `text`, `created_at`. `min_faves:` works as a query filter `[C]`; that does not show the model is given the counts. Any metric in the output is a model transcription that citations cannot verify. Run S6 before building on metrics.
9. **Reading one known post is a thread fetch.** Grok reads a post by URL with `x_thread_fetch` `[C x-post-fact-check]`, which returns the post with its parent posts and replies, and every post of the thread is billed `[D tools/x-search]`. No documented way exists to fetch a single post alone, or to cap the replies returned.

### Credential

| Item | Value |
|---|---|
| Env var | `XAI_API_KEY`. Server-side only; never expose it to the browser. The official SDK also reads `GROK_API_KEY` when `XAI_API_KEY` is unset or empty `[S]`. |
| Header | `Authorization: Bearer $XAI_API_KEY` |
| Where to get it | Grok Console, API Keys page: `https://console.x.ai/team/default/api-keys`. A key belongs to a team. The team needs prepaid credits (`https://console.x.ai/team/default/billing`) `[D quickstart, console/billing]`. |
| Format | Starts with `xai-` (docs show `xai-...b14o`) |
| Free validity check | `GET https://api.x.ai/v1/api-key` returns `{redacted_api_key, user_id, name, create_time, modify_time, modified_by, team_id, acls:["api-key:model:*","api-key:endpoint:*"], api_key_id, team_blocked, api_key_blocked, api_key_disabled}` `[D rest-api-reference]` |
| Leaks | xAI is a GitHub secret-scanning partner: a leaked key is disabled and the owner emailed `[D faq/security]` |
| Not needed | The management key (`https://management-api.x.ai`) is separate and only for team and billing automation |

## 1. Request: `POST https://api.x.ai/v1/responses`

### 1.1 Endpoints and headers

| Item | Value |
|---|---|
| Base URL | `https://api.x.ai/v1` (global; processing region not guaranteed) |
| US endpoint | `https://us.api.x.ai/v1`: only `grok-4.7` and `grok-4.6`, token price x1.1, and server-side tools including X Search are outside the US guarantee `[D regions]`. No benefit for this app. |
| Request headers | `Authorization: Bearer <key>`, `Content-Type: application/json`. When streaming also `Accept: text/event-stream`. Optional `x-client-request-id: <your uuid>` `[S]` and `x-grok-conv-id` (same effect as `prompt_cache_key`; the body field wins). |
| Response headers | `x-request-id` (quote it to support), `x-zero-data-retention: "true"\|"false"`. The official SDK honours `Retry-After` when present `[S]`; the docs do not say when the API sends it. |
| Related endpoints | `GET /v1/responses/{id}`, `DELETE /v1/responses/{id}`, `GET /v1/models`, `GET /v1/models/{model_id}`, `POST /v1/tokenize-text`, `GET /v1/api-key` |
| Status page | `https://status.x.ai` (RSS: `https://status.x.ai/feed.xml`) |
| Removed | Live Search (`search_parameters`, `live_search` tool): requests fail with `410 Gone` on Responses `[S changelog]`. Use the `x_search` tool. |

### 1.2 Models (text) as of 2026-12-11

Prices are USD per 1M tokens: input / cached input / output `[D pricing, models, model pages, rate-limits]`.

| Model id (main aliases; full list on each model page) | Context | Prompt < 200k | Prompt >= 200k | `reasoning.effort` | Tier 0 RPS / TPM |
|---|---|---|---|---|---|
| `grok-4.7` (`grok-4.7-latest`) | 500k | 2.00 / 0.50 / 6.00 | 4.00 / 1.00 / 12.00 | `low`, `medium`, `high` (default), `xhigh`. Cannot be turned off. | 150 / 50M |
| `grok-4.6` (`grok-4.6-latest`) | 500k | 2.00 / 0.50 / 6.00 | 4.00 / 1.00 / 12.00 | same as 4.7 | 150 / 50M |
| `grok-4.5` (`grok-4.5-latest`, `grok-build-latest`) | 500k | 2.00 / 0.30 / 6.00 | 4.00 / 0.60 / 12.00 | `low`, `medium`, `high` (default); `xhigh` is treated as `high` | 150 / 50M |
| `grok-4.3` (`grok-4.3-latest`) | 1M | 1.25 / 0.20 / 2.50 | 2.50 / 0.40 / 5.00 | `none`, `low` (default), `medium`; `high`/`xhigh` conflict between pages (section 9) | 37 / 10M |
| `grok-4.20-0309-reasoning` (`grok-4.20`, `grok-4.20-reasoning`) | 1M | 1.25 / 0.20 / 2.50 | 2.50 / 0.40 / 5.00 | reasoning model | 37 / 10M |
| `grok-4.20-0309-non-reasoning` (`grok-4.20-non-reasoning`) | 1M | 1.25 / 0.20 / 2.50 | 2.50 / 0.40 / 5.00 | no reasoning | 37 / 10M |
| `grok-4.20-multi-agent-0309` (`grok-4.20-multi-agent`), beta | 1M | 1.25 / 0.20 / 2.50 | 2.50 / 0.40 / 5.00 | sets agent count: `low`/`medium` = 4, `high`/`xhigh` = 16 | 9 / 2.5M |

- A request whose prompt reaches 200k tokens is billed at the higher rate for **all** its tokens.
- `reasoning.effort: "none"` on any model other than `grok-4.3` returns 400 `[D reasoning]`.
- `grok-4.7`: text and image in, text out; knowledge cutoff May 2026; function calling and structured outputs supported.
- `GET /v1/models/{model_id}` returns `context_length`, `aliases`, `capabilities.reasoning_effort` (accepted values), `capabilities.default_reasoning_effort`, `long_context_threshold` and prices as integers in USD cents per 100M tokens (divide by 10,000 for USD per 1M). Use it at startup to validate configured model ids `[D rest-api-reference/models]`.
- "For everything else, including code, use Grok 4.7" `[D models]`. All xAI cookbook X-search examples use `grok-4.7` with `effort: "low"`.

### 1.3 Full request body: agentic X search with structured output

```jsonc
// POST https://api.x.ai/v1/responses
{
  "model": "grok-4.7",
  "input": [
    { "role": "system", "content": "You search X and return posts as JSON. Return posts exactly as they appear in the search results. Never invent or paraphrase a post." },
    { "role": "user", "content": "Today is 2026-12-11 (UTC). Search X for: (acme OR \"acme.com\") min_faves:5 -is:retweet\nReturn up to 10 posts." }
  ],
  "tools": [
    {
      "type": "x_search",
      "from_date": "2026-12-10",          // YYYY-MM-DD only, from 00:00 UTC
      "to_date": "2026-12-11",            // exclusive; single day = next day
      "allowed_x_handles": ["SpaceX"],    // optional, max 20, no "@"; cannot be combined with excluded_x_handles
      "enable_image_understanding": false, // default false; billed as image tokens when used
      "enable_video_understanding": false  // default false
    }
  ],
  "tool_choice": "auto",                  // "auto" | "required" | "none" | {"type":"function","name":"..."}
  "max_turns": 2,                         // assistant/tool turns, not tool calls
  "parallel_tool_calls": true,            // default true
  "reasoning": { "effort": "low" },
  "text": {
    "format": {
      "type": "json_schema",
      "name": "posts",                    // "name", "strict", "description" are accepted for compatibility only
      "schema": {
        "type": "object",
        "properties": {
          "posts": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "post_id": { "type": "string", "description": "The numeric ID of the post, from its URL" },
                "username": { "type": "string", "description": "The author's X handle, without the @" },
                "text": { "type": "string", "description": "The full text of the post" },
                "created_at": { "type": "string", "description": "When the post was published, in ISO 8601 format" }
              },
              "required": ["post_id", "username", "text", "created_at"],
              "additionalProperties": false
            }
          }
        },
        "required": ["posts"],
        "additionalProperties": false
      }
    }
  },
  "store": false,                         // wire default is true (kept 30 days)
  "temperature": 0.7,                     // docs: send 0.7 / 0.95 explicitly and do not stray
  "top_p": 0.95,
  "max_output_tokens": 16000,             // visible output only; default 128000
  "prompt_cache_key": "find-posts:v1",
  "safety_identifier": "<hash of your end-user id>",
  "stream": true
}
```

The `x_search` tool object, system prompt wording and post schema above are the ones used by xAI's own cookbook `[C x-sentiment-tracker]`. Only `input` is required by the schema `[O]`.

### 1.4 Parameter reference

| Field | Values (default) | Notes |
|---|---|---|
| `input` | string, or array of `{role, content}` and returned output items | Roles `system`, `developer`, `user`, `assistant`, in any order `[D models]` |
| `instructions` | string | Alternate system prompt. Cannot be used with `previous_response_id`. |
| `tools` | array, max 1000 | Over the limit returns 400. Server-side types: `x_search`, `web_search`, `code_interpreter`, `file_search`, `image_generation`, `mcp`. Client-side: `function`. |
| `tools[].type = "x_search"` | `allowed_x_handles`, `excluded_x_handles` (each max 20, mutually exclusive), `from_date`, `to_date`, `enable_image_understanding`, `enable_video_understanding` | Dates not in `YYYY-MM-DD` "aren't applied" (silently). Handle and date filters apply to every keyword and semantic search; thread fetches ignore them. Without dates the model picks the range `[D tools/x-search]`. |
| `tool_choice` | `"auto"` (default), `"required"`, `"none"`, `{"type":"function","name":"..."}` | `"required"` = "Model must call at least one tool" `[D tools/function-calling]`; "forces model to pick a tool to call" `[O]`. The object form only names a **function**: there is no way to name `x_search`. Behaviour of `"required"` with only server-side tools is UNVERIFIED (S1). |
| `max_turns` | int (server global cap; value not documented) | Limits assistant/tool turns, not tool calls; one turn may run several tools in parallel. Ignored for non-agentic requests. At the limit the agent stops calling tools and answers. Guidance: 1-2 quick lookups, 3-5 balanced, 10+ deep `[D tools/tool-usage-details]`. Not strict in practice (section 9). |
| `parallel_tool_calls` | bool (`true`) | Whether it constrains server-side tools is UNVERIFIED (S9) |
| `text.format` | `{type:"text"}` (default), `{type:"json_object"}`, `{type:"json_schema", schema, name?, strict?, description?}` | See 1.5 |
| `reasoning` | `{effort}` | Per-model values in 1.2. `summary` is always `detailed`. Top-level `reasoning_effort` is read only when `reasoning` is unset. Set effort explicitly on every request `[D best-practices]`. |
| `include` | `"reasoning.encrypted_content"`, `"no_inline_citations"`, `"web_search_call.action.sources"`, `"code_interpreter_call.outputs"`, `"file_search_call.results"` | There is **no** include value for X Search output on the Responses API. Reasoning models return encrypted reasoning even when not listed. |
| `store` | bool (`true`) | Stored 30 days, retrievable by id. `@grok/sdk` sends `false` by default `[S]`. |
| `previous_response_id` | string | Continues a stored response. Needs `store: true` on the earlier request. Not available under ZDR. |
| `max_output_tokens` | int (128000) | Visible output only; reasoning and tool-call tokens do not count. `max_tokens` is rejected with 400 on `/v1/responses`. |
| `temperature` | 0-2 (docs example echoes 0.7 when unset) | Sampled at most at 1 |
| `top_p` | up to 1 (0.95) | Sampled at most at 0.95 |
| `top_k`, `min_p` | off | |
| `prompt_cache_key` | string | Routes requests with the same key to the same server (cache is per server) |
| `service_tier` | `"default"`, `"priority"`, `"fast"` | Priority costs 2x on all token types. `"fast"` is in the REST enum but not explained anywhere; "Grok 4.7 Fast" is Grok Build only `[D pricing]`. Omit the field. |
| `safety_identifier` | string | Hash of your end-user id; `user` is the legacy name |
| `stream` | bool (`false`) | See 1.6 |
| `guidelines` | array | Custom moderation instructions; 400 on multi-agent models |
| Accepted but ignored or unsupported | `background`, `metadata`, `truncation`, `context_management`, `logprobs`, `top_logprobs`, `presence_penalty`, `frequency_penalty`, `stop` | `[D rest-api-reference/responses, reasoning]` |

### 1.5 Structured outputs (`text.format`)

- "When using supported schema features, the response is guaranteed to match your schema." Works together with server-side tools: the docs show `web_search` + `json_schema`, and the cookbook uses `x_search` + `json_schema` in every example `[D structured-outputs, C]`.
- The JSON arrives as the `text` of the `output_text` part of the `message` item. Parse it only when `status === "completed"`.
- Draft 2020-12 "works best"; Draft-07 is accepted. `additionalProperties` defaults to `false` for objects that declare `properties`.

| | Enforced | Accepted but NOT enforced |
|---|---|---|
| Any value | `type`, `enum`, `const` | |
| Combining | `anyOf`, `oneOf`, `allOf` | `not`, `if`/`then`/`else` |
| References | `$ref`/`$defs`, including recursive | `$ref` to an external URL |
| Strings | `minLength`, `maxLength`, `pattern`, `format` (`date`, `time`, `date-time`, `duration`, `email`, `hostname`, `ipv4`, `ipv6`, `uuid`, `uri`, `uri-reference`, `uri-template`, `json-pointer`, `relative-json-pointer`; syntax only) | other `format` values |
| Numbers | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` | `multipleOf` |
| Objects | `properties`, `required`, `additionalProperties`, `patternProperties`, `propertyNames`, `unevaluatedProperties`, `minProperties`, `maxProperties` | `dependentRequired`, `dependentSchemas` |
| Arrays | `items`, `prefixItems`, `unevaluatedItems`, `minItems`, `maxItems` | `uniqueItems`, `contains`, `minContains`, `maxContains` |

- **400 on:** empty `enum`/`anyOf`/`oneOf`/`allOf`; a property schema of `false`; `items` as an array (use `prefixItems`); a recursive `$ref` through `definitions` (use `$defs`); a `pattern` that is invalid or uses backreferences, Unicode property escapes (`\p{L}`) or word boundaries (`\b`, `\B`); tool `parameters` whose root is nullable or not an object.
- **`pattern`:** must match the whole string (`^...$`). Lookbehind, inline modifiers other than `i`, Python-style named groups and "some complex patterns" are accepted but the pattern is then not enforced.
- **Limits:** no limit on schema size, nesting depth or property count is documented. The schema counts as input tokens on every request; sharing definitions through `$defs`/`$ref` cut one cookbook request from about 3,900 to 1,600 input tokens `[C reviews-to-themes]`.
- **Nullable syntax: UNVERIFIED.** No doc page shows a nullable field. `{"anyOf":[{"type":"string"},{"type":"null"}]}` uses only keywords listed as enforced. `{"type":["string","null"]}` is not mentioned. Run S2 before relying on either. Alternatives with no nullables: leave the property out of `required` (xAI does not demand that every property is required, unlike OpenAI strict mode; no xAI example shows an optional property, so include it in S2), or use a sentinel value such as `-1` or `""`.
- **Zod in this repo** (zod 4.6.7, checked locally): `z.toJSONSchema(schema)` emits Draft 2020-12 with `additionalProperties: false`, a top-level `"$schema"` key, optional fields left out of `required`, `.nullable()` as `{"type":["string","null"]}` for plain types and as `anyOf` for constrained ones, `z.int()` as `integer` with `minimum`/`maximum` safe-integer bounds, and `z.iso.datetime()` as `format: "date-time"` plus a long `pattern`. Whether xAI accepts the `$schema` key and the array `type` form is UNVERIFIED (S2).
- **Known leaks and gaps** `[C]`:
  - Grok sometimes writes citation markup inside JSON strings: `<citation id="web:3"/>` or `[[3]](url)`. Strip it (regex in section 6).
  - Cookbook code states that `minimum`/`maximum` "aren't enforced" and clamps scores, although the docs list them as enforced. Clamp numbers in code.
  - Order matters: put per-item fields before overall verdicts so the model judges items first. Use `enum` of allowed IDs plus `minItems: 1` to force references to known items.

### 1.6 Streaming (SSE)

Streaming is "strongly recommended" for agentic requests `[D tools/streaming-and-sync]`. Each frame is `event: <type>` + `data: <json>`; the JSON repeats `type` and has `sequence_number`.

```text
event: response.created
data: {"sequence_number":0,"type":"response.created","response":{"id":"<response_id>","model":"grok-4.7","object":"response","status":"in_progress","output":[],"temperature":0.7,"top_p":0.95,"store":true,"usage":null}}

event: response.reasoning_summary_text.delta
data: {"sequence_number":4,"type":"response.reasoning_summary_text.delta","delta":"The user asked for a","item_id":"rs_<response_id>","output_index":0,"summary_index":0}

event: response.output_text.delta
data: {"sequence_number":21,"type":"response.output_text.delta","delta":"Neural","item_id":"msg_<response_id>","output_index":1,"content_index":0,"logprobs":[]}

event: response.completed
data: {"sequence_number":66,"type":"response.completed","response":{"id":"<response_id>","status":"completed","usage":{"input_tokens":1270,"input_tokens_details":{"cached_tokens":1152},"output_tokens":294,"output_tokens_details":{"reasoning_tokens":252},"total_tokens":1564,"cost_in_usd_ticks":25760000}}}
```

| Event type | Meaning |
|---|---|
| `response.created`, `response.in_progress` | Response object before any output |
| `response.output_item.added` / `.done` | One output item starts / finishes. A finished **tool call** is an `output_item.done` whose `item.type` is `custom_tool_call` (X search), `web_search_call`, etc. A finished `message` item carries its `content[].annotations[]` `[S stream.js]`. |
| `response.reasoning_summary_part.added` / `.done`, `response.reasoning_summary_text.delta` / `.done`, `response.reasoning_text.delta` / `.done` | Reasoning summary |
| `response.content_part.added` / `.done` | Message content part |
| `response.output_text.delta` / `.done` | Answer text (the JSON document when `text.format` is `json_schema`) |
| `response.function_call_arguments.delta` / `.done` | Client-side function calls only |
| `ping` | Keep-alive; may have no `data:` line `[S]` |
| `error` | `{type:"error", ...}` with `code`, `status`, `message`, `param`, `type` either flat or under `error` `[S]`. Example: a 503 "Service temporarily unavailable" right after `response.created`. |
| **Terminal:** `response.completed`, `response.incomplete`, `response.failed` | `response` holds the complete response (`id`, `status`, `output[]`, `usage`). Deltas never need reassembling. |

- `[DONE]`: the streaming guide says the Responses API sends no `[DONE]` sentinel; the REST reference text for `stream` still mentions `data: [DONE]`. Treat a terminal event as the end and tolerate `[DONE]`.
- There is no separate citation event on the wire. Citations are the annotations of the finished `message` item `[S]`.
- With `store: false` on the multi-agent model one event can exceed 1 MiB `[C x-post-fact-check]`.

### 1.7 Timeouts

- Docs: prefer streaming; set the client timeout to **at least 900 s**; long evals can take 1,800 s or more. The docs' curl examples use `-m 3600` `[D best-practices, streaming]`.
- Node's built-in `fetch` waits at most 5 minutes for response headers whatever timeout you set, so a non-streamed long request can fail. Streaming sends headers at once `[S README]`.
- Official SDK defaults: 1 h per attempt, 60 s idle timeout (the idle timeout is applied to `responses.create` only when passed on the request). The cookbook uses `idleTimeout: 120_000` for scheduled jobs: "The searches send events as they run, so two quiet minutes means it's stuck" `[S, C]`.
- Maximum server-side request duration: not documented. The only hint is the `max_time_limit` value of `incomplete_details.reason`. UNVERIFIED.
- Observed durations `[C]`: one low-effort search request takes seconds to tens of seconds; 10 parallel day-searches plus filtering and scoring took about 90 s; a tool-using brief took 30-120 s. Default effort made Grok run a second round of searches (about 70 s instead of 40 s).

## 2. Response

### 2.1 Body

Composite assembled from documented fragments (message and annotation shape `[D tools/citations]`, `custom_tool_call` fields `[O, D tool-usage-details, S]`, usage `[D tools/x-search, streaming]`). Values are illustrative; this was not captured from a live call.

```jsonc
{
  "id": "5808284d-ae14-9981-9289-73515f67ebda",
  "object": "response",
  "created_at": 1781829888,
  "completed_at": 1781829890,
  "model": "grok-4.7",
  "status": "completed",                  // "completed" | "in_progress" | "incomplete"
  "incomplete_details": null,             // {"reason": "max_output_tokens" | "max_prompt_tokens" | "max_time_limit" | "content_filter"}
  "error": null,
  "output": [
    { "type": "reasoning", "id": "rs_...", "status": "completed", "summary": [], "encrypted_content": "..." },
    {
      "type": "custom_tool_call",
      "id": "<item id>",
      "call_id": "xs_...",                // "xs_" = X search, "as_" = attachment search
      "name": "x_keyword_search",         // x_keyword_search | x_semantic_search | x_user_search | x_thread_fetch (and view_x_video, image views)
      "input": "{\"query\":\"(acme) min_faves:5 -is:retweet\"}", // JSON string of the arguments; main argument first
      "status": "completed"
      // no "output": X Search results are never returned
    },
    {
      "type": "message",
      "id": "msg_5808284d-ae14-9981-9289-73515f67ebda",
      "role": "assistant",
      "status": "completed",
      "content": [
        {
          "type": "output_text",
          "text": "{\"posts\":[{\"post_id\":\"1975607901571199086\",\"username\":\"...\",\"text\":\"...\",\"created_at\":\"...\"}]}",
          "logprobs": [],
          "annotations": [
            { "type": "url_citation", "url": "https://x.com/i/status/1975607901571199086", "start_index": 208, "end_index": 235, "title": "1" }
          ]
        }
      ]
    }
  ],
  "usage": {
    "input_tokens": 1270,
    "input_tokens_details": { "cached_tokens": 1152 },
    "output_tokens": 294,
    "output_tokens_details": { "reasoning_tokens": 252 },
    "total_tokens": 1564,
    "num_sources_used": 0,
    "num_server_side_tools_used": 2,
    "cost_in_usd_ticks": 25760000,
    "server_side_tool_usage_details": {
      "web_search_calls": 0, "x_search_calls": 2, "x_posts_fetched": 44, "x_users_fetched": 3,
      "code_interpreter_calls": 0, "file_search_calls": 0, "mcp_calls": 0, "document_search_calls": 0, "image_generation_calls": 0
    }
  },
  "text": { "format": { "type": "json_schema", "name": "posts", "schema": { } } },
  "tool_choice": "auto", "tools": [ ], "parallel_tool_calls": true, "reasoning": { "effort": "low", "summary": "detailed" },
  "store": false, "temperature": 0.7, "top_p": 0.95, "max_output_tokens": null, "previous_response_id": null,
  "prompt_cache_key": null, "service_tier": "default", "safety_identifier": null, "user": null
}
```

### 2.2 `output[]` items

- Item types in the spec `[O]`: `message`, `reasoning`, `function_call`, `custom_tool_call`, `web_search_call`, `file_search_call`, `code_interpreter_call`, `mcp_call`, `image_generation_call`, `shell_call`, `tool_search_call`, `tool_search_output`. Filter by `type`; do not rely on order.
- **`message`**: `{type, id:"msg_<uuid>", role:"assistant", status, content:[...]}`. Content parts: `{type:"output_text", text, logprobs, annotations}` or `{type:"refusal", refusal}`.
- **`custom_tool_call`** (X search): required fields `call_id`, `name`, `type`, `id`; optional `input` (string) and `status` `[O]`.
  - Identify X search by `call_id` starting with `xs_` `[D tool-usage-details]`.
  - `name` is the function that ran; `input` is "a JSON string of search arguments" `[D sdk/typescript/tools]`.
  - "X Search's tools, like x_keyword_search and view_x_video, arrive as custom tool calls with their arguments as JSON, and the main argument comes first: the query, the post's ID, or the video's URL" `[C x-post-fact-check]`. The cookbook reads `JSON.parse(call.input).query`.
  - Argument keys other than `query` are UNVERIFIED (S5). Read the first string value, as the cookbook does.
  - There is no `output`. Only successful executions are billed. The gRPC SDK's `tool_calls` list includes failed attempts; assume the same for these items (not stated for REST).
  - The field descriptions of `CustomToolCall` in the OpenAPI spec are shifted by one field (a spec bug); ignore them.
- **`reasoning`**: `{type, id:"rs_...", status, summary:[...], encrypted_content}`. Only needed if the conversation continues with `store: false`; pass it back unchanged.

### 2.3 Citations

- **Annotations** `[D tools/citations]`: `{type:"url_citation", url, start_index, end_index, title}`. `title` is the citation number as a string (`"1"`). `start_index` is the first `[`, `end_index` is exclusive, after `)`. Numbers start at 1 and repeat for a repeated source. `start_index`, `end_index` and `title` are nullable in the spec `[O]`.
- **Inline citations** are on by default on the Responses API: the text may contain `[[N]](url)` markdown links. `include: ["no_inline_citations"]` removes the links; annotations "may still be present" as a list of sources encountered, without positions.
- **X URL forms**: `https://x.com/i/status/<post_id>`, `https://x.com/<handle>/status/<post_id>`, and for users `https://x.com/i/user/<user_id>` `[D, C]`.
- **Top-level `citations`**: NOT part of the REST Responses schema `[O]`. The "All citations" section of the citations page describes `response.citations` of the gRPC Python SDK. A `citations: string[]` field exists on **Chat Completions** responses and therefore on Batch results (section 5). Whether `/v1/responses` also returns an undocumented top-level `citations` is UNVERIFIED (S3). Use annotations.
- **With `json_schema` output**, xAI's cookbook relies on annotations listing every post the searches returned: "Grok cites every post it got from X Search, so keeping only cited posts rules out made-up ones" `[C]`. No reference page states this as a guarantee, and the citations page says "Enabling inline citations does not guarantee that the model will cite sources on every answer". Consequence: dropping uncited posts is safe (it can only drop), but it may drop real posts. Track the drop rate (S4).
- **Citations only cover their own request.** A later request in a chain does not cite sources found by an earlier one `[C company-to-call-brief]`.

### 2.4 `usage` and cost

| Field | Meaning |
|---|---|
| `input_tokens` | Cumulative over every internal inference step of the agentic loop (the history is re-read each step, mostly from cache) `[D tool-usage-details]` |
| `input_tokens_details.cached_tokens` | Input tokens billed at the cached rate |
| `output_tokens` | Includes reasoning tokens in current responses (1270 + 294 = 1564 with 252 reasoning in the docs' streaming example). The OpenAPI example disagrees (section 9). |
| `output_tokens_details.reasoning_tokens` | Reasoning tokens |
| `num_server_side_tools_used` | Count of server-side tool invocations |
| `server_side_tool_usage_details.x_search_calls` | Successful X search calls |
| `server_side_tool_usage_details.x_posts_fetched` | Billing unit. Posts returned by keyword search, semantic search and thread fetch, including parent and quoted posts and every post of a thread. Summed over all calls, not de-duplicated. |
| `server_side_tool_usage_details.x_users_fetched` | Billing unit. Profiles returned by user search. |
| `cost_in_usd_ticks` | Exact amount billed for this request, after caching discounts, including tokens and tool fees. `usd = ticks / 10_000_000_000`. Example: 37756000 ticks = $0.0038. Per request, never cumulative across a conversation. |
| `cost_in_nano_usd`, `context_details` | Also in the spec; not needed |

Store `cost_in_usd_ticks`, `x_posts_fetched`, `x_users_fetched`, `x_search_calls`, token counts and `x-request-id` with every run. When streaming, read `usage` from the terminal event (`response.completed` or `response.incomplete`).

### 2.5 Status

- `status`: `completed`, `in_progress`, `incomplete`. "Treat responses with `status: "incomplete"` as truncated" `[D best-practices]`.
- `incomplete_details.reason`: `max_output_tokens`, `max_prompt_tokens`, `max_time_limit`, `content_filter` `[O]`.
- Usage-guideline violations: generation is still charged, and a violation caught before generation on the Responses API costs a $0.05 fee per request `[D pricing]`.

### 2.6 Error body

Two shapes exist; a client must accept both, plus plain text.

```json
{"code":"not-found","error":"The model grok-4-1-fast-reasoning does not exist or your team <team_id> does not have access to it. If you believe this is a mistake, please contact support and quote your team ID and the model name."}
```

```json
{"type":"error","status":400,"error":{"type":"invalid_request_error","code":"previous_response_not_found","message":"...","param":"previous_response_id"}}
```

- The flat `{code, error}` form is the one documented for the inference API (404 example) `[D]`. The nested form is documented for WebSocket-mode error events. The official SDK parses a nested `error` object (`message`, `code`, `param`, `type`), the flat form, and a plain string body `[S errors.js]`.
- The OpenAPI spec defines no error schema and lists only 200, 400 and 422 for `POST /v1/responses` `[O]`.

## 3. What X Search does

### 3.1 Functions

| Function (`custom_tool_call.name`) | Use | Billed as |
|---|---|---|
| `x_keyword_search` | Keyword search with X's advanced search operators, sorted by `Top` or `Latest` | Posts fetched |
| `x_semantic_search` | Search by meaning rather than exact words | Posts fetched |
| `x_user_search` | Find users by name or description | Profiles fetched |
| `x_thread_fetch` | Fetch one post with its parent posts and replies | Posts fetched |
| `view_image`, `view_x_video` | Only with `enable_image_understanding` / `enable_video_understanding` | Image tokens, no tool fee |

The model decides which functions to call and how often `[D tools/x-search]`. To steer it, name the function's job in the prompt ("search for the most popular posts matching this query", "find this post and read it: <url>").

### 3.2 Search operators

- Shown in xAI material: `(topic) min_faves:20 -is:retweet -is:reply`, `Starship OR Starlink`, and `since:` (Grok "often narrows its own queries with X's `since:` operator down to the minute") `[C]`.
- "The topic goes into the search query as is, so you can use X's search operators in it." "Without a like threshold, the latest posts on most topics are mostly spam." `[C x-sentiment-tracker]`
- No xAI page lists the operators. The usual X advanced-search set (`from:`, `to:`, `@handle`, `"exact phrase"`, `-word`, `#tag`, `lang:`, `filter:media`, `filter:links`, `-filter:replies`, `min_retweets:`, `min_replies:`, `since:`/`until:` dates, `url:`, `conversation_id:`) is general knowledge of X search, UNVERIFIED for this tool (S5).
- Prefer the tool parameters over operators for dates and handles: they are applied to every keyword and semantic search regardless of the query the model writes.

### 3.3 Billing

- $5 per 1k posts fetched, $10 per 1k profiles fetched, on top of tokens. In effect since 2026-09-21; before that X Search was billed per call `[D pricing, tool-usage-details]`.
- Counted: every post returned by a search or thread fetch, including parent and quoted posts and every post of a fetched thread. "A post returned by two searches counts twice."
- Only successful tool executions are billed; a failed call (for example a deleted post) is free.
- Re-reading known posts (for example to refresh metrics) costs one thread fetch per post, billed for the whole thread. The number of replies a thread fetch returns is not documented: measure `x_posts_fetched` per refreshed post before scheduling refreshes in bulk.
- Evidence of scale `[D]`: one request with `max_turns: 2` and one handle fetched 19 posts ($0.095 in fees); two searches fetched 44 posts and 3 profiles ($0.25).
- Cookbook run costs `[C]`:
  - Sentiment tracker (10 single-day searches, then filtering and scoring): about $0.80, "most of it for X Search", about 90 s.
  - Three-topic briefing (X + web search, `max_turns: 6`): about $0.45 = about $0.20 searches + about $0.20 tokens + $0.03 speech; 1-2 minutes, up to 5 when the API is busy.
  - Post fact-check: $0.15 to $0.30-0.40, "about a third of that is for searches".
  - Call brief: about $0.10 = $0.04-0.06 searches + about $0.05 tokens; 30 s to 2 minutes.
- Planning estimate derived from those numbers (not a documented figure): $0.05-0.11 of fees per search call, plus tokens that range from a few cents for a search-only request to as much as the fees for a request that also writes a report.

## 4. Errors and limits

### 4.1 HTTP status codes `[D debugging, S]`

| Status | Cause | Action |
|---|---|---|
| 400 | Invalid argument, rejected schema, unknown parameter such as `max_tokens`, or "an incorrect API key was supplied" | Fix the request; do not retry |
| 401 | Missing or invalid `Authorization` header | Fix the key |
| 403 | Key or team lacks permission, or is blocked | Do not retry |
| 404 | Unknown model, or wrong URL | Do not retry |
| 405 / 415 / 422 | Wrong method / empty body or missing `Content-Type` / invalid field format | Fix the request |
| 410 | Removed feature (Live Search) | Do not retry |
| 429 | Rate limit | Retry with backoff; honour `Retry-After` |
| 500, 502, 503, 504 | Server error | Retry only if no output has streamed |
| 529 | Overloaded (`OverloadedError` in the SDK) | Same as 5xx |

### 4.2 Rate limits `[D rate-limits]`

Per team, per model, on two dimensions. RPS = RPM / 48 (minimum 2). Exceeding either returns 429. Cached, reasoning and output tokens all count toward TPM.

| Model group | RPS T0 / T1 / T2 / T3 / T4 | TPM T0 / T1 / T2 / T3 / T4 |
|---|---|---|
| `grok-4.7`, `grok-4.6`, `grok-4.5` | 150 / 172 / 208 / 312 / 500 | 50M / 53M / 60M / 74M / 100M |
| `grok-4.3`, `grok-4.20-0309-*` | 37 / 50 / 75 / 125 / 208 | 10M / 15M / 25M / 45M / 85M |
| `grok-4.20-multi-agent-0309` | 9 / 12 / 18 / 31 / 56 | 2.5M / 3.7M / 6.2M / 11M / 21M |

Tiers by cumulative spend since 2026-01-01: T0 $0, T1 $50, T2 $250, T3 $1,000, T4 $5,000, Enterprise on request. Tiers never downgrade. Batch requests do not count toward rate limits. No separate rate limit for X Search calls is documented.

### 4.3 Credits

- Billing is prepaid by default; the invoiced billing limit defaults to $0. "Your API requests will be automatically rejected once your prepaid credits are depleted." `[D console/billing]`
- The status code and body of that rejection are **not documented**: UNVERIFIED. Treat any 4xx whose message mentions credits, billing or a spending limit as a fatal billing error and alert. (Recollection of 2025 behaviour, not a current source: 403 for a team without credits, 429 for exhausted credits or a reached spending limit.)
- Auto top-up exists (minimum $5, monthly cap). Prepaid credits are not refundable.

### 4.4 Retry policy (mirrors the official SDK) `[S constants.js, README]`

- Creates (`POST /v1/responses`): retry **429 only** by default.
- With `retryBeforeOutput` (cookbook jobs enable it): also 500, 502, 503, 504, 529, a dropped connection, or a stream `error` event, **only while no output has been produced**. The failed attempt's input tokens may still be billed.
- Never retry after output has started. Never retry a 5xx of a non-streamed create; it can arrive after the model finished.
- Delay: `Retry-After` (seconds or HTTP date, capped at 60 s); otherwise exponential with jitter x(0.5-1.0): 1 s doubling to 30 s for 429, 250 ms doubling to 8 s for the others.
- `maxRetries`: SDK default 2; cookbooks use 5 for parallel jobs.
- Docs best practice: "Retry `429` and `5xx` responses with exponential backoff" `[D best-practices]`.
- Run parallel searches with per-item failure isolation: "One failed search shouldn't sink the other nine" `[C]`.

## 5. Cost levers

| Lever | Facts |
|---|---|
| Fetch less | Narrow `allowed_x_handles` and dates, lower `max_turns`, ask for fewer posts, check `x_posts_fetched` `[D tools/x-search "Keep costs down"]`. Fees are most of the bill for search-only requests and a third to a half for requests that also write a report (3.3). |
| `reasoning.effort: "low"` | Cookbook default for every search request. Default (`high`) adds a second round of searches and minutes of thinking for little gain `[C]`. |
| Two-stage pipeline | Search with tools once; filter, classify and score the stored posts in separate requests **without tools** (no tool fee, cheaper model possible) `[C x-sentiment-tracker]` |
| Prompt caching | Automatic, exact-match prefix from the start of the input; cached input costs 25% of input on `grok-4.7` ($0.50 vs $2.00) and 16% on `grok-4.3`. Set `prompt_cache_key`; verify with `cached_tokens`. Keep static text (system prompt, schema) first and volatile text (date, topic) last: a timestamp at the top of the system prompt made a chat cost 2.2-2.9x. Cached counts come in blocks of 128 tokens. Parallel requests sharing a key and a system prompt reuse the prefix. Hits are not guaranteed `[D prompt-caching, C]`. |
| Batch API | 20% off all token types for all seven text models. No statement that tool fees are discounted (assume full price, UNVERIFIED). Details below. |
| Budget cap | Before each unit of work, start it only if `spent + cost of the priciest unit so far <= cap` `[C]` |
| Avoid | `service_tier: "priority"` (2x tokens), the US endpoint (1.1x), the multi-agent model (every agent's tokens and tool calls are billed), image and video understanding unless needed, default effort |

### 5.1 Batch API `[D batch-api, rest-api-reference/batches, sdk/typescript/files-and-batch]`

- "Both server-side tools and client-side function tools are supported in batch requests." The docs' batch examples use `grok-4.3` with `web_search` and `x_search`.
- Most batches finish within 24 hours (best effort). "Every batch we ran finished in 40 seconds or less" `[C reviews-to-themes]`.
- Not available under ZDR. Cannot be combined with priority processing.
- Endpoints:
  - `POST /v1/batches` body `{"name":"..."}` or `{"name":"...","input_file_id":"file-..."}` returns `{batch_id, name, create_time, expire_time, state:{num_requests, num_pending, num_success, num_error, num_cancelled}, ...}`
  - `POST /v1/batches/{batch_id}/requests` body `{"batch_requests":[{"batch_request_id":"<your id>","batch_request":{"responses":{ /* same body as POST /v1/responses */ }}}]}`
  - `GET /v1/batches/{batch_id}` (poll until `state.num_pending === 0`)
  - `GET /v1/batches/{batch_id}/results?limit=100&pagination_token=...` (limit max 1000)
  - `GET /v1/batches/{batch_id}/requests`, `GET /v1/batches`, `POST /v1/batches/{batch_id}:cancel`
- JSONL alternative: upload with `POST /v1/files`, one line per request: `{"custom_id":"search-1","method":"POST","url":"/v1/responses","body":{"model":"grok-4.3","tools":[{"type":"x_search"}],"input":[{"role":"user","content":"..."}]}}`. Limits: 200 MB, 50,000 requests, sealed after creation.
- Limits: 25 MB per request; 1000 add-requests calls per 30 s per team; 2 batch creations per second.
- **Results come back in Chat Completions format**, even for `responses` requests:

```jsonc
{
  "results": [
    {
      "batch_request_id": "<your id>",
      "batch_result": {
        "response": {                        // or: "error": "<message>" instead of "response"
          "chat_get_completion": {
            "id": "...", "object": "chat.completion", "model": "grok-4.3",
            "choices": [ { "index": 0, "message": { "role": "assistant", "content": "<text or JSON string>", "refusal": null }, "finish_reason": "stop" } ],
            "citations": ["https://x.com/i/status/..."],
            "usage": { "prompt_tokens": 706, "completion_tokens": 22, "total_tokens": 827,
                       "prompt_tokens_details": { "cached_tokens": 679 }, "completion_tokens_details": { "reasoning_tokens": 99 },
                       "cost_in_usd_ticks": 0, "server_side_tool_usage_details": { "x_search_calls": 0, "x_posts_fetched": 0, "x_users_fetched": 0 } }
          }
        }
      }
    }
  ],
  "pagination_token": null
}
```

- Consequences for batch X search: no `output[]`, no annotations, no `custom_tool_call` log. Ground with top-level `citations` ("all the external pages used by the model") and `usage.server_side_tool_usage_details`. That `text.format` works unchanged in a batch `responses` body is implied ("same body") but not shown: UNVERIFIED (S7).
- `grok-4.7` in Batch: sources conflict (section 9). Use `grok-4.3` or test first.

### 5.2 Not applicable

- **Deferred completions**: Chat Completions only. "The Responses API ignores `deferred: true`."
- **Priority processing**: `service_tier: "priority"`, 2x on every token type, billed only when the response echoes `"service_tier":"priority"`. Not supported in Batch. No use for background jobs.
- **Multi-agent** (`grok-4.20-multi-agent`, beta): supports `x_search`; no client-side function tools; only the leader's tool calls and final text are visible; all agents' tokens and tool calls are billed; not available on Chat Completions. Only worth it for an on-demand deep-research feature.

## 6. TypeScript integration

| Option | Package (version on 2026-12-11) | Notes |
|---|---|---|
| Official SDK | `@grok/sdk` 0.2.14 (mirror: `@xai-official/sdk`), repo `xai-org/xai-sdk-ts` | Zero dependencies, ESM-only, Node >= 22.13, Apache-2.0. "Experimental": pin an exact version. Blocks browser and Worker runtimes by default. `import { Grok } from "@grok/sdk"` (`SpaceXSI` and `SpaceXAI` are aliases); `import { xSearch } from "@grok/sdk/tools"`. Streams under the hood, sends `store:false`, retries 429. Helpers: `response.toText()`, `.toJson(zodSchema)`, `.usage.cost_usd`, `stream.on("server_tool_call" \| "citation" \| "text" \| "json" \| "reasoning", ...).done()`. Options `{signal, timeout, idleTimeout, maxRetries, retryBeforeOutput}`. |
| OpenAI SDK | `openai` 7.72.0 (Node >= 22) | `new OpenAI({ apiKey: process.env.XAI_API_KEY, baseURL: "https://api.x.ai/v1", timeout: 900000 })`, then `client.responses.create({...})`. xAI-only fields are not in its types: `max_turns` in the request (Python passes it through `extra_body`), `cost_in_usd_ticks` and `server_side_tool_usage_details` in `usage`. |
| Vercel AI SDK | `@ai-sdk/xai` 5.0.61 (Node >= 22; 4.0+ uses the Responses API; 5.0 removed `xai.chat()`) | `xai.tools.xSearch({allowedXHandles, excludedXHandles, fromDate, toDate, enableImageUnderstanding, enableVideoUnderstanding})`, `providerOptions: { xai: { maxTurns } }`. Does not surface `cost_in_usd_ticks`: pass `include: { responseBody: true }` and read `response.body.usage`. "Advanced tool usage patterns are not yet supported." |
| Raw `fetch` | none | Module below. Full control over the xAI-specific fields this app depends on. |

Repo facts: Node 22.23.5 locally, `@types/node` ^22, Next.js 16.5.1, zod 4.6.7, `server-only` installed. The SDK's Node >= 22.13 requirement also applies to the deployment runtime.

### 6.1 Smallest possible smoke test (curl)

```bash
curl -sS https://api.x.ai/v1/responses -m 900 \
  -H "Authorization: Bearer $XAI_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"grok-4.7","reasoning":{"effort":"low"},"max_turns":2,"store":false,
       "input":"What did SpaceX post about Starship in September 2026?",
       "tools":[{"type":"x_search","allowed_x_handles":["SpaceX"],"from_date":"2026-09-01","to_date":"2026-10-01"}]}' \
| jq '{status, calls: [.output[] | select(.type=="custom_tool_call") | {call_id, name, input}],
       cited: [.output[] | select(.type=="message") | .content[] | select(.type=="output_text") | .annotations[]?.url],
       tools: .usage.server_side_tool_usage_details, cost_usd: (.usage.cost_in_usd_ticks / 1e10)}'
```

### 6.2 Dependency-free module (`fetch` + SSE)

Covers: structured-output X search request, SSE parsing, both error body shapes, retry with backoff, overall and idle timeouts, and parsing of `output_text`, annotations, tool calls and usage, plus the grounding filter.

How it was checked `[M]`: type-checked with TypeScript 5.9.3 under this repo's compiler options (and under `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` + `erasableSyntaxOnly`), and run on Node 22.23.5 against a stub `fetch` and a local HTTP server that replay frames built from the shapes documented above (30 cases: chunk sizes from 1 byte, CRLF, `ping`, comments, `[DONE]`, 429 with `Retry-After`, flat and nested error bodies, 503, stream `error` before and after output, `response.failed`, `response.incomplete`, truncated streams, refusal, idle and overall timeouts, caller abort). **It has not been run against the live API.** In the app, put `import "server-only";` at the top.

```ts
// Dependency-free client for POST https://api.x.ai/v1/responses (agentic x_search + structured output).
// Server-side only (reads XAI_API_KEY). Needs global fetch/ReadableStream/TextDecoder/AbortController (Node >= 18).
// Uses erasable TypeScript only, so it also runs under Node's built-in type stripping.

const XAI_BASE_URL = "https://api.x.ai/v1";

export interface XSearchTool {
  type: "x_search";
  allowed_x_handles?: string[]; // no "@", max 20, cannot be combined with excluded_x_handles
  excluded_x_handles?: string[]; // no "@", max 20
  from_date?: string; // YYYY-MM-DD, from 00:00 UTC (any other format is silently not applied)
  to_date?: string; // YYYY-MM-DD, exclusive
  enable_image_understanding?: boolean;
  enable_video_understanding?: boolean;
}

export interface XaiRequest {
  model: string;
  input: string | Array<{ role: "system" | "developer" | "user" | "assistant"; content: string }>;
  tools?: XSearchTool[];
  tool_choice?: "auto" | "required" | "none";
  max_turns?: number;
  reasoning?: { effort: "none" | "low" | "medium" | "high" | "xhigh" };
  text?: { format: { type: "json_schema"; name: string; schema: Record<string, unknown>; strict?: boolean } };
  include?: string[];
  store?: boolean;
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
  prompt_cache_key?: string;
  safety_identifier?: string;
}

export interface UrlCitation {
  type: "url_citation";
  url: string;
  title?: string | null; // citation number as a string: "1", "2", ...
  start_index?: number | null;
  end_index?: number | null;
}

export interface XaiUsage {
  input_tokens: number;
  input_tokens_details?: { cached_tokens: number };
  output_tokens: number;
  output_tokens_details?: { reasoning_tokens: number };
  total_tokens: number;
  num_server_side_tools_used?: number;
  cost_in_usd_ticks?: number | null; // 1 USD = 10_000_000_000 ticks
  server_side_tool_usage_details?: {
    x_search_calls: number;
    x_posts_fetched: number;
    x_users_fetched: number;
    web_search_calls: number;
  };
}

type OutputItem = { type: string; [key: string]: unknown };

export interface XaiResponse {
  id: string;
  model: string;
  status: string; // "completed" | "incomplete" | "in_progress"
  incomplete_details?: { reason: string } | null; // max_output_tokens | max_prompt_tokens | max_time_limit | content_filter
  output: OutputItem[];
  usage?: XaiUsage | null;
}

export interface XSearchCall {
  callId: string; // "xs_..."
  name: string; // x_keyword_search | x_semantic_search | x_user_search | x_thread_fetch | view_x_video | ...
  input: unknown; // parsed JSON arguments; the tool OUTPUT is never returned on the Responses API
}

export interface CallOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number; // one attempt, request to end of stream. Docs: allow at least 900 s.
  idleTimeoutMs?: number; // longest silence between two chunks
  maxRetries?: number;
  signal?: AbortSignal;
  onToolCall?: (call: XSearchCall) => void;
}

export class XaiError extends Error {
  status: number | null;
  code: string | null;
  requestId: string | null;
  retryable: boolean;
  retryAfterMs: number | null;
  constructor(
    message: string,
    init: { status?: number | null; code?: string | null; requestId?: string | null; retryable?: boolean; retryAfterMs?: number | null } = {},
  ) {
    super(message);
    this.name = "XaiError";
    this.status = init.status ?? null;
    this.code = init.code ?? null;
    this.requestId = init.requestId ?? null;
    this.retryable = init.retryable ?? false;
    this.retryAfterMs = init.retryAfterMs ?? null;
  }
}

// 429 = rate limit (always safe to retry). 5xx/529 are retried only while no answer text has streamed.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 529]);

// Two error body shapes exist: flat {"code":"not-found","error":"<message>"} (documented) and nested
// {"error":{"message","code","type","param"}} (OpenAI style). Some failures return plain text.
function parseErrorBody(text: string): { message: string; code: string | null } {
  try {
    const body = JSON.parse(text) as unknown;
    if (body && typeof body === "object") {
      const flat = body as Record<string, unknown>;
      const nested = flat.error && typeof flat.error === "object" ? (flat.error as Record<string, unknown>) : null;
      const source = nested ?? flat;
      const message = nested ? nested.message : typeof flat.error === "string" ? flat.error : flat.message;
      const code = source.code ?? source.type ?? null;
      if (typeof message === "string") return { message, code: code === null ? null : String(code) };
    }
  } catch {
    // not JSON
  }
  return { message: text.slice(0, 500) || "empty error body", code: null };
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function backoffMs(error: XaiError, attempt: number): number {
  if (error.retryAfterMs !== null) return Math.min(error.retryAfterMs, 60_000);
  const [initial, max] = error.status === 429 ? [1_000, 30_000] : [250, 8_000];
  return Math.min(max, initial * 2 ** attempt) * (0.5 + Math.random() * 0.5);
}

function parseFrame(block: string): { event: string; data: string } | null {
  let event = "";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue; // blank or SSE comment
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return event || data.length ? { event, data: data.join("\n") } : null;
}

// Frames are "event: <type>\ndata: <json>\n\n". A chunk can end anywhere, even inside a UTF-8 character.
async function* readSse(body: ReadableStream<Uint8Array>, onChunk: () => void): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      onChunk();
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
      for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
        const frame = parseFrame(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (frame) yield frame;
      }
    }
    const last = parseFrame(buffer + decoder.decode());
    if (last) yield last;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function toXSearchCall(item: unknown): XSearchCall | null {
  if (!item || typeof item !== "object") return null;
  const call = item as Record<string, unknown>;
  // X search calls are custom_tool_call items whose call_id starts with "xs_" ("as_" is attachment search).
  if (call.type !== "custom_tool_call" || typeof call.call_id !== "string" || !call.call_id.startsWith("xs_")) return null;
  let input: unknown = call.input ?? null;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      // keep the raw string
    }
  }
  return { callId: call.call_id, name: String(call.name ?? ""), input };
}

async function attemptOnce(body: string, options: CallOptions): Promise<{ response: XaiResponse; requestId: string | null }> {
  const apiKey = options.apiKey ?? process.env.XAI_API_KEY;
  if (!apiKey) throw new XaiError("XAI_API_KEY is not set");
  const timeoutMs = options.timeoutMs ?? 900_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  const controller = new AbortController();
  let abortedBecause = "";
  const abort = (reason: string) => {
    abortedBecause ||= reason;
    controller.abort();
  };
  const onCallerAbort = () => abort("aborted by caller");
  if (options.signal?.aborted) onCallerAbort();
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const overall = setTimeout(() => abort(`timed out after ${timeoutMs} ms`), timeoutMs);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => abort(`idle for ${idleTimeoutMs} ms`), idleTimeoutMs);
  };
  let requestId: string | null = null;
  let sawAnswerText = false;
  try {
    touch();
    const res = await fetch(`${options.baseUrl ?? XAI_BASE_URL}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "text/event-stream" },
      body,
      signal: controller.signal,
    });
    requestId = res.headers.get("x-request-id");
    if (!res.ok) {
      const { message, code } = parseErrorBody(await res.text());
      throw new XaiError(`xAI HTTP ${res.status}: ${message}`, {
        status: res.status,
        code,
        requestId,
        retryable: RETRYABLE_STATUS.has(res.status),
        retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
      });
    }
    if (!res.body) throw new XaiError("xAI returned no response body", { requestId, retryable: true });
    for await (const frame of readSse(res.body, touch)) {
      if (frame.data === "[DONE]") break; // not sent by the Responses API today; tolerated
      if (!frame.data) continue; // e.g. "event: ping" without a data line
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue; // truncated final frame; handled below as a missing terminal event
      }
      const type = frame.event || String(event.type ?? "");
      if (type === "response.output_text.delta") sawAnswerText = true;
      else if (type === "response.output_item.done") {
        const call = toXSearchCall(event.item);
        if (call) options.onToolCall?.(call);
      } else if (type === "response.completed" || type === "response.incomplete") {
        return { response: event.response as XaiResponse, requestId };
      } else if (type === "error" || type === "response.failed") {
        // "error" carries code/status/message flat or under "error"; "response.failed" carries response.error.
        const failed = (event.response as Record<string, unknown> | undefined)?.error;
        const detail = (failed ?? event.error ?? event) as Record<string, unknown>;
        const status = typeof detail.status === "number" ? detail.status : typeof event.status === "number" ? event.status : null;
        throw new XaiError(`xAI stream ${type}: ${String(detail.message ?? JSON.stringify(detail))}`, {
          status,
          code: detail.code == null ? null : String(detail.code),
          requestId,
          retryable: !sawAnswerText && (status === null || RETRYABLE_STATUS.has(status)),
        });
      }
    }
    throw new XaiError("xAI stream ended without a terminal event", { requestId, retryable: !sawAnswerText });
  } catch (error) {
    if (error instanceof XaiError) throw error;
    if (abortedBecause) throw new XaiError(`xAI request ${abortedBecause}`, { requestId });
    throw new XaiError(`xAI connection error: ${error instanceof Error ? error.message : String(error)}`, {
      requestId,
      retryable: !sawAnswerText,
    });
  } finally {
    clearTimeout(overall);
    clearTimeout(idle);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}

// Always streams: the terminal event carries the complete response, and streaming avoids header timeouts.
export async function createResponse(request: XaiRequest, options: CallOptions = {}): Promise<{ response: XaiResponse; requestId: string | null }> {
  const body = JSON.stringify({ ...request, stream: true });
  const maxRetries = options.maxRetries ?? 2;
  for (let attempt = 0; ; attempt++) {
    try {
      return await attemptOnce(body, options);
    } catch (error) {
      if (!(error instanceof XaiError) || !error.retryable || attempt >= maxRetries || options.signal?.aborted) throw error;
      await new Promise((resolve) => setTimeout(resolve, backoffMs(error, attempt)));
    }
  }
}

// x.com/i/status/<id>, x.com/<handle>/status/<id> and twitter.com variants all reduce to the numeric post ID.
export function postIdFromUrl(url: string): string | null {
  return url.match(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/(\d+)/)?.[1] ?? null;
}

// Grok sometimes leaks citation markup into JSON string fields: <citation id="web:3"/> or [[3]](url).
export function stripCitationMarkup(text: string): string {
  return text
    .replace(/\s*<citation\b[^>]*\/>|\s*\[\[\d+\]\]\([^)\s]*\)/g, "")
    .replace(/<citation\b[^>]*>|<\/citation>/g, "")
    .replace(/[ \t]{2,}/g, " ");
}

export interface ParsedXSearch<T> {
  id: string;
  status: string;
  incompleteReason: string | null;
  text: string; // concatenated output_text (the JSON document when text.format is json_schema)
  data: T | null; // parsed JSON; null unless status is "completed" and the text parses
  refusal: string | null;
  citations: UrlCitation[];
  citedPostIds: string[];
  toolCalls: XSearchCall[];
  usage: XaiUsage | null;
  costUsd: number | null;
  xSearchCalls: number;
  xPostsFetched: number;
  xUsersFetched: number;
  grounded: boolean; // false: nothing was fetched or nothing was cited, so treat the answer as ungrounded
}

export function parseXSearchResponse<T>(response: XaiResponse): ParsedXSearch<T> {
  const parts = response.output
    .filter((item) => item.type === "message")
    .flatMap((item) => (Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : []));
  const textParts = parts.filter((part) => part.type === "output_text");
  const text = textParts.map((part) => String(part.text ?? "")).join("");
  const refusal = parts.find((part) => part.type === "refusal")?.refusal;
  const citations = textParts
    .flatMap((part) => (Array.isArray(part.annotations) ? (part.annotations as UrlCitation[]) : []))
    .filter((annotation) => annotation.type === "url_citation" && typeof annotation.url === "string");
  const citedPostIds = [...new Set(citations.map((citation) => postIdFromUrl(citation.url)).filter((id): id is string => id !== null))];
  const toolCalls = response.output.map(toXSearchCall).filter((call): call is XSearchCall => call !== null);
  let data: T | null = null;
  if (response.status === "completed" && text) {
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = null;
    }
  }
  const usage = response.usage ?? null;
  const tools = usage?.server_side_tool_usage_details;
  const xPostsFetched = tools?.x_posts_fetched ?? 0;
  const xUsersFetched = tools?.x_users_fetched ?? 0;
  return {
    id: response.id,
    status: response.status,
    incompleteReason: response.incomplete_details?.reason ?? null,
    text,
    data,
    refusal: typeof refusal === "string" ? refusal : null,
    citations,
    citedPostIds,
    toolCalls,
    usage,
    costUsd: typeof usage?.cost_in_usd_ticks === "number" ? usage.cost_in_usd_ticks / 1e10 : null,
    xSearchCalls: tools?.x_search_calls ?? 0,
    xPostsFetched,
    xUsersFetched,
    grounded: xPostsFetched + xUsersFetched > 0 && citations.length > 0,
  };
}

// ---- Example: one day of posts about a topic, as schema-checked JSON, keeping only posts Grok cited ----

export interface FoundPost {
  post_id: string;
  username: string;
  text: string;
  created_at: string;
}

const POSTS_SCHEMA = {
  type: "object",
  properties: {
    posts: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        properties: {
          post_id: { type: "string", pattern: "^[0-9]{5,25}$", description: "The numeric ID of the post, from its URL" },
          username: { type: "string", description: "The author's X handle, without the @" },
          text: { type: "string", description: "The full text of the post, exactly as returned by the search" },
          created_at: { type: "string", description: "When the post was published, in ISO 8601 format" },
        },
        required: ["post_id", "username", "text", "created_at"],
        additionalProperties: false,
      },
    },
  },
  required: ["posts"],
  additionalProperties: false,
};

export async function findPosts(query: string, day: string, options: CallOptions = {}) {
  const nextDay = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const { response, requestId } = await createResponse(
    {
      model: "grok-4.7",
      reasoning: { effort: "low" },
      max_turns: 2,
      store: false,
      temperature: 0.7,
      top_p: 0.95,
      prompt_cache_key: "find-posts:v1", // same key + same system prompt/schema => parallel calls reuse the cached prefix
      input: [
        {
          role: "system",
          content:
            "You search X and return posts as JSON. Return posts exactly as they appear in the search results. Never invent or paraphrase a post. If the search returns nothing, return an empty list.",
        },
        { role: "user", content: `Search X for the most relevant posts matching: ${query}\nReturn up to 10 posts. The date range is ${day} (UTC).` },
      ],
      tools: [{ type: "x_search", from_date: day, to_date: nextDay }],
      text: { format: { type: "json_schema", name: "posts", schema: POSTS_SCHEMA } },
    },
    options,
  );
  const parsed = parseXSearchResponse<{ posts: FoundPost[] }>(response);
  if (parsed.status !== "completed" || !parsed.data) {
    throw new XaiError(`xAI response ${parsed.status} (${parsed.incompleteReason ?? parsed.refusal ?? "unparseable output"})`, { requestId });
  }
  const cited = new Set(parsed.citedPostIds);
  // Grounding: a post Grok did not cite did not come back from X Search, so it is dropped.
  const posts = parsed.grounded ? parsed.data.posts.filter((post) => cited.has(post.post_id)) : [];
  return {
    posts: posts.map((post) => ({ ...post, text: stripCitationMarkup(post.text), url: `https://x.com/i/status/${post.post_id}` })),
    droppedUncited: parsed.data.posts.length - posts.length,
    searches: parsed.toolCalls,
    xPostsFetched: parsed.xPostsFetched,
    costUsd: parsed.costUsd,
    usage: parsed.usage,
    responseId: parsed.id,
    requestId,
  };
}
```

### 6.3 Raw X Search output exists only on the gRPC API `[D tools/streaming-and-sync, P]`

Not usable from REST. Listed because it is the only documented route to the tool's raw output, which matters if the app needs fields the model does not transcribe reliably (section 0, items 1 and 8).

- Docs: "By default, server-side tool call outputs are not returned since they can be large. However, you can opt-in to receive them", with `"x_search"` -> `"x_search_call_output"` for the "xAI SDK", and "Not returned in Responses API" for REST.
- Python package `xai-sdk` 1.21.0 (PyPI, published 2026-10-23, Python >= 3.10, gRPC to host `api.x.ai`, reads `XAI_API_KEY`, default timeout 27 minutes).
- Include options in the SDK: `web_search_call_output`, `x_search_call_output`, `code_execution_call_output`, `collections_search_call_output`, `attachment_search_call_output`, `mcp_call_output`, `inline_citations`, `verbose_streaming`.
- Shape: `client.chat.create(model=..., tools=[x_search(from_date=..., to_date=..., allowed_x_handles=[...])], include=["x_search_call_output"])`, `chat.append(user("..."))`, `response = chat.sample()`. Then `response.tool_outputs` returns the outputs whose `message.role` is `ROLE_TOOL` (text in `message.content`, the originating call echoed in `message.tool_calls`). Also `response.tool_calls`, `response.citations` (all source URLs, `list[str]`), `response.inline_citations`, `response.server_side_tool_usage`, `response.usage.cost_in_usd_ticks`, `response.cost_usd`.
- The gRPC `x_search` tool has the same six fields as REST (dates are protobuf timestamps).
- The gRPC usage message in 1.21.0 has no `x_posts_fetched` / `x_users_fetched` fields; the docs name the Responses API as the place that reports them.
- UNVERIFIED (S10): the format and fields of the raw output (JSON or text; whether it carries like, view, reply and follower counts), and whether asking for it changes the bill.
- For a TypeScript app this means either a small Python worker, or a hand-built gRPC client (`@grpc/grpc-js` with xAI's proto files). Neither is documented by xAI for TypeScript: UNVERIFIED. Decide only after S6 and S10.

## 7. Data and usage terms

### 7.1 Stated in the API docs `[D faq/security, generate-text, regions]`

- API requests and responses are stored by xAI, encrypted at rest, for 30 days "for auditing purposes in the event of suspected abuse or misuse", then deleted automatically.
- xAI "never trains on your API inputs or outputs without your explicit permission".
- `store` controls whether a response can be retrieved or continued by id (30 days). Only ZDR is documented as removing the 30-day audit retention; nothing says `store: false` does. `DELETE /v1/responses/{response_id}` removes a stored response.
- Zero Data Retention is team-wide and self-serve where available. It disables stored responses, Files, Collections, Batch and deferred completions. xAI does not recommend it for most customers. Check it with the `x-zero-data-retention` response header.
- `safety_identifier`: send a hash of your internal user id so a policy violation is attributed to that user instead of the whole key.
- SOC 2 Type 2. BAA on request. Legal documents: `https://x.ai/legal` (Enterprise Terms of Service: `https://x.ai/legal/terms-of-service-enterprise`, DPA).
- Encrypted reasoning content is scoped to the team that created it.

### 7.2 NOT stated anywhere in docs.grok.com

- Any rule about **storing** X posts returned through `x_search` (retention period, caching limits).
- Any rule about **displaying** X content (embedding, display requirements, branding).
- Any **attribution** requirement (author, link back, "via X" or "via Grok").
- Any duty to **delete** stored copies when a post is deleted or an account is suspended or goes private.
- Any limit on redistributing X-derived data to the app's own customers, or on building analytics or benchmarks from it.
- Whether X's own Developer Agreement and display requirements apply to X content obtained through the xAI API.

The legal pages on x.ai could not be fetched from the research environment (Cloudflare challenge, HTTP 403), so the Enterprise Terms of Service and Acceptable Use Policy were **not read**: UNVERIFIED. A human must read them before launch.

### 7.3 Engineering defaults until the terms are reviewed

These are cautious choices, not documented requirements.

- Store the post ID and canonical URL (`https://x.com/i/status/<id>`) as the primary record. Treat stored text as a model transcription, not a verbatim copy.
- Always link back to the post on x.com and show the author handle.
- Make deletion possible: keep post rows separable from derived analytics, and support purge by post ID and by author handle.
- Keep a retention setting for raw post text so it can be shortened without a schema change.

## 8. Recommended defaults

| Stage | Model and settings | Why |
|---|---|---|
| Agentic X search | `grok-4.7`, `reasoning.effort: "low"`, `tools: [{type:"x_search", from_date, to_date, ...}]`, `text.format` json_schema, `stream: true`, `store: false`, `temperature: 0.7`, `top_p: 0.95`, shared `prompt_cache_key` | The cookbook-proven configuration. For search-only requests the per-post fee is most of the cost, so the model price matters less. |
| Cheap classification, no tools | `grok-4.3`, `reasoning.effort: "none"` or `"low"`, json_schema, no `tools`; Batch API when latency allows | $1.25 / $0.20 / $2.50; the only model that can switch reasoning off; 20% off in batch |
| High-quality synthesis, no tools | `grok-4.7`, `reasoning.effort: "medium"` (or `"high"`), json_schema, input = stored posts | Pass posts as JSON in the user message; constrain references with an `enum` of the supplied post IDs |

Make the three model ids configurable (for example env `XAI_MODEL_SEARCH`, `XAI_MODEL_CLASSIFY`, `XAI_MODEL_SYNTH`; names are a suggestion) and validate them at startup with `GET /v1/models/{model_id}`. `grok-4.3` for the search stage is an untested cost option: it accepts `x_search` (the docs' batch examples use it).

**`max_turns`**

- 2 for one focused query over one day or one handle set (docs example: `max_turns: 2`).
- 3-5 for a topic that needs follow-up searches (docs: "balanced research").
- 6 as the upper bound for a multi-tool topic sweep (cookbook briefing).
- The limit is not strict in practice, so also enforce a cost cap from `cost_in_usd_ticks` between requests.
- For volume, prefer many narrow requests in parallel (one per day or per sub-query, about 10 posts each) over one request with a high `max_turns`.

**Forcing grounding**

- `tool_choice` cannot name `x_search`. The only forcing value is `"required"`, and its behaviour with server-side tools is UNVERIFIED. Enable it only after smoke test S1 shows that the request still ends within `max_turns` with a final answer.
- Default: `tool_choice: "auto"` plus an explicit instruction ("Search X for ...", "Return posts exactly as they appear in the search results. Don't make up or paraphrase posts.").
- Always verify grounding in code; never trust the instruction alone.

**Detecting ungrounded answers** (apply all)

1. `status !== "completed"`: discard the result.
2. `usage.server_side_tool_usage_details.x_posts_fetched === 0` (and `x_users_fetched === 0`): nothing was fetched. Record "no data"; store no posts.
3. No `custom_tool_call` item with a `call_id` starting with `xs_`: no search was attempted.
4. Collect cited post IDs from `url_citation` annotations with `/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/(\d+)/`. Drop every returned post whose `post_id` is not in that set. Log the number dropped.
5. A specific post that was requested by URL and is not cited was not found `[C x-post-fact-check]`.
6. Cross-check the ID: `new Date(Number((BigInt(id) >> 22n) + 1288834974657n))` is the post's creation time (X snowflake ID layout: general knowledge, not an xAI doc fact; valid for IDs issued since November 2010). Flag posts whose time is outside the requested window or far from the model's `created_at`. (Thread parents and quoted posts can legitimately be older.)
7. When a citation URL has the form `x.com/<handle>/status/<id>`, compare `<handle>` with the returned `username`.
8. Validate the parsed JSON again with zod, clamp numeric ranges, and strip citation markup from strings.

**Other defaults**

- Put today's date (UTC) in the prompt, at the end of the user message, never at the top of the system prompt.
- Timeouts: 900 s per attempt, 120 s idle. Retries: 2-5, 429 always, 5xx/529 only before output.
- Persist per request: response `id`, `x-request-id`, model, effort, `max_turns`, tool calls (`name`, `input`), cited URLs, usage, `cost_in_usd_ticks`.
- Keep inline citations on (the cookbook path) and strip leaked markup. Try `include: ["no_inline_citations"]` only after S4.
- Engagement numbers (likes, reposts, views) can only come from the model's transcription and cannot be verified through citations. Whether search results expose them to the model is UNVERIFIED (S6). Mark them as approximate if used.

## 9. Conflicts between xAI sources

| # | Topic | Source A | Source B | Handling |
|---|---|---|---|---|
| 1 | `grok-4.3` effort values | Reasoning guide: `none`, `low` (default), `medium`; `high` "available on `grok-4.5` and later" | Model page: `none`, `low`, `medium`, `high`, `xhigh`. Retirement guide: "set `medium` or `high`" on `grok-4.3` | Use `none`/`low`/`medium`, or read `GET /v1/models/grok-4.3` |
| 2 | Batch support for `grok-4.7` | Model page, pricing page, SDK docs: supported, 20% off | Cookbook (reviews-to-themes): "Model grok-4.7 is not supported for batch processing" | Test (S8); fall back to `grok-4.3` |
| 3 | `minimum` / `maximum` | Structured-outputs guide: enforced | Cookbook code: "aren't enforced", scores are clamped | Clamp in code |
| 4 | `[DONE]` sentinel | Streaming guide: none on Responses | REST reference `stream` text: terminated by `data: [DONE]` | End on the terminal event; tolerate `[DONE]` |
| 5 | Does `output_tokens` include reasoning? | Streaming example and cookbook: yes | OpenAPI example (32 + 9 + 110 = 151): no | Use `cost_in_usd_ticks` for money, `total_tokens` for volume |
| 6 | `max_turns` | Docs: a limit | Cookbook: "with `max_turns: 2`, Grok still ran five searches one after another in a single request" | Add a cost cap |
| 7 | Echo of `temperature` / `top_p` | REST reference: echoes what you sent | Best practices: echoes the capped values | Do not depend on the echo |
| 8 | Posts per search | Cookbook: "at most 10 posts" | Docs examples: 19 and 44 posts fetched in 1-2 searches | Fetched counts include nested posts; budget from `x_posts_fetched` |
| 9 | `service_tier` values | REST reference enum: `default`, `priority`, `fast` | OpenAPI description: "Valid: `auto`, `priority`, `fast`" | Omit the field |

## 10. UNVERIFIED items and smoke tests

Run these once with a real key (each costs cents). Use the `jq` filter from 6.1 unless another is given.

| # | Open question | Test |
|---|---|---|
| S1 | Does `tool_choice: "required"` force an X search and still finish? | 6.1 request with `"tool_choice":"required"` and input `"What is 2+2?"`. Expect `status: "completed"` and `x_search_calls >= 1`. If it never answers or hits `max_turns` without text, do not use it. |
| S2 | Nullable syntax, optional properties and the `$schema` key | No-tools request with input `Set a and b to null and leave c out.` and `text.format` schema `{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"a":{"anyOf":[{"type":"string"},{"type":"null"}]},"b":{"type":["string","null"]},"c":{"type":"integer"}},"required":["a","b"],"additionalProperties":false}`. Expect 200 and `{"a":null,"b":null}`; a 400 names the rejected keyword. |
| S3 | Top-level `citations` on `/v1/responses` | `jq 'has("citations")'` on any X-search response |
| S4 | Are all returned posts cited under `json_schema`, with and without `no_inline_citations`? | Run 1.3 twice (once with `"include":["no_inline_citations"]`); compare returned `post_id`s with cited IDs and with `x_posts_fetched` |
| S5 | Argument keys of `custom_tool_call.input`; which operators work | Inspect `.output[] \| select(.type=="custom_tool_call") \| .input` for prompts that ask for `Latest` sorting, a thread fetch and a user search |
| S6 | Do search results expose engagement and follower counts? What does refreshing one post cost? | Add `likes`, `reposts`, `replies`, `views`, `author_followers` to the schema (as optional properties, see S2) and compare 10 posts with x.com by hand. Then ask for one post by URL and read `x_posts_fetched`. |
| S7 | `text.format` and `x_search` inside a Batch `responses` request; are tool fees discounted? | One-request batch with `grok-4.3`; read `chat_get_completion.message.content`, `citations`, `usage` |
| S8 | `grok-4.7` accepted by Batch? Effort values of `grok-4.3`? | One-request batch with `grok-4.7`; `curl -s https://api.x.ai/v1/models/grok-4.3 -H "Authorization: Bearer $XAI_API_KEY" \| jq .capabilities` |
| S9 | Does `parallel_tool_calls: false` limit X searches to one per turn? | 6.1 request with `"parallel_tool_calls":false,"max_turns":1`; expect `x_search_calls <= 1` |
| S10 | What does raw X Search output contain (gRPC only)? | Python, `xai-sdk==1.21.0`: the 6.3 call with one narrow query, then print `response.tool_outputs`. Look for metric and follower fields, count the posts, compare `response.cost_usd` with the same request without `include`. |

Cannot be smoke-tested cheaply; handle defensively:

- Status code and body when credits run out (4.3).
- Value of the server's default `max_turns` cap and of `max_time_limit`.
- Limits on schema size and depth.
- Everything in 7.2 (legal).
- The X operator list beyond `min_faves:`, `-is:retweet`, `-is:reply`, `OR`, `since:`.

## 11. Sources (fetched 2026-12-11)

- Docs, each also available as `https://docs.grok.com/<path>.md`: `developers/tools/x-search`, `developers/tools/citations`, `developers/tools/tool-usage-details`, `developers/tools/streaming-and-sync`, `developers/tools/function-calling`, `developers/tools/advanced-usage`, `developers/model-capabilities/text/structured-outputs`, `.../text/reasoning`, `.../text/streaming`, `.../text/best-practices`, `.../text/generate-text`, `.../text/multi-agent`, `developers/models` and the seven model pages, `developers/pricing`, `developers/cost-tracking`, `developers/rate-limits`, `developers/debugging`, `developers/release-notes`, `developers/migration/may-15-retirement`, `developers/advanced-api-usage/batch-api`, `.../prompt-caching/*`, `.../priority-processing`, `.../deferred-chat-completions`, `.../regions`, `developers/rest-api-reference/inference/{responses,batches,models,other}`, `developers/sdk/typescript/*`, `developers/faq/security`, `console/billing`, `cookbook/examples/{x-sentiment-tracker,topics-to-morning-briefing,x-post-fact-check,company-to-call-brief,prompt-caching,reviews-to-themes,reasoning-effort-evals}`. Index: `https://docs.grok.com/llms.txt`.
- OpenAPI: `https://docs.grok.com/openapi.json` (no Batch schemas, no error schema).
- SDK: npm `@grok/sdk` 0.2.14 tarball (published 2026-12-10; integrity hash checked), files `dist/constants.js`, `errors.js`, `stream.js`, `sse.js`, `README.md`, `CHANGELOG.md`.
- Cookbook sources: `xai-org/xai-cookbook` `examples/x-sentiment-tracker`, `topics-to-morning-briefing`, `x-post-fact-check` (TypeScript).
- Python SDK: PyPI `xai-sdk` 1.21.0 wheel (sha256 checked against PyPI; read only, not executed), files `xai_sdk/types/chat.py`, `xai_sdk/chat.py`, `xai_sdk/tools.py`, `xai_sdk/client.py`, `xai_sdk/proto/v6/{chat,usage}_pb2.pyi`.
- Not reachable from the research environment: `x.ai/legal/*` (Cloudflare 403) and the GitHub API for `xai-org/grok-prompts` (repository access not enabled).
