# VERCEL_NOTES

Vercel platform facts for deploying this app (Next.js 16.5.1, `src/` directory, long-running background work)
with only the Vercel CLI / REST API and an access token. Researched 2026-12-11.

## 0. Status, sources, legend

- **Nothing here was executed against a Vercel account.** No token was available. Every endpoint, payload and
  command is copied from current public docs or the OpenAPI spec, not from a run. Treat first use as a test.
- Sources (all fetched 2026-12-11, no login):
  - `[D]` Vercel docs bundle `https://vercel.com/docs/llms-full.txt` (every page `last_updated: 2026-12-11`).
    Single pages: `https://vercel.com/docs/<path>.md`. Index: `https://vercel.com/docs/llms.txt`.
  - `[O]` REST OpenAPI 3.0.3 spec `https://vercel.com/openapi.json` (504 operations).
  - `[W]` Workflow SDK docs `https://workflow-sdk.dev/llms.txt`, `/docs/getting-started/next.md` (updated 2026-12-08).
  - `[N]` Local Next.js docs `node_modules/next/dist/docs/` (16.5.1): `maxDuration.md`, `after.md`, `guides/background-jobs.md`.
- `UNVERIFIED` = not stated in those sources (inference, older knowledge, or behaviour that needs a real account).
  Section 8 lists every UNVERIFIED item in one place. Section 7 lists places where the docs contradict themselves.
- Companion notes: `NEXT_CONVENTIONS.md` (route shapes: `src/app/api/cron/tick/route.ts`, `api/worker/run`,
  `maxDuration = 300` + `after()`, `src/proxy.ts` matcher that skips `/api`), `SUPABASE_NOTES.md`, `XAI_NOTES.md`.

### 0.1 Things that differ from older knowledge (read first)

1. **Cron Jobs are "legacy"**; **Vercel Schedules (Beta)** replaces them (`schedules` key in `vercel.json`, CLI
   `vercel schedules`). Both still work. Hobby: legacy cron once per day (±59 min); Schedules every 15 min at best.
   Pro: every minute for both.
2. **Fluid compute is the default**: default function duration is **300 s on every plan**; max 300 s Hobby,
   **800 s Pro/Enterprise**, 1800 s (30 min) Pro/Enterprise in Beta (per-function config only).
3. **Node.js 26.x is the default runtime**; its built-in `fetch` negotiates **HTTP/2** (`response.statusText` is
   empty). Opt out with env `VERCEL_FETCH_DISABLE_H2=1` + redeploy.
4. **Env vars are now "Config" (readable) or "Secret" (write-only)**. CLI default for production/preview is
   **Secret**. The `decrypt` query parameter is deprecated. Secrets can never be read back.
5. **New projects start with Standard Protection + Vercel Authentication**: every generated deployment URL
   (previews, and the per-deployment URL of production) returns a Vercel login page unless the request carries a
   bypass. Production domains (custom domains and the `.vercel.app` domains assigned to production) stay public.
6. **The first deployment of a new project is always a production deployment**, even with `--target=preview`.
7. **The CLI switches to non-interactive + JSON output when it detects an agent.** Some commands cannot be made
   non-interactive (`vercel project pause`), and `vercel env remove` needs `--confirm-name` when run by an agent.
8. There is **no API or CLI switch to disable legacy cron jobs** (dashboard button only). Schedules can be disabled
   by CLI/SDK/API.
9. Workflow runs and Queue messages stay **pinned to the deployment that created them**; rollback/promote does
   not stop them.

## 1. Functions today

### 1.1 Duration

Fluid compute (default for new projects since 2025-04-23) `[D functions/configuring-functions/duration, functions/limitations]`:

| Plan | Default | Maximum | Extended maximum |
| --- | --- | --- | --- |
| Hobby | 300 s | 300 s | none |
| Pro | 300 s | 800 s | 1800 s (Beta) |
| Enterprise | 300 s | 800 s | 1800 s (Beta) |

- Duration covers request processing **and sending the response, including streamed responses** `[D]`.
- Timeout: `504 FUNCTION_INVOCATION_TIMEOUT`.
- `waitUntil()` promises and `after()` callbacks **share the same limit** and are cancelled at timeout `[D]`.
- Promoting a new deployment does not kill invocations already running on the old one; they run until they finish
  or hit their `timeout` `[D]`.

Next.js App Router (segment config; the form the docs recommend for Next.js >= 13.5) `[D][N]`:

```ts
// src/app/api/worker/run/route.ts
export const maxDuration = 300; // seconds. Hobby: 1..300. Pro/Enterprise: 1..800 (1800 in Beta).
```

- Allowed in `route.ts`, `page.tsx`, `layout.tsx` `[N]`. For Server Actions set it on the page that uses them `[N]`.
- 30-minute Beta: `export const maxDuration = 1800;` Requirements `[D]`: Pro/Enterprise; set **per function** (code
  or `vercel.json`), the dashboard default cannot go above 800; runtimes `nodejs22.x`, `nodejs24.x`, `nodejs26.x`,
  Bun `1.x`/`1.4.x`, Python 3.12-3.14; works with Secure Compute / Static IPs; not with BYOC.

`vercel.json` (no `vercel.json` exists in this repo yet) `[D project-configuration/vercel-json]`:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "functions": {
    "src/app/api/worker/**/*": { "maxDuration": 800 },
    "src/app/api/cron/**/*": { "maxDuration": 300 }
  }
}
```

- Docs: "If your Next.js project is configured to use src directory, you will need to prefix your function routes
  with `/src/` for them to be detected." The docs' own example writes the key without a leading slash
  (`"src/api/*.js"`). The exact glob for this repo is UNVERIFIED until one deploy is checked with `vercel inspect`.
- `maxDuration`: integer `1`..plan maximum, or the string `"max"` (resolves to the plan maximum at deploy time, not
  to the 1800 s Beta) `[D]`.
- `memory` **cannot** be set in `vercel.json` with Fluid (build warning) `[D]`.
- Other per-glob keys: `regions`, `functionFailoverRegions` (Enterprise), `supportsCancellation`, `runtime`,
  `experimentalTriggers`, `includeFiles`/`excludeFiles` (not supported for Next.js) `[D]`.
- Precedence `[D fluid-compute]`: 1 function code, 2 `vercel.json`, 3 dashboard, 4 Fluid defaults.
- Project default: dashboard Settings > Functions > (Advanced Settings) > Function Max Duration. REST field
  `resourceConfig.functionDefaultTimeout` (spec says `minimum 1, maximum 900`; docs say 800) `[D][O]`.

Check what a deployment really got `[D]`:

```bash
vercel inspect <deployment-url> --json   # each function: "timeout" (s) and "memorySize"
```

### 1.2 Memory / CPU

| Plan | Default | Maximum |
| --- | --- | --- |
| Hobby | 2 GB / 1 vCPU (fixed) | 2 GB / 1 vCPU |
| Pro / Enterprise | Standard 2 GB / 1 vCPU | Performance 4 GB / 2 vCPU |

- Project-wide only (dashboard Settings > Functions > Function CPU, or CLI); applies to **future** deployments `[D]`.
- CLI: `vercel project update <project> --function-cpu performance` (`standard` | `performance`). This flag
  **always asks for confirmation** in an interactive terminal, even with `--yes` `[D cli/project]`.
- REST: `resourceConfig.functionDefaultMemoryType` enum `standard_legacy | standard | performance | performance_xl` `[O]`.
- Billing: Active CPU time + provisioned memory time + invocations `[D]`. Pro on-demand from $0.128 per CPU-hour,
  $0.0106 per GB-hour, $0.60 per 1M invocations. Hobby includes 4 CPU-hours, 360 GB-hours, 1M invocations per
  month. A Hobby team that exceeds its allowance "must wait until 30 days have passed" and can be set to
  **paused** ("all new and existing deployments will be paused"); a paused Hobby team does not resume on its
  own `[D functions/usage-and-pricing]`. Waiting on I/O (an xAI call) costs provisioned memory, not Active CPU.

### 1.3 Concurrency

- Fluid: several invocations share one function instance (Node.js and Python). Module-level state is shared across
  concurrent requests; do not keep per-request data in module scope `[D fluid-compute]`.
- An uncaught exception / unhandled rejection is logged, current requests are allowed to finish, then the process
  stops `[D]`.
- Scaling: "Concurrency: scales automatically based on demand" `[D functions/limitations]`. Over the limit:
  `503 FUNCTION_THROTTLED`. Per-plan concurrency numbers live on `/docs/functions/concurrency-scaling`, which is
  not in the docs bundle and returned a bot challenge when fetched: numbers UNVERIFIED.
- 1,024 file descriptors shared across all concurrent executions of an instance (sockets count) `[D]`.
- DB pools under Fluid: call `attachDatabasePool(pool)` from `@vercel/functions` right after creating a `pg` pool
  so idle clients are released before the instance suspends `[D]`.

### 1.4 `waitUntil` / Next `after()`

```ts
import { after } from 'next/server';            // Next >= 15.1: the docs recommend this over waitUntil
import { waitUntil, getDeadline } from '@vercel/functions';
```

- `after(cb)`: runs after the response is sent; on Vercel it is implemented with `waitUntil` `[N]`. It is
  **best-effort**: same process as the request, **not retried**, stops when the request reaches `maxDuration` or
  the instance stops; it still runs when the response errored `[N]`. In a statically prerendered page the callback
  runs at build time `[N]`.
- `waitUntil(promise)`: "Promises passed to `waitUntil()` will have the same timeout as the function itself. If
  the function times out, the promises will be cancelled." `[D]`
- Budget: response time + background time <= `maxDuration`. A handler that answers `202` in 50 ms with
  `maxDuration = 300` leaves about 300 s for `after()`.
- `getDeadline()`: returns a `Date` (or `undefined` outside Vercel) for when the invocation will be terminated,
  including `waitUntil` work `[D]`. Use it to stop claiming jobs before the wall:

```ts
import { getDeadline } from '@vercel/functions';
const msLeft = () => { const d = getDeadline(); return d ? d.getTime() - Date.now() : Infinity; };
while (msLeft() > 200_000) { /* claim and run one job that can take up to ~180 s */ }
```

- Client disconnect: "Cancellation is opt-in" `[D]`. Only globs with `"supportsCancellation": true` in
  `vercel.json` (Node.js runtime only) get `request.signal` aborted **and the function terminated** when the client
  disconnects; work not wrapped in `waitUntil`/`after` is then lost. Do not enable it on worker/cron routes.
  Without the opt-in the invocation keeps running after the browser goes away (implied by the docs, not stated
  as a sentence: UNVERIFIED on a real deployment).

### 1.5 Request / response limits

| Limit | Value | Error |
| --- | --- | --- |
| Request body | 4.5 MB (default) | `413 FUNCTION_PAYLOAD_TOO_LARGE` |
| Request body, Public Beta | 20 MiB: Fluid + Performance (4 GB) memory + env `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1` + redeploy | same |
| Response body | 4.5 MB unless streamed | `500 FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE` |
| Function bundle (uncompressed) | 250 MB | build error |
| Routing Middleware (`proxy.ts`) request | URL 14 KB, body 4 MB, 64 headers, 32 KB header length | |
| Runtime logs | 256 lines per request, 256 KB per line, 1 MB per request | truncated |
| Env vars | 1000 per environment, 64 KB total per deployment | |

All `[D functions/limitations, routing-middleware, logs/runtime, limits]`.

### 1.6 Regions (place functions next to Supabase)

- Default for new projects: `iad1` (Washington, D.C. = AWS `us-east-1`) `[D]`.
- Plan limits: Hobby single region; Pro "5 regions" (region page) vs "Up to 3" (Fluid page), see section 7;
  Enterprise all. Too many regions fails the deployment before the build `[D]`.
- Set it (any one of) `[D]`:

```json
{ "$schema": "https://openapi.vercel.sh/vercel.json", "regions": ["fra1"] }
```

```bash
vercel deploy --prod --regions fra1
# REST: PATCH /v9/projects/{idOrName} {"serverlessFunctionRegion":"fra1"}  (maxLength 4)
#   or {"resourceConfig":{"functionDefaultRegions":["fra1"]}}
```

  Dashboard: Settings > Functions > Function Regions. Per-function override: `functions[glob].regions`.
- Region code to AWS region `[D regions]` (pick the one equal to the Supabase project's region; the Supabase region
  is visible in the pooler host `aws-<n>-<region>.pooler.supabase.com`, see `SUPABASE_NOTES.md`):

| Vercel | AWS | Vercel | AWS | Vercel | AWS |
| --- | --- | --- | --- | --- | --- |
| `iad1` | us-east-1 | `cle1` | us-east-2 | `sfo1` | us-west-1 |
| `pdx1` | us-west-2 | `yul1` | ca-central-1 | `gru1` | sa-east-1 |
| `dub1` | eu-west-1 | `lhr1` | eu-west-2 | `cdg1` | eu-west-3 |
| `fra1` | eu-central-1 | `arn1` | eu-north-1 | `cpt1` | af-south-1 |
| `bom1` | ap-south-1 | `sin1` | ap-southeast-1 | `syd1` | ap-southeast-2 |
| `hnd1` | ap-northeast-1 | `icn1` | ap-northeast-2 | `kix1` | ap-northeast-3 |
| `hkg1` | ap-east-1 | | | | |

- Runtime check: env `VERCEL_REGION` inside the function `[D]`.
- Routing Middleware is deployed to all regions regardless of this setting `[D]`.

### 1.7 Cold starts

- Fluid reuses idle instances before creating new ones `[D]`.
- Bytecode caching (Node.js 20+): compiled bytecode is stored after first execution; **production only**, not
  previews `[D]`.
- Pre-warming of function instances on **production** deployments `[D]`. Previews cold-start more.
- No documented knob for a minimum number of warm instances. UNVERIFIED whether a per-minute schedule keeps the
  tick function warm.

### 1.8 Runtime and platform limits worth knowing

- Node.js versions: `26.x` (default), `24.x`, `22.x`. `engines.node` in `package.json` overrides the project
  setting `[D]`. Set explicitly: `vercel project update <project> --node-version 24.x` or
  `PATCH /v9/projects/{idOrName} {"nodeVersion":"24.x"}` (enum `26.x | 24.x | 22.x | 20.x | ...`) `[D][O]`.
- Deployments per day: Hobby 100, Pro 6000. Build time limit 45 min. CLI source upload: 100 MB Hobby, 1 GB Pro;
  more than 15,000 source files needs `--archive=tgz` `[D limits]`.
- Runtime log retention: Hobby 1 hour, Pro 1 day, Enterprise 3 days (30 days with Observability Plus) `[D]`.
- Pro plan: $20/month platform fee that includes $20 of usage credit; extra deploying seats $20/month; new Pro
  teams get a default $200 spend notification that does not pause projects `[D]`.

## 2. Cron jobs today (legacy Cron Jobs and Schedules)

Banner on every cron page and in the `vercel.json` reference `[D]`: "Cron Jobs are a legacy feature and will be
migrated to Schedules in the future." No removal date is given. Both exist today; do not define the same route in
both (it would run twice).

### 2.1 Plan limits

| | Legacy Cron Jobs | Schedules (Beta) |
| --- | --- | --- |
| Hobby frequency | **once per day**; more frequent expressions **fail the deployment** | every 15 minutes at best |
| Hobby precision | any time within the hour (±59 min) | jitter window always 15 min |
| Pro / Enterprise frequency | once per minute | every minute |
| Pro / Enterprise precision | per-minute | jitter 1..15 min, default 1 min (a run starts within the window) |
| Count | 100 per project, all plans | 1,000 / 10,000 / 100,000 per team (Hobby / Pro / Ent); Hobby 100 static per deployment |
| Timezone | UTC only | IANA `timezone`, default UTC |
| Retries | none | none for `path` and `function` targets; queue (`topic`) targets retry |
| HTTP method | GET | POST by default, `"requestMethod": "GET"` available for `path` |
| Disable without redeploy | dashboard only | CLI, SDK, HTTP API, dashboard |
| Environments | production only | production active; preview branches inactive until enabled |

`[D schedules/cron-jobs/usage-and-pricing, schedules/limits, schedules/concepts]`. Hobby Schedules also cap at 500 dynamic
creations and 5,000 runs per billing period. A per-minute tick therefore needs **Pro** with either mechanism.

### 2.2 Legacy `crons` config

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "crons": [{ "path": "/api/cron/tick", "schedule": "* * * * *" }]
}
```

- `path` must start with `/`, max 512 chars; `schedule` max 256 chars; 5 fields; no `MON`/`JAN` names; day-of-month
  and day-of-week cannot both be set; UTC `[D]`.
- Invocation: **HTTP GET** to the production deployment, `user-agent: vercel-cron/1.0`, header
  `x-vercel-cron-schedule: <expression>`, plus `Authorization: Bearer <CRON_SECRET>` when the env var exists `[D]`.
- Delivery is best effort: runs can be **missed, duplicated or overlap**; no retries; redirects are **not
  followed** (a `trailingSlash` redirect silently kills the cron; 3xx and cached responses do not appear in logs) `[D]`.
- A new deployment does not interrupt a cron invocation that is already running `[D]`.
- No local support in `vercel dev` / `next dev`: call the route yourself `[D]`.
- CLI (beta): `vercel crons add --path /api/cron/tick --schedule "* * * * *"` (edits `vercel.json`),
  `vercel crons list --json`, `vercel crons run /api/cron/tick` (triggers the deployed production cron now) `[D]`.

### 2.3 Schedules config (Beta, recommended replacement)

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "schedules": {
    "queue-tick": {
      "schedule": "* * * * *",
      "path": "/api/cron/tick",
      "requestMethod": "GET"
    }
  }
}
```

- Properties `[D schedules/configuration]`: `schedule` (required, 5-field cron), `timezone`, `jitter` (1..15, minutes),
  and **exactly one** target: `path` (public route, max 512 chars) | `function` (private function; needs
  `"experimentalTriggers":[{"type":"schedule/v1beta"}]` on that function and `handleSchedule` from
  `@vercel/schedules`) | `topic` (Vercel Queues topic). Optional `service` with `function`.
- Name = object key: 1..256 chars, letters/digits/`.`/`_`/`-`. Renaming deletes the schedule and its history.
- Path requests carry the same headers as legacy cron requests plus CloudEvents headers: `ce-id` (execution id,
  **identical on duplicate deliveries**, use it for dedupe), `ce-type: com.vercel.schedule.v1beta`,
  `ce-source: /schedule/{namespace}/{name}`, `ce-vssschedulename`, `ce-vssscheduleid`. Body is empty `[D]`.
- Semantics `[D schedules/concepts]`: runs are independent and can overlap; duplicates possible; a delayed schedule
  **catches up** (an every-minute schedule delayed 2 h can fire up to 12 times in a row when delivery resumes);
  occurrences expire after jitter + max(interval, 10 min).
- The `schedules` key is documented on the Schedules pages but is missing from the property list of the
  `vercel.json` reference page (section 7).
- Migration from `crons` `[D schedules/migrate-from-cron-jobs]`: move each entry under `schedules` with
  `"requestMethod": "GET"`, delete the `crons` entry in the same deploy.
- `vercel build` fails with `SCHEDULE_NAME_CONFLICT` on duplicate names `[D]`.

### 2.4 Authentication (`CRON_SECRET`)

Applies to legacy crons and to Schedules `path` targets (function and queue targets never receive it) `[D]`.

```ts
// src/app/api/cron/tick/route.ts
import type { NextRequest } from 'next/server';
export const maxDuration = 300;

export function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return new Response('Unauthorized', { status: 401 });
  }
  return Response.json({ ok: true });
}
```

- Value: random string, at least 16 chars. Characters invalid in an HTTP header (a trailing newline from
  `echo`) fail the build with `INVALID_CRON_SECRET` for path schedules: use `printf '%s'`.
- The value sent is the one **captured by the deployment that is current** (legacy: captured at build; schedules:
  stored when the deployment becomes current). Editing the env var changes nothing until the next deployment.
  Header and handler value always come from the same deployment, so the handler never needs to accept two secrets.
- Rotation: update env var, redeploy, wait until the new deployment is Current. Rollback restores the older
  deployment's secret together with its cron definitions.
- The route is public: anyone can call it; the bearer check is the only protection. `src/proxy.ts` skips `/api`.
- Keep the handler dynamic (it reads the request), otherwise the env value is frozen at build time
  (`NEXT_CONVENTIONS.md`).

```bash
# create the secret without a newline; stored as Secret (write-only) by default for production
printf '%s' "$(openssl rand -hex 32)" | vercel env add CRON_SECRET --environment production
```

### 2.5 Preview vs production

- Legacy crons run **only against the production deployment** `[D]`.
- Static schedules are Active in production and **Inactive on preview branches** until enabled, for example
  `vercel schedules enable queue-tick --git-branch feature-x --for 2h` `[D]`.
- Manual run in any state: `vercel schedules invoke queue-tick` (or `--git-branch feature-x`) `[D]`.

### 2.6 Disabling

| What | How |
| --- | --- |
| Legacy crons, all at once | Dashboard only: project > Observability > Schedules > Cron Jobs > **Disable Cron Jobs**. Persists across promotions and Instant Rollbacks. Disabled crons still count toward the limit `[D]`. |
| Legacy crons via API/CLI | **No endpoint and no CLI subcommand found** (`vercel crons` has only `add`, `list`, `run`; nothing in the OpenAPI spec). Workarounds: deploy without the `crons` entry, or pause the project (4.9), or make the handler return early on a flag. State is readable: `GET /v9/projects/{id}` -> `crons.enabledAt`, `crons.disabledAt`, `crons.definitions[]` `[O]`. |
| One schedule | `vercel schedules disable <name>` / `vercel schedules enable <name>`; dashboard Observability > Schedules `[D]`. |
| One schedule via HTTP | `POST https://vercel-schedules.com/v1/schedules/<name>/disable?projectId=prj_...&teamId=team_...` with `Authorization: Bearer $VERCEL_TOKEN` (also `/enable` with optional body `{"until": <ms>}`, `/invoke`) `[D schedules/http-api]`. |
| Everything | `POST /v1/projects/{projectId}/pause` (production returns `503 DEPLOYMENT_PAUSED`). Whether pause also suppresses cron/schedule dispatch is UNVERIFIED. |

"Disable Cron Jobs" does not affect Schedules `[D]`.

```bash
vercel schedules list --json
vercel schedules inspect queue-tick --json
vercel schedules executions list queue-tick --since 1d --json
vercel schedules disable queue-tick
vercel schedules enable queue-tick
vercel schedules invoke queue-tick
# options on every subcommand: -e/--environment <name>, --git-branch <branch>, --namespace <ns>, --json
```

### 2.7 Duration

"The duration limits for Cron jobs are identical to those of Vercel Functions" `[D]`. A cron/schedule hit is an
ordinary function invocation: it uses the route's `maxDuration`, is billed as one, and is not interrupted by a
new deployment. Overlap protection is the application's job (lock row / advisory lock / `FOR UPDATE SKIP LOCKED`).

## 3. Durable background work

### 3.1 What Vercel offers (docs page `background-workers`)

| Option | Status / plans | Use | Retries | Inspectable from our own admin UI |
| --- | --- | --- | --- | --- |
| `after()` / `waitUntil()` | stable, all plans | short work after the response | none, lost at timeout/crash | only what we write to Postgres |
| Legacy Cron Jobs | legacy, all plans | recurring HTTP GET | none | only what we write |
| Schedules | **Beta**, all plans | recurring run; path / private function / queue topic | queue targets only | execution history via `vercel schedules executions list`, HTTP API |
| Vercel Queues | **Beta**, all plans | event-driven jobs, at-least-once | yes (until TTL or `maxDeliveries`) | no table to query; dashboard Observability; state is not in our DB |
| Vercel Workflows | no Beta badge in docs; Hobby and Pro pricing listed | multi-step durable functions, sleeps, hooks | per step (3 retries default) | dashboard Workflows tab, `npx workflow web`, `getRun(runId)`; run data encrypted, not in our DB |
| Daemons | **Public Beta**, all plans | always-on container worker, no inbound traffic, production only | own loop | own code |
| Services | **Beta** | multiple services in one project | | |

GA wording: the docs carry "Beta" labels for Queues, Schedules and Services and "Public Beta" for Daemons, and none
for Workflows. No page states "Workflows is generally available" in so many words: treat GA as UNVERIFIED.

### 3.2 Vercel Workflows (Workflow SDK, `"use workflow"`)

Setup for Next.js `[W getting-started/next][N guides/background-jobs]`:

```bash
npm i workflow
```

```ts
// next.config.ts
import { withWorkflow } from 'workflow/next';
export default withWorkflow(nextConfig);   // adds generated routes under /.well-known/workflow/
```

```ts
// src/workflows/analyze.ts
import { sleep, FatalError } from 'workflow';

export async function analyzeAccount(accountId: string) {
  'use workflow';                       // orchestrator: deterministic, replayed from the event log
  const posts = await fetchPosts(accountId);
  const report = await callXai(posts);
  await sleep('1 hour');                // no compute while sleeping; no maximum
  await saveReport(accountId, report);
}

async function callXai(posts: unknown) {
  'use step';                           // full Node.js; retried 3 times by default (4 attempts)
  // throw new FatalError('bad input') to stop retrying; RetryableError(msg, { retryAfter }) to delay
}
```

```ts
// start from a Route Handler or Server Action
import { start, getRun } from 'workflow/api';
const run = await start(analyzeAccount, [accountId]);   // run.runId
const r = getRun(run.runId);                             // await r.exists (boolean), await r.status
```

- `src/proxy.ts` must not intercept `/.well-known/workflow/*`; the documented matcher is
  `'/((?!_next/static|_next/image|favicon.ico|.well-known/workflow/).*)'` `[N]`. The matcher in
  `NEXT_CONVENTIONS.md` already excludes any path containing a dot, which covers `.well-known` (UNVERIFIED by run).
- Next.js 16.1+ needs the latest `workflow` package `[W]`.
- **Each step is one function invocation and must fit the function duration limit**; run duration and `sleep`
  duration are unlimited `[D workflows/pricing]`. A 180 s xAI call fits one step under the 300 s default. How to
  raise `maxDuration` for the generated step route is UNVERIFIED.
- Runs are **pinned to the deployment that created them**; promote/rollback does not stop or migrate them; cancel
  from the dashboard or CLI `[D]`.
- Region: runs created by the stable 4.x line live in `iad1`; multi-region needs `workflow` `5.0.0-beta.33`+ and
  is locked per run at creation `[D]`. With Supabase outside us-east-1 the orchestration state is still in `iad1`.
- Limits `[D]`: payload 50 MB per step/hook input/output; 2 GB entity storage per run; replay must finish in 240 s;
  25,000 events per run on the default runtime (unlimited with QuickJS: env `WORKFLOW_VM=quickjs`, `workflow`
  5.2.3+); 1,000 run creations per second.
- Pricing `[D workflows/pricing]`: Events $0.02 per 1,000 (Hobby 50,000/month included); Data Written $0.50/GB
  (Hobby 1 GB); Data Retained $0.50/GB-month; plus normal function compute and Queue operations underneath.
  Event estimate: about 3 per run + 3 per step (+ retries) + 2 per sleep + 2 or more per hook.
- Observability: dashboard Workflows tab; `npx workflow web`; `npx workflow inspect runs`. Run data is encrypted;
  team owners or members with the "Workflow Run Data Viewer" permission can read it `[D]`.
- Self-hosted state: "Postgres World" = `@workflow/world-postgres`, env `WORKFLOW_TARGET_WORLD=@workflow/world-postgres`.
  It needs a **long-running worker process** started from `instrumentation.ts` and its execution route is
  unauthenticated by default `[N]`: not a fit for Vercel Functions.

### 3.3 Vercel Queues (Beta)

```ts
// producer
import { send } from '@vercel/queue';
const { messageId } = await send('jobs', { jobId }, { idempotencyKey: jobId, delaySeconds: 0 });
```

```ts
// src/app/api/queues/jobs/route.ts  (consumer, private: no public URL)
import { handleCallback } from '@vercel/queue';
export const POST = handleCallback(
  async (message, metadata) => { await runJob(message.jobId); },   // throw = retry; return = acknowledge
  { retry: (error, metadata) => (metadata.deliveryCount > 5 ? { acknowledge: true } : { afterSeconds: 60 }) },
);
```

```json
{
  "functions": {
    "src/app/api/queues/jobs/route.ts": {
      "maxDuration": 300,
      "experimentalTriggers": [
        { "type": "queue/v2beta", "topic": "jobs", "retryAfterSeconds": 60, "maxDeliveries": 20, "maxConcurrency": 2 }
      ]
    }
  }
}
```

- At-least-once; approximate ordering; no built-in dead-letter queue (use the `retry` callback) `[D]`.
- SDK lease: `visibilityTimeoutSeconds` defaults to 300 and the SDK **re-extends the lease while the handler
  runs**; the raw API default is 60 s with no auto-extend `[D queues/sdk]`.
- Limits `[D queues/pricing]`: TTL 60 s..7 days (default 24 h); delay up to 7 days; message up to 100 MB;
  `send` options `retentionSeconds`, `delaySeconds`, `idempotencyKey` (max 256 chars), `region`.
- Messages are **partitioned by deployment**: a deployment's consumers only get messages published by that
  deployment, and keep being invoked after a promote/rollback until its messages are acknowledged or expire `[D]`.
- A delivery that times out is billed for the function's full `maxDuration` `[D]`.
- Pricing: per API operation (send, receive, delete, visibility change, notify) in 4 KiB units, regional price;
  Hobby first 1,000,000 operations included; idempotency-key sends and max-concurrency pushes count double `[D]`.
- Auth is OIDC; local dev works after `vercel env pull` (`vercel dev` and `next dev`) `[D]`.
- The src-directory prefix in the `functions` key above follows the rule in 1.1 and is UNVERIFIED for this repo.

### 3.4 Self-managed Postgres job queue + per-minute tick + self-invocation

Shape (matches `NEXT_CONVENTIONS.md`): `jobs` table in Supabase; `GET /api/cron/tick` every minute; workers at
`POST /api/worker/run`; both check `Authorization: Bearer <CRON_SECRET>` and export `maxDuration`.

What the platform guarantees and does not:

- A tick can be **missed, duplicated, late (then several arrive in a row), or overlap** a previous tick (2.2, 2.3).
  Claiming must be atomic: `UPDATE ... WHERE id IN (SELECT id FROM jobs WHERE status='queued' AND run_at <= now()
  ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT n) RETURNING *`, plus a `locked_until` lease so jobs from a killed
  invocation are requeued by a later tick.
- A worker invocation dies at `maxDuration` (300 s Hobby, up to 800 s Pro) with no callback. Use `getDeadline()`
  (1.4) and stop claiming when the remaining time is smaller than the longest job.
- `after()` work is not retried and is lost on timeout: the job row, not the function, is the source of truth.
- Per-minute ticks need **Pro** (2.1). On Hobby the best is every 15 minutes (Schedules) or once a day (cron).
- Concurrency = number of live worker invocations. One tick per minute with a 300 s worker gives up to about 5
  overlapping drains without any self-invocation.

Self-invocation (tick or a finishing worker calls `/api/worker/run` to continue or fan out):

```ts
// inside the tick handler, after the bearer check
import { after } from 'next/server';
after(async () => {
  const base = `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;   // public production domain, always set
  await fetch(`${base}/api/worker/run`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    signal: AbortSignal.timeout(10_000),      // worker must answer 202 quickly and do the work in its own after()
  });
});
```

- **Do not target `VERCEL_URL` / `VERCEL_BRANCH_URL`** without a bypass: generated deployment URLs are behind
  Vercel Authentication under Standard Protection (docs: `VERCEL_URL` "cannot be used in conjunction with Standard
  Deployment Protection"). For previews add header `x-vercel-protection-bypass: ${VERCEL_AUTOMATION_BYPASS_SECRET}`
  (4.12) or the Trusted Sources OIDC header.
- `VERCEL_PROJECT_PRODUCTION_URL` routes to whatever deployment is **current**, which can be newer than the caller.
- The caller's invocation stays alive (and billed for memory) while it awaits the fetch: return `202` from the
  worker immediately and continue in the worker's own `after()`.
- Unbounded chains can end in `508 INFINITE_LOOP_DETECTED` ("the application is making an infinite number of
  requests to itself") `[D]`. The detection threshold is not documented (UNVERIFIED). Bound it: only re-invoke when
  the queue is non-empty, cap fan-out per tick, and let the next tick be the fallback instead of chaining forever.
- Each self-call is a billed invocation and counts toward concurrency (`503 FUNCTION_THROTTLED` when exceeded).
- Whether the scheduler's own request passes "All Deployments" protection, and which host a cron/schedule request
  arrives on, is UNVERIFIED: do not derive the base URL from the incoming request.

### 3.5 Comparison for this app

| | Postgres queue + tick | Vercel Queues | Vercel Workflows |
| --- | --- | --- | --- |
| State lives in | our Supabase tables (SQL, RLS, admin UI) | Vercel (opaque) | Vercel (encrypted event log) |
| Admin dashboard can list/retry/cancel jobs | yes, plain SQL | needs a mirror table anyway | needs a mirror table; `getRun(runId)` per run |
| Start latency | up to 1 minute (+ jitter) unless the enqueue path also kicks a worker | push, seconds | push, seconds |
| Retries / backoff | we write them (`attempts`, `run_at`) | built in | built in per step |
| Long single call (xAI 60-180 s) | one worker invocation, `maxDuration` >= 300 | one consumer invocation | one step |
| Work longer than the function limit | split into resumable jobs | split into messages | automatic at step boundaries |
| Deploy/rollback | new code picks up old jobs (keep payloads backward compatible) | old deployment keeps consuming its own messages | runs stay on the creating deployment |
| Plan needed | Pro for per-minute ticks | all plans (Beta) | Hobby/Pro |
| Extra cost | function time only | per operation | per event + storage |
| Lock-in / local dev | none; runs under `next start` | Vercel only (OIDC) | Vercel World, or Postgres World with a worker process |
| Maturity | boring | Beta: API names carry `v2beta`, `experimentalTriggers` | 4.x stable, 5.x beta features |

### 3.6 Recommendation notes

"We lean toward a Postgres queue that an admin dashboard can inspect": nothing found in the current docs argues
against it, with these conditions.

1. **Pro plan** if jobs must start within about a minute. Otherwise kick a worker directly from the enqueue path
   (`after(() => fetch('/api/worker/run'))`) and keep the tick as a safety net.
2. Use a **Schedules `path` target with `"requestMethod": "GET"`** (or a legacy `crons` entry: same handler, same
   `CRON_SECRET` check). Schedules can be disabled by CLI/API without a redeploy, legacy crons cannot. Schedules
   are Beta; switching between the two is a `vercel.json` change only.
3. Make every job **idempotent and resumable**; treat duplicates/misses/overlaps as normal; lease rows with
   `locked_until`; requeue expired leases on each tick; record `attempts`, `last_error`, `started_at`, `finished_at`.
4. Set `maxDuration` explicitly on tick and worker routes (300 works on every plan; 800 needs Pro) and stop
   claiming with `getDeadline()`.
5. Put functions in the Vercel region that equals the Supabase region (1.6) and use the transaction pooler with a
   tiny pool (`SUPABASE_NOTES.md`); call `attachDatabasePool(pool)` if a `pg` pool is used.
6. Keep self-invocation bounded and aimed at the public production domain (3.4).
7. Revisit Workflows if jobs become multi-step with long waits (sleep days, wait for webhooks): it replaces the
   hand-written state machine, at the price of state living outside Postgres. A hybrid is possible: `jobs` table
   as the admin-visible index, one workflow run per job, `run_id` stored on the row.

## 4. REST API and CLI operations

### 4.0 Conventions

```bash
# Set by the operator, never printed. CLI reads these three names automatically.
export VERCEL_TOKEN=...            # access token (section 5)
export VERCEL_ORG_ID=team_...      # team id ("orgId" in .vercel/project.json)
export VERCEL_PROJECT_ID=prj_...   # project id

api() { curl -sS -H "Authorization: Bearer $VERCEL_TOKEN" -H "Content-Type: application/json" "$@"; }
T="teamId=$VERCEL_ORG_ID"
npm install --global vercel@latest
```

- REST base `https://api.vercel.com`. Team selection: `?teamId=team_...` or `?slug=<team-slug>`. Team-scoped and
  project-scoped tokens infer the team (parameter optional); a Full Account token targets the **default team**
  unless `teamId`/`slug` is passed `[D accounts/access-tokens]`.
- Errors: `{"error":{"code":"forbidden","message":"..."}}`. `403` + `"invalidToken": true` = wrong/expired/deleted
  token; `403` + `"missingToken": true` = no/garbled header; `429` = rate limited (`X-RateLimit-Limit`,
  `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`) `[D]`.
- Lists paginate: when `pagination.next` is not null pass it as `until=` `[D]`.
- CLI auth: `--token <t>` / `-t`, or env `VERCEL_TOKEN` (preferred: not visible in process lists). Project
  selection order: `--project <name|id>`, then `VERCEL_PROJECT_ID` (+ `VERCEL_ORG_ID`; setting only one of the two is
  an error), then `.vercel/project.json`. Team: `--scope <slug|id>` `[D cli/global-options]`.
- `--non-interactive` disables prompts and is **the default when the CLI detects an agent**; many commands then print
  JSON on stdout. `--yes` never picks a team: pass `--scope` when the user is in more than one team `[D]`.
- Exit codes: 0 success, 1 operational failure, 2 usage error `[D]`.
- Generic passthrough: `vercel api <endpoint> [-X POST] [-F key=value] [--input body.json] [--paginate] [--raw]
  [--scope team]`; `--generate=curl` prints the request instead of sending it; non-interactive `DELETE` needs
  `--dangerously-skip-permissions` `[D cli/api]`.

### 4.1 User, teams, plan

```bash
api "https://api.vercel.com/v2/user" | jq '.user | {id, username, email, defaultTeamId}'
api "https://api.vercel.com/v2/teams?limit=50" | jq '.teams[] | {id, slug, name}'
api "https://api.vercel.com/v2/teams/$VERCEL_ORG_ID" | jq '{id, slug, name, plan: .billing.plan,
  role: .membership.role, sensitiveEnvironmentVariablePolicy, disjunctiveProductionSecretPolicy,
  defaultDeploymentProtection}'
vercel whoami --json          # {username,email,name,team:{id,slug,name,plan}}
vercel teams list --json
```

- `billing.plan`: `hobby | pro | enterprise`. `membership.role`: `OWNER | MEMBER | DEVELOPER | SECURITY | BILLING |
  VIEWER | VIEWER_FOR_PLUS | CONTRIBUTOR` `[O]`.
- `disjunctiveProductionSecretPolicy` (`on|off|default|null`) = team policy "Separate Production Secret Values"
  (4.7). `sensitiveEnvironmentVariablePolicy` = the deprecated "Enforce Sensitive Environment Variables" `[O][D]`.
- `GET /v2/user` may return a limited user object (`limited: true`: "authentication token missing privileges to
  read the full User data") `[O]`; which token scopes trigger that is UNVERIFIED. `vercel switch` does not accept
  `--token`; use `--scope` per command `[D]`.

### 4.2 List projects

```bash
api "https://api.vercel.com/v10/projects?$T&limit=100" | jq '.projects[] | {id, name, framework, paused}'
api "https://api.vercel.com/v10/projects?$T&search=legiit"
api "https://api.vercel.com/v10/projects?$T&repoUrl=https://github.com/<owner>/<repo>"
vercel project list --json            # also: --query <text>, --paused, --next <cursor>
```

Response is `{projects:[...], pagination}` (or a bare array) `[D][O]`.

### 4.3 Read project settings

```bash
api "https://api.vercel.com/v9/projects/$VERCEL_PROJECT_ID?$T" | jq '{
  id, name, accountId, framework, rootDirectory, nodeVersion, buildCommand, installCommand, outputDirectory,
  cronsEnabledAt: .crons.enabledAt, cronsDisabledAt: .crons.disabledAt, cronDefinitions: .crons.definitions,
  productionAliases: .targets.production.alias, productionUrl: .targets.production.url,
  productionDeploymentId: .targets.production.id, productionReadyState: .targets.production.readyState,
  projectDomains: [.alias[]? | {domain, environment, target, gitBranch, redirect}],
  link: (.link | if . then {type, org, repo, repoId, productionBranch} else null end),
  resourceConfig, serverlessFunctionRegion, ssoProtection, passwordProtection, paused, live,
  autoAssignCustomDomains, autoExposeSystemEnvs }'
vercel project inspect <name>          # human-readable subset
```

- `{idOrName}` accepts the project id or name `[O]`.
- **Do not print the whole project JSON**: `protectionBypass` is an object whose **keys are the bypass secrets**,
  and `env[]` lists variables `[O]`.
- `crons`: `{definitions:[{host,path,schedule,description?,source?}], deploymentId, enabledAt, disabledAt, updatedAt}`.
  `disabledAt != null` = "Disable Cron Jobs" is on `[O]` (interpretation UNVERIFIED on a live project).
- `ssoProtection.deploymentType`: `all_except_custom_domains` (Standard Protection), `all` (All Deployments),
  `prod_deployment_urls_and_all_previews` and `preview` (legacy); `null` = Vercel Authentication off `[O][D]`.
- `?rollbackInfo=true` adds `lastAliasRequest {type: promote|rollback, jobStatus: pending|in-progress|succeeded|
  failed|skipped, fromDeploymentId, toDeploymentId}` `[O]`.
- Domains with verification state: `api "https://api.vercel.com/v9/projects/$VERCEL_PROJECT_ID/domains?$T"`.

### 4.4 Create a project

Without Git:

```bash
api -X POST "https://api.vercel.com/v11/projects?$T" -d '{
  "name": "legiit-social-intelligence",
  "framework": "nextjs",
  "serverlessFunctionRegion": "iad1",
  "resourceConfig": { "fluid": true }
}' | jq '{id, name, accountId}'

vercel project create legiit-social-intelligence --scope <team-slug>
# link a checkout to it (writes .vercel/project.json): vercel link --yes --project <name> --scope <team-slug>
```

With Git (the Vercel GitHub App must already have access to the repo, 4.5):

```bash
api -X POST "https://api.vercel.com/v11/projects?$T" -d '{
  "name": "legiit-social-intelligence",
  "framework": "nextjs",
  "gitRepository": { "type": "github", "repo": "<owner>/<repo>" }
}'
```

- Body (`additionalProperties: false`) `[O]`: `name` (required, max 100), `framework`, `gitRepository {type, repo}`,
  `rootDirectory`, `buildCommand`, `installCommand`, `outputDirectory`, `devCommand`, `commandForIgnoringBuildStep`,
  `environmentVariables [{key, value, target, type?, gitBranch?}]`, `serverlessFunctionRegion`,
  `ssoProtection {deploymentType} | null`, `resourceConfig {fluid, functionDefaultRegions, functionDefaultTimeout,
  functionDefaultMemoryType, ...}`, `previewDeploymentsDisabled`, `oidcTokenConfig`.
- `409` = name already exists; `402` = payment / region limits `[O]`.
- Update: `PATCH /v9/projects/{idOrName}` (same style of keys plus `nodeVersion`, `autoAssignCustomDomains`,
  `ssoProtection`, `trustedSources`, `optionsAllowlist`, `gitForkProtection`, `name`). Delete:
  `DELETE /v9/projects/{idOrName}` or `vercel project delete <name> --confirm-name <name> --scope <team>` `[O][D]`.
- CLI settings: `vercel project update <name> --framework nextjs --root-directory . --node-version 24.x
  --build-command "..." --install-command "..." --fluid-compute --json` `[D]`.
- The docs page for `vercel api` shows `vercel api /v10/projects -X POST -F name=my-project` while the spec has
  `POST /v11/projects` (section 7).

### 4.5 Link a Git repository; GitHub App permission

- At creation: `gitRepository` (4.4). For an existing project: `vercel git connect [https://github.com/<o>/<r>.git]
  --yes` (reads the local `origin` remote when no URL is given; `--project <name>` when not linked),
  `vercel git disconnect --yes`; dashboard Settings > Git `[D cli/git]`.
- **No REST operation to link a repo to an existing project exists in the spec** (`PATCH /v9/projects` has no
  `gitRepository`/`link` key) `[O]`. Whatever endpoint the CLI calls is undocumented: UNVERIFIED.
- Check what the GitHub App can see before linking `[O]`:

```bash
api "https://api.vercel.com/v1/integrations/git-namespaces?provider=github"         # [{id, slug, name, ownerType, installationId, isAccessRestricted, requireReauth}]
api "https://api.vercel.com/v1/integrations/search-repo?provider=github&namespaceId=<id>&query=<repo>&$T"   # {gitAccount, repos:[...]}
```

- Requirements `[D git/vercel-for-github]`:
  - The **Vercel GitHub App** must be installed on the GitHub account/organization and granted the repository
    ("All repositories" or the selected one).
  - Who can connect: personal repo: the repo **owner**; organization repo: an org **owner**, or a member with
    **write/maintain/admin** on the repo.
  - **Hobby teams cannot connect a repository owned by a GitHub organization.**
  - Private repos: commits deploy only when the commit author is a member of the Vercel team (Pro can auto-add
    the author as a paid seat, $20/month, unless manual approval is configured).
  - App repository permissions: Administration RW, Checks RW, Contents RW, Deployments RW, Pull requests RW,
    Issues RW, Metadata R, Webhooks RW, Commit statuses RW, Actions R, Workflows RW; organization Members R;
    account Email addresses R.
- After linking, **every push deploys**: production branch -> production, other branches -> preview. Turn it off
  per repo in `vercel.json` when deploying only from the CLI `[D project-configuration/git-configuration]`:

```json
{ "git": { "deploymentEnabled": false } }
```

  or per branch: `{ "git": { "deploymentEnabled": { "main": true, "dev": false } } }`.
- Read back: `GET /v9/projects/{id}` -> `link {type:"github", org, repo, repoId, productionBranch}` `[O]`.

### 4.6 Non-interactive deploys

Remote build (source is uploaded, Vercel builds with the project's env vars):

```bash
vercel deploy --prod --yes --token "$VERCEL_TOKEN" --scope <team-slug>    # stdout = deployment URL (JSON in agent mode)
vercel deploy --yes > deployment-url.txt 2> deploy-error.txt              # preview
```

Local or CI build, upload only the output `[D cli/deploying-from-cli]`:

```bash
vercel pull --yes --environment=production      # writes .vercel/project.json + .vercel/.env.production.local
vercel build --prod                             # writes .vercel/output (Build Output API)
vercel deploy --prebuilt --prod                 # add --archive=tgz for many files

vercel pull --yes --environment=preview && vercel build && vercel deploy --prebuilt     # preview
```

- With `VERCEL_ORG_ID` + `VERCEL_PROJECT_ID` + `VERCEL_TOKEN` set, no `vercel login` / `vercel link` is needed `[D]`.
- `vercel build` with native dependencies must run on Linux x64 for `--prebuilt` `[D]`.
- `vercel pull` + `vercel build` use the **locally cached** env values. Secret (write-only) variables cannot be read
  back from Vercel (`vercel env pull` writes a placeholder for them) `[D]`. Whether `vercel pull` receives Secret
  values for `vercel build` is UNVERIFIED: if the build needs server secrets (prerendering that calls Supabase),
  prefer the remote build, or check `.vercel/.env.production.local` key names without printing values.
- `vercel deploy` flags `[D cli/deploy]`: `--prod` (= `--environment=production`), `--environment=<custom>`,
  `--prebuilt`, `--skip-domain` (production build that is **not** assigned to production domains; release later
  with `vercel promote`), `--regions <code>`, `--env K=V` (runtime), `--build-env K=V`, `--meta K=V`, `--force`,
  `--with-cache`, `--no-wait`, `--logs`, `--archive=tgz`, `--project <name|id>`, `--yes`.
- **First deployment of a new project is always production**, built with Production env vars, even with
  `--target=preview`; failed first deployments still count; deleted ones do not `[D]`.
- CLI deploys from a checkout without Git metadata lack the branch association needed for branch-specific preview
  env vars/domains. Supply it: `vercel deploy --meta githubDeployment=1 --meta githubCommitRef=<branch>` `[D]`.
- Inspect / wait / list / redeploy:

```bash
vercel inspect <deployment-url-or-id> --wait --timeout 10m       # blocks until READY/ERROR
vercel inspect <deployment-url-or-id> --logs                     # build logs
vercel list <project> --environment production --status READY --json
vercel redeploy <deployment-url-or-id>                           # rebuild with current env vars (a prebuilt original is reused, not rebuilt)
```

REST deployment from Git (no CLI):

```bash
api -X POST "https://api.vercel.com/v13/deployments?$T&skipAutoDetectionConfirmation=1" -d '{
  "name": "legiit-social-intelligence",
  "project": "'"$VERCEL_PROJECT_ID"'",
  "target": "production",
  "gitSource": { "type": "github", "org": "<owner>", "repo": "<repo>", "ref": "main" }
}' | jq '{id, url, readyState}'

api "https://api.vercel.com/v13/deployments/<id-or-url>?$T" | jq '{id, url, readyState, readySubstate, target, aliasAssigned, errorCode, errorMessage}'
api "https://api.vercel.com/v7/deployments?$T&projectId=$VERCEL_PROJECT_ID&target=production&state=READY&limit=5" | jq '.deployments[] | {uid, url, state, created}'
api -X PATCH "https://api.vercel.com/v12/deployments/<id>/cancel?$T"
```

- Body keys `[O]`: `name` (required), `project`, `target` (`"production"` | `"staging"` | omitted = preview),
  `gitSource` (`{type:"github", org, repo, ref, sha?}` or `{type:"github", repoId, ref, sha?}`), `files`
  (`[{file, data, encoding}]` inline or `[{file, sha, size}]` after `POST /v2/files`), `projectSettings
  {framework, buildCommand, installCommand, outputDirectory, rootDirectory, nodeVersion, serverlessFunctionRegion}`,
  `deploymentId` (redeploy of an existing one), `withLatestCommit`, `meta`, `gitMetadata`,
  `customEnvironmentSlugOrId`. Query: `forceNew=1`, `skipAutoDetectionConfirmation=1`.
- `readyState`: `QUEUED -> INITIALIZING -> BUILDING -> READY | ERROR | CANCELED | BLOCKED`; `readySubstate`:
  `STAGED | PROMOTED | ROLLING` `[O]`. The `uid`/`state`/`created` field names in the list response are UNVERIFIED.

### 4.7 Environment variables

Model `[D environment-variables/sensitive-environment-variables]`:

| | Config | Secret |
| --- | --- | --- |
| Read back after saving (dashboard, API, CLI) | yes | **never** (write-only) |
| REST `type` on create | `"encrypted"` or `"plain"` | `"sensitive"` |
| Returned `type` / `visibility` | `encrypted`/`plain`, `visibility: "config"` | `sensitive`/`secret`, `visibility: "secret"` |
| CLI flag | `--no-sensitive` or `--type config` | `--sensitive` or `--type secret` |
| CLI default | Development | **Production, Preview, custom environments** |
| Change type | Config -> Secret in place (`vercel env update --type secret`) | Secret -> Config: remove and re-add |

- Legacy "Sensitive" = Secret. Secrets are now allowed in Development. `NEXT_PUBLIC_*` names are stored as Config.
- Values are applied at deployment creation: **changing a variable affects only new deployments** (redeploy).
- Build logs redact Secret values of 32+ characters.
- Team policy: the legacy **Enforce Sensitive Environment Variables** is deprecated; its replacement is the
  optional **Separate Production Secret Values** (Team Settings > Security, owner only): when on, a Secret's
  Production value must differ from its Preview/Development/custom values, and one entry cannot target Production
  together with another environment `[D]`. Read it with 4.1 (`disjunctiveProductionSecretPolicy`).
- `decrypt=true`: the query parameter on the list endpoint is marked **deprecated** in the spec. Readable values
  come from `GET /v1/projects/{idOrName}/env/{id}` ("Retrieve the decrypted value") for Config variables. Secret
  values are not returned by any endpoint `[O][D]`. Whether `decrypt=true` still decrypts `encrypted` entries in
  the list call is UNVERIFIED.

REST:

```bash
# create or overwrite (upsert). type: plain | encrypted | sensitive | system ; target: production | preview | development
api -X POST "https://api.vercel.com/v10/projects/$VERCEL_PROJECT_ID/env?$T&upsert=true" -d '{
  "key": "XAI_API_KEY", "value": "<value>", "type": "sensitive", "target": ["production"],
  "comment": "xAI key, production"
}'
# several at once: send a JSON array of the same objects. Preview for one branch: add "gitBranch": "feature-x" with target ["preview"].

api "https://api.vercel.com/v10/projects/$VERCEL_PROJECT_ID/env?$T" \
  | jq '.envs[] | {id, key, type, visibility, target, gitBranch}'          # never print .value
api "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/env/<envId>?$T"   # Config only: includes the value
api -X PATCH  "https://api.vercel.com/v9/projects/$VERCEL_PROJECT_ID/env/<envId>?$T" -d '{"value":"<new>","target":["production","preview"]}'
api -X DELETE "https://api.vercel.com/v9/projects/$VERCEL_PROJECT_ID/env/<envId>?$T"
api -X DELETE "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/env?$T" -d '{"ids":["<envId1>","<envId2>"]}'   # {deleted, ids}
```

- Create body: `key`, `value`, `type` required, plus `target` **or** `customEnvironmentIds`; optional `gitBranch`
  (max 250, preview only), `comment` (max 500) `[O]`. The docs' cURL example also sends `"visibility": "secret"`
  (or `"config"`), which is not in the spec's request schema (section 7).
- Without `upsert=true` an existing key+target returns `403` "cannot be created because it already exists" `[O]`.
- Limits: 1000 variables per environment, 64 KB total; name: letters, digits, `_`; reserved names include `TZ`,
  `PATH`, `HOME`, `AWS_*` runtime names `[D]`.

CLI (all non-interactive) `[D cli/env]`:

```bash
vercel env list --environment production
printf '%s' "$VALUE" | vercel env add XAI_API_KEY --environment production                 # Secret by default
vercel env add NEXT_PUBLIC_SITE_URL --environment production --value "https://example.com" --no-sensitive --yes
vercel env add SUPABASE_URL --environment production,preview --value "https://x.supabase.co" --type config --yes
vercel env add FEATURE_X --environment preview --git-branch feature-x --value "1" --type config --yes
vercel env add XAI_API_KEY --environment production --force --yes < value.txt              # overwrite existing
vercel env update XAI_API_KEY --environment production --yes < value.txt
vercel env remove XAI_API_KEY --environment production --confirm-name XAI_API_KEY
vercel env pull .env.vercel.local --environment=preview --git-branch=feature-x --yes       # Secrets come back as placeholders
vercel env run -e preview -- npm test                                                      # run a command with that environment's variables
vercel environments list
```

- `vercel env remove --yes` is deprecated; **agents cannot approve removals with `--yes`** and must pass
  `--confirm-name <NAME>` "after a person approves" `[D]`.
- `vercel env pull` merges into an existing file: local-only keys are kept, Secret keys keep the local value or get
  a placeholder, `VERCEL_OIDC_TOKEN` is always refreshed `[D]`. Do not point it at `.env.local` if that file holds
  hand-maintained values you cannot afford to have rewritten.
- Useful system variables at build and runtime `[D]`: `VERCEL=1`, `VERCEL_ENV` (`production|preview|development`),
  `VERCEL_TARGET_ENV`, `VERCEL_URL`, `VERCEL_BRANCH_URL`, `VERCEL_PROJECT_PRODUCTION_URL` (all without scheme),
  `VERCEL_REGION`, `VERCEL_DEPLOYMENT_ID`, `VERCEL_PROJECT_ID`, `VERCEL_GIT_COMMIT_SHA`, `VERCEL_GIT_COMMIT_REF`,
  `VERCEL_AUTOMATION_BYPASS_SECRET` (when a bypass secret exists). `VERCEL_OIDC_TOKEN` is build-time only; at runtime
  the token arrives in the `x-vercel-oidc-token` request header.

### 4.8 Domains and aliases

Generated URLs `[D deployments/generated-urls]`: per deployment `<project>-<hash>-<scope>.vercel.app` (this is
what `vercel deploy` prints); per branch `<project>-git-<branch>-<scope>.vercel.app`; per author (team CLI
deploys) `<project>-<author>-<scope>.vercel.app`; production `<project>-<scope>.vercel.app`. Labels longer than 63
characters are truncated. `.vercel.app` names "are allocated on a first-come, first-served basis and cannot be
reserved". Whether a new project also gets the bare `<project>.vercel.app` is not stated on that page
(UNVERIFIED; read the real list from `GET /v9/projects/{id}/domains`).

Two different objects:

- **Project domain** (Settings > Domains): follows the project; each new production deployment is assigned to it
  automatically (unless `autoAssignCustomDomains` is false or a rollback is active).
- **Alias**: one hostname pointing at one specific deployment. An alias set by hand does not move on later deploys.

Moving `<name>.vercel.app` from project A to project B (same team). The docs describe this flow for "domains"
and show a `.vercel.app` name only in the alias API example and in alias troubleshooting; treating a
`.vercel.app` name exactly like a custom domain is **UNVERIFIED** until tried.

```bash
# 1. Where is it now?
api "https://api.vercel.com/v4/aliases/<name>.vercel.app?$T" | jq '{alias, deploymentId, projectId}'
api "https://api.vercel.com/v9/projects/<projectA>/domains?$T" | jq '.domains[] | {name, verified, gitBranch, redirect}'

# 2a. Preferred, atomic: move the project domain A -> B (no remove + add gap)
api -X POST "https://api.vercel.com/v1/projects/<projectA>/domains/<name>.vercel.app/move?$T" \
  -d '{"projectId":"<prj_B>"}'                       # optional: gitBranch, redirect, redirectStatusCode

# 2b. CLI equivalent: add to B and take it from A
vercel domains add <name>.vercel.app <projectB> --force --scope <team-slug>

# 2c. Or add to B through REST (409 if still assigned to A: "already assigned to another Vercel project")
api -X POST "https://api.vercel.com/v10/projects/<projectB>/domains?$T" -d '{"name":"<name>.vercel.app"}'

# 3. Point the hostname at one specific deployment right now (alias, independent of project domains)
vercel alias set <deployment-url> <name>.vercel.app --scope <team-slug>          # no https:// on either argument
api -X POST "https://api.vercel.com/v2/deployments/<deploymentId>/aliases?$T" -d '{"alias":"<name>.vercel.app","redirect":null}'
#   -> {alias, created, oldDeploymentId, uid}; "If the desired alias is already assigned to another deployment,
#      then it will be removed from the old deployment and assigned to the new one."
```

- Docs for same-team moves `[D domains/working-with-domains/transfer-your-domain]`: "add it to the destination project and confirm the
  move. You do not need to remove it from the original project first. Deleting the domain before reassigning it
  can interrupt traffic." Dashboard: destination project > Settings > Domains > add > **Move Domain**. "For
  automated workflows, use the Move a project domain API instead of separate remove and add requests."
- Alias conflicts `[D cli/alias]`: `The chosen alias <xyz>.vercel.app is already in use.` /
  `To move the domain, remove existing aliases associated with <domain>.` Fix inside the owning team:
  `vercel alias list --scope <team> --limit 100` then `vercel alias remove <name>.vercel.app --scope <team> --yes`,
  and retry. **A `.vercel.app` name owned by another team cannot be claimed** ("You can't claim another team's
  `vercel.app` alias through DNS verification"): choose another name or contact support.
- A released `.vercel.app` name can be taken by anyone (first come, first served): prefer the move API over
  remove-then-add.
- `vercel alias` "is not the recommended way to promote production deployments": use `vercel deploy --prod
  --skip-domain` + `vercel promote`, or `vercel rollback` `[D]`.
- Other operations `[O][D]`:

```bash
api "https://api.vercel.com/v2/deployments/<deploymentId>/aliases?$T"                     # aliases of a deployment
api "https://api.vercel.com/v4/aliases?$T&projectId=$VERCEL_PROJECT_ID&limit=100"         # all aliases
api -X DELETE "https://api.vercel.com/v2/aliases/<aliasId-or-alias>?$T"                    # {"status":"SUCCESS"}
api -X DELETE "https://api.vercel.com/v9/projects/<project>/domains/<domain>?$T"
api -X PATCH  "https://api.vercel.com/v9/projects/<project>/domains/<domain>?$T" -d '{"gitBranch":null,"redirect":null}'
vercel alias list --limit 100 ; vercel domains list ; vercel domains inspect <domain>
```

Custom domain:

```bash
vercel domains add app.example.com <project> --scope <team-slug>
api -X POST "https://api.vercel.com/v10/projects/$VERCEL_PROJECT_ID/domains?$T" -d '{"name":"app.example.com"}'
#   -> {name, apexName, projectId, verified, verification:[{type,domain,value,reason}]}
api "https://api.vercel.com/v6/domains/app.example.com/config?$T&projectIdOrName=$VERCEL_PROJECT_ID"   # {configuredBy, misconfigured, recommendedIPv4, recommendedCNAME, acceptedChallenges}
api -X POST "https://api.vercel.com/v9/projects/$VERCEL_PROJECT_ID/domains/app.example.com/verify?$T"
vercel domains verify app.example.com --project <project> --json
```

- A domain first added in another team needs a TXT verification challenge (`verified: false` + `verification[]`),
  then the verify call `[O][D]`. DNS record values come from the config endpoint / `vercel domains inspect`; do not
  hardcode them from memory.
- `vercel domains move <domain> <team-slug>` moves ownership **between teams**, not between projects `[D]`.
- Hobby: 50 domains per project `[D limits]`.
- Renaming a project (`vercel project rename <old> <new>`): effect on its `.vercel.app` domains is UNVERIFIED.

### 4.9 Pause / unpause a project

```bash
api -X POST "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/pause?$T"       # no body
api -X POST "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/unpause?$T"
api "https://api.vercel.com/v9/projects/$VERCEL_PROJECT_ID?$T" | jq '{paused, live}'
vercel project list --paused
vercel project resume <project> --json         # single project: no confirmation
```

- Paused: the production deployment answers `503 DEPLOYMENT_PAUSED`; no redeploy needed after resume, service
  returns "within a few minutes" `[D]`.
- `vercel project pause <project>` **always asks to type the project name; there is no flag to skip it**: use the
  REST call for automation `[D cli/project]`.
- Path parameter is the project **id** per the docs (`400` if the project does not exist) `[D][O]`.
- Roles: Owner, Member, or Project Administrator `[D]`.
- A Hobby team that exceeds its included usage can be set to paused (all deployments); Pro teams can pause
  projects automatically through Spend Management budgets `[D]`.
- UNVERIFIED: whether preview deployments keep serving while paused, and whether crons/schedules still fire.

### 4.10 Promote, rollback, instant rollback

```bash
# staged production release
vercel deploy --prod --skip-domain > url.txt        # production build, not yet on production domains
vercel promote "$(cat url.txt)" --timeout 5m        # assign production domains (no rebuild for a production build)
vercel promote status [project]

# instant rollback (no rebuild; previous production deployment's build output)
vercel rollback <deployment-url-or-id> --timeout 5m
vercel rollback status [project]
vercel promote <newer-deployment-url-or-id>         # undo a rollback
```

REST `[O]`:

```bash
api -X POST "https://api.vercel.com/v10/projects/$VERCEL_PROJECT_ID/promote/<deploymentId>?$T"                 # 201/202; 409 if a job is running
api "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/promote/aliases?$T&failedOnly=true"
api -X POST "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/rollback/<deploymentId>?$T&description=why" # 201; 409 while another job runs
api "https://api.vercel.com/v9/projects/$VERCEL_PROJECT_ID?$T&rollbackInfo=true" | jq '.lastAliasRequest'      # {type, jobStatus, fromDeploymentId, toDeploymentId}
api "https://api.vercel.com/v7/deployments?$T&projectId=$VERCEL_PROJECT_ID&target=production&rollbackCandidate=true&limit=10"
```

- REST promote accepts only deployments built with `target: "production"` (else `422`). The CLI can promote a
  **preview** deployment, but that triggers a **full rebuild** with production env vars, asks for confirmation
  (`--yes`), ignores `--timeout`, and returns before the build ends (wait with `vercel inspect <url> --wait`) `[D]`.
- Rollback targets must have served production before. **Hobby: only the immediately previous production
  deployment**; Pro/Enterprise: any eligible one within deployment retention `[D]`.
- After a rollback, **auto-assignment of production domains is turned off**: new production deployments do not
  go live until you run `vercel promote` (or re-enable it; REST field `autoAssignCustomDomains`) `[D]`.
- One promote/rollback job per project at a time (a job is considered stale after 3 minutes) `[D]`.
- Rollback does **not** change environment variables of the old deployment (they are baked in at its build), but
  it restores that deployment's legacy cron definitions, its `CRON_SECRET` copy and its static schedules `[D]`.
- Queue messages and workflow runs created by the rolled-back deployment keep running on it (3.2, 3.3).

### 4.11 Logs

```bash
# runtime logs (CLI >= 64). Default: last 30 minutes, 100 records. Max --limit 10000. No live streaming.
vercel logs --project <project> --environment production --since 1h --limit 500
vercel logs runtime --deployment <dpl_id-or-url> --query 'level:error AND timeout' --since 2h --json \
  | jq 'select(.type == "log") | .data'
vercel logs requests --environment production --query 'httpStatus >= 500' --since 1h --json      # CDN request records
vercel logs --query 'requestId:"<id>"' --since 6h

# build logs / deployment events
vercel inspect <deployment-url-or-id> --logs
vercel deploy --prod --logs
```

- `--json` prints JSON Lines: `{"type":"log"|"request","data":{...}}` and a final `summary` line
  (`recordsReturned`, `timeRange`, `pagination {hasMore,next}`); `--non-interactive` implies `--json`;
  `--follow` is deprecated and returns query results instead of streaming `[D cli/logs]`.
- Query language: `field:value`, `field:(a OR b)`, `field:*text*`, `AND`/`OR`/`NOT`, numeric comparisons on
  request records; bare words search the message; list fields with `vercel logs runtime --help` `[D]`.
- Retention: Hobby 1 hour, Pro 1 day, Enterprise 3 days (Observability Plus 30 days). Per request: 256 lines,
  256 KB per line, 1 MB total; cron hits that end in a redirect or cached response are not logged `[D]`.

REST `[O]`:

```bash
# runtime logs of one deployment (response is a stream of JSON objects; -N disables curl buffering)
curl -sS -N -H "Authorization: Bearer $VERCEL_TOKEN" \
  "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/deployments/<deploymentId>/runtime-logs?$T"
#   fields: level (debug|info|warning|error|fatal|trace), message, messageTruncated, requestMethod, requestPath,
#           responseStatusCode, source (serverless|edge-function|edge-middleware|request|delimiter), timestampInMs,
#           rowId, domain

# build logs / deployment events
api "https://api.vercel.com/v3/deployments/<id-or-url>/events?$T&builds=1&limit=-1"
api "https://api.vercel.com/v3/deployments/<id-or-url>/events?$T&builds=1&follow=1"      # keeps the connection open
```

No REST operation for the CLI's filtered log query (`--query`, `--since`) exists in the spec; only the two above
and log drains. How long the runtime-logs stream stays open is UNVERIFIED.

### 4.12 Deployment protection (testing preview URLs headlessly and server-to-server)

Defaults and scope `[D deployment-protection]`:

- New projects: **Standard Protection** with **Vercel Authentication** (unless the team default differs; see
  `defaultDeploymentProtection` in 4.1). Vercel Authentication is available on all plans.
- Standard Protection (`ssoProtection.deploymentType = "all_except_custom_domains"`) protects every URL except
  production domains. "Production domains include custom domains such as `example.com` and the `.vercel.app`
  domains assigned to production." Protected: preview URLs, branch URLs, **and the generated per-deployment URL of
  a production deployment** (the URL `vercel deploy --prod` prints).
- All Deployments (`"all"`) also protects production domains.
- Unauthenticated automated requests "receive a login page or a `401` response"; browsers get a Vercel login
  redirect. Requests are gated before Routing Middleware (`proxy.ts`) runs.
- Password Protection: Pro add-on $20/month per project. Trusted IPs: Enterprise.

Protection Bypass for Automation (all plans; needs team Member role or Project Administrator) `[D]`:

```bash
# create a secret (CLI or REST). The secret is a credential: do not print it in logs.
vercel project protection enable <project> --protection-bypass --json
api -X PATCH "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/protection-bypass?$T" \
  -d '{"generate":{"note":"playwright"}}' | jq '.protectionBypass | keys | length'
# rotate / revoke
api -X PATCH "https://api.vercel.com/v1/projects/$VERCEL_PROJECT_ID/protection-bypass?$T" \
  -d '{"revoke":{"secret":"<old-secret>","regenerate":true}}' > /dev/null
vercel project protection disable <project> --protection-bypass --protection-bypass-secret <secret>
```

- PATCH body (`additionalProperties: false`) `[O]`: `{"generate":{"secret"?: "<exactly 32 chars [a-zA-Z0-9]>",
  "note"?: "..."}}` | `{"revoke":{"secret":"...","regenerate":true|false}}` | `{"update":{"secret":"...",
  "isEnvVar"?: bool, "note"?: "..."}}`. Response: `{"protectionBypass": {"<secret>": {...}}}` (keys are secrets).
- Use: header **or** query parameter `x-vercel-protection-bypass: <secret>`. For browsers add
  `x-vercel-set-bypass-cookie: true` on the first request so later navigations carry a cookie (`samesitenone`
  when the page is inside an iframe).
- Several secrets per project are allowed; one of them is exposed to deployments as
  `VERCEL_AUTOMATION_BYPASS_SECRET` (value fixed at build: after regenerating, redeploy; old deployments keep
  the old value and it stops working there).
- The bypass also skips Firewall system mitigations and bot protection, but not active DDoS blocks.

```bash
# server-to-server / smoke test
curl -sS -H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET" "https://<deployment>.vercel.app/api/health"
# webhook senders that cannot set headers
#   https://<deployment>.vercel.app/api/hook?x-vercel-protection-bypass=<secret>
# CLI helper (CLI >= 48.8): adds the header itself; secret from --protection-bypass, then
# VERCEL_AUTOMATION_BYPASS_SECRET, then the project's existing secret (or a new one)
vercel curl /api/health --deployment <deployment-url> --yes
```

```ts
// playwright.config.ts
import { defineConfig } from '@playwright/test';
export default defineConfig({
  use: {
    baseURL: process.env.PREVIEW_URL,                      // https://<project>-<hash>-<scope>.vercel.app
    extraHTTPHeaders: {
      'x-vercel-protection-bypass': process.env.VERCEL_AUTOMATION_BYPASS_SECRET!,
      'x-vercel-set-bypass-cookie': 'true',
    },
  },
});
```

Other ways through `[D]`:

- **Trusted Sources** (all plans): header `x-vercel-trusted-oidc-idp-token: <OIDC token>`. By default the project
  may call **its own deployments in the same environment** (production to production, preview to preview;
  development to preview for the CLI). In a function: `import { getVercelOidcToken } from '@vercel/oidc'`.
  External issuers (GitHub Actions `https://token.actions.githubusercontent.com`) are configured with
  `PATCH /v9/projects/{id}` `trustedSources.oidcProviders` (the call replaces the whole map: read first).
- Deployment Protection Exceptions (make one preview domain public), Shareable Links (per deployment/branch URL),
  OPTIONS Allowlist (`optionsAllowlist.paths` for CORS preflight).
- Turn Vercel Authentication off: `PATCH /v9/projects/{id} {"ssoProtection": null}`; Standard Protection:
  `{"ssoProtection":{"deploymentType":"all_except_custom_domains"}}`; CLI `vercel project protection
  enable|disable <project> --sso` `[O][D]`.
- Same-app server-side fetches of protected URLs: use relative URLs in the browser; on the server use the incoming
  request's origin and forward the `cookie` header `[D]`.

## 5. Access token

- Create at **`https://vercel.com/account/tokens`** (Account Settings > Tokens; one docs page writes the same page
  as `https://vercel.com/account/settings/tokens`). The dashboard scope selector must show the **personal
  account**, not a team `[D accounts/access-tokens]`.
- Steps: 1) name; 2) **Scope**: `Full Account`, or pick a team, then `All Projects` (= team-scoped token) or one
  project (= project-scoped token); 3) choose an **expiration**; 4) **Create**; 5) copy the value, shown once.
  Personal access tokens start with `vcp_`.

| Scope | Can do | Cannot do |
| --- | --- | --- |
| Full Account | personal account + every team the user is in; needs `?teamId=` for team resources (else default team) | |
| Team (`All Projects`) | read/write all of that team's resources and projects; team inferred, `teamId` optional | other teams |
| Project | read/write that one project | other projects, team-level and user-level resources, minting tokens |

- For this work (create/inspect projects, env vars, domains, pause, protection) use a **team-scoped** token. A
  project-scoped token is enough for deploy + env + logs of an existing project (not verified per endpoint).
- Some teams require 2FA or SAML before a token can be scoped to them `[D]`.
- **Expiry options: the docs only say "Choose an expiration".** The list of choices is UNVERIFIED (older
  knowledge: 1 day, 7 days, 30 days, 60 days, 90 days, 180 days, 1 year, no expiration). A never-expiring token is
  possible and is reported by the team Security page as a High finding ("Personal access tokens that never
  expire") `[D]`. An expired or deleted token fails with `403` + `"invalidToken": true`.
- Variable names: the CLI reads **`VERCEL_TOKEN`** (plus `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`). REST docs examples use
  `VERCEL_TOKEN` or `VERCEL_ACCESS_TOKEN`; any name works for curl.

```bash
read -s VERCEL_TOKEN && export VERCEL_TOKEN        # paste without echo; never commit, never print
api "https://api.vercel.com/v5/user/tokens/current" | jq '.token | {name, kind, prefix, suffix, expiresAt, scopes}'
#   scopes[]: {type:"user"} = Full Account, {type:"team", teamId} = team; expiresAt in ms (absent = no expiry)
```

- Programmatic creation `[O][D]`: `POST /v3/user/tokens {"name":"ci","expiresAt":<ms>,"projectId":"prj_..."?}` ->
  `{token:{id,...}, bearerToken}` (value returned once). `vercel tokens create "name" [--project prj_id]`,
  `vercel tokens list --json`, `vercel tokens revoke tok_id --yes`. Rules: a Full Account token is required to
  create a Full Account token (CLI or API) or a team-scoped token (API); a team-scoped token can only mint
  project-scoped tokens for its team; a project-scoped token cannot mint tokens; a `vercel login` session cannot
  create tokens. Revoke: `DELETE /v3/user/tokens/{tokenId}`.
- Token metadata carries `leakedAt` / `leakedUrl`: Vercel marks tokens found in public places `[O]`.

## 6. Long outbound requests (api.x.ai 60-180 s), streaming, timeouts

### 6.1 Limits that apply

| Hop | Limit | Source |
| --- | --- | --- |
| Function (Node.js runtime) total time | `maxDuration`: default 300 s; max 300 Hobby / 800 Pro / 1800 Beta | `[D]` |
| Function must start responding within N s | **none documented for the Node.js runtime** | `[D]`, absence |
| Edge runtime (not used here) | must begin responding within 25 s; may stream up to 300 s | `[D]` |
| Routing Middleware (`src/proxy.ts`) | `504 MIDDLEWARE_INVOCATION_TIMEOUT` when it runs too long or "doesn't send a response chunk for a certain amount of time"; number for Node.js middleware UNVERIFIED | `[D]` |
| Browser <-> Vercel over HTTP/2 | Vercel sends connection-level `PING` frames while the response is idle | `[D]` |
| Browser <-> Vercel over HTTP/1.1, or any proxy in between | "may still close idle connections ... stream progress or heartbeat data while work is running" | `[D]` |
| Rewrites / proxied requests to an **external** origin | 120 s, then `502 ROUTER_EXTERNAL_TARGET_ERROR` | `[D]` |
| Non-streamed response size | 4.5 MB | `[D]` |

A 180 s xAI call therefore fits inside one invocation on every plan (default 300 s), but only with margin for
one attempt: 2 x 180 s does not fit in 300 s. Retries belong to the job queue, not to an in-request loop.

### 6.2 Outbound call from the function

```ts
// one attempt, hard deadline shorter than the function's own
const res = await fetch('https://api.x.ai/v1/...', {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.XAI_API_KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(240_000),          // keep below maxDuration minus bookkeeping time
});
if (!res.ok) throw new Error(`xAI ${res.status}`);  // on Node 26 + HTTP/2 res.statusText is ''
```

- Node.js 26 `fetch` negotiates **HTTP/2**; `response.statusText` is empty. Set `VERCEL_FETCH_DISABLE_H2=1`
  (+ redeploy) to keep HTTP/1.1; a custom undici dispatcher (`setGlobalDispatcher` or `dispatcher:`) takes
  precedence; builds are unaffected `[D]`.
- The docs recommend an explicit timeout on every external call (`AbortSignal.timeout`) and a retry for
  `ECONNRESET` (shows up as `TypeError: fetch failed` with `error.cause.code === 'ECONNRESET'`), "only retry
  requests that are safe to repeat" `[D functions/troubleshooting]`. An LLM completion is not safe to repeat
  blindly (it is billed again): record the attempt on the job row first.
- Node's own fetch (undici) defaults of 300 s for headers and 300 s between body chunks are older knowledge, not in
  Vercel docs and UNVERIFIED for Node 26. A non-streaming 180 s response sits under that, a 300+ s one would not.
  Asking xAI for a streamed response makes headers arrive early and keeps bytes flowing.
- Egress IPs are dynamic. Fixed IPs need Static IPs ($100/month per project, Pro) or Secure Compute `[D]`.
- Debugging: env `NODE_DEBUG=fetch,net` on Preview logs network activity **including authorization headers**:
  never in production `[D]`. `vercel logs --environment production --query "ECONNRESET" --since 1h`.
- The wait is I/O: billed as provisioned memory + one invocation, almost no Active CPU (1.2).

### 6.3 Browser waiting on a slow Route Handler

Preferred (already the pattern in `NEXT_CONVENTIONS.md`): `POST` enqueues and answers `202 {jobId}` in
milliseconds; the browser polls `GET /api/.../jobs/{id}` or subscribes to Supabase Realtime. No long-lived
browser request, no dependence on idle-connection behaviour, survives reloads.

If one request must stay open, stream so bytes keep flowing and the 4.5 MB cap does not apply:

```ts
// src/app/api/app/analyze/route.ts
export const maxDuration = 300;

export async function POST(request: Request) {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const beat = setInterval(() => controller.enqueue(enc.encode(': keep-alive\n\n')), 15_000);
      try {
        const result = await callXai(await request.json());          // 60-180 s
        controller.enqueue(enc.encode(`data: ${JSON.stringify(result)}\n\n`));
      } catch (e) {
        controller.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify({ message: String(e) })}\n\n`));
      } finally {
        clearInterval(beat);
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform' },
  });
}
```

- Streaming time counts toward `maxDuration` `[D]`. The 15 s heartbeat interval is a choice, not a documented value.
- Once the first byte is sent the status code is fixed at 200: report failures inside the stream.
- The stream pattern above is standard Web API code and is UNVERIFIED on Vercel for this app (not deployed).
- If the client disconnects the function keeps running unless `supportsCancellation` is enabled (1.4).
- Keep slow work out of `src/proxy.ts`; `/api/*` is already outside its matcher.

## 7. Contradictions inside the current docs

| Topic | Statement A | Statement B |
| --- | --- | --- |
| Pro function regions | region page: "Pro: 5 regions" | Fluid page: multi-region "Up to 3" |
| Create project endpoint | OpenAPI: `POST /v11/projects` | `vercel api` page example: `vercel api /v10/projects -X POST` |
| Project default timeout | docs: max 800 s (Pro) | OpenAPI `resourceConfig.functionDefaultTimeout` maximum `900` |
| Env var `visibility` on create | docs cURL sends `"visibility": "secret"\|"config"` | not in the OpenAPI request schema (only `type`) |
| `schedules` key | documented on the Schedules pages | absent from the property list of the `vercel.json` reference page |
| `src/` function globs | text: prefix routes with `/src/` | example key: `"src/api/*.js"` (no leading slash) |
| Token page URL | `https://vercel.com/account/tokens` (most pages) | `https://vercel.com/account/settings/tokens` (one page) |
| Token variable name | CLI + CI docs: `VERCEL_TOKEN` | REST examples: `VERCEL_ACCESS_TOKEN` |
| `vercel api` auth | "handles authentication automatically using your CLI session" | global options list includes `--token` |
| Default request body limit | 4.5 MB | 20 MiB opt-in Beta (`VERCEL_SUPPORT_LARGE_REQUEST_BODY=1`) |

## 8. UNVERIFIED (not in current docs, or needs a real account)

1. Everything end-to-end: no command or request in this file was run against Vercel.
2. Access-token **expiration choices** in the dashboard dropdown.
3. Moving a **`<name>.vercel.app`** project domain between projects with the move API / `--force` (documented for
   "domains"; `.vercel.app` not named explicitly), whether a new project gets the bare `<project>.vercel.app`, and
   what a project rename does to it.
4. A **REST endpoint to link a Git repo to an existing project** (none in the spec; CLI `vercel git connect` exists).
5. **Disabling legacy cron jobs through API/CLI** (none found), and whether **pausing a project** stops
   cron/schedule dispatch and preview traffic.
6. Whether cron/schedule requests pass **All Deployments** protection, and which host they arrive on.
7. Per-plan **function concurrency numbers** (page `/docs/functions/concurrency-scaling` not retrievable: bot challenge).
8. Behaviour on **client disconnect without** `supportsCancellation` (implied to keep running).
9. Any idle timeout for a **non-streaming Node.js function response** beyond the documented HTTP/2 PING note; the
   Node.js Routing Middleware time limit.
10. **undici/Node 26 fetch default timeouts**.
11. Whether **`vercel pull` / `vercel build`** receive Secret env values for prebuilt deploys.
12. Whether `decrypt=true` still returns values for `encrypted` variables in the list endpoint.
13. The exact `vercel.json` `functions` glob for this repo's `src/app/api/**` routes; how to set `maxDuration` for
    Workflow SDK generated routes.
14. Threshold of `508 INFINITE_LOOP_DETECTED` for self-invocation chains.
15. An explicit "generally available" statement for Vercel Workflows (no Beta badge, pricing published).
16. A Hobby "non-commercial use only" rule: not present in the fetched docs bundle (fair-use lists are empty in
    the markdown export); older knowledge says Hobby is for personal, non-commercial use.
17. Field names of the deployments list response (`uid`, `state`, `created`), and which token scopes return the
    limited `/v2/user` object.
18. Exact Pro multi-region count (3 or 5).

## 9. Source pages

Append `.md` to fetch the markdown: `https://vercel.com/docs/<path>.md`.

- Functions: `functions/configuring-functions/duration`, `.../memory`, `.../region`, `.../concurrency`,
  `functions/limitations`, `functions/usage-and-pricing`, `functions/streaming-functions`,
  `functions/functions-api-reference` (cancellation), `functions/functions-api-reference/vercel-functions-package`,
  `functions/runtimes/node-js/node-js-versions`, `functions/runtimes/node-js/advanced-node-configuration` (HTTP/2
  fetch), `functions/troubleshooting` (ECONNRESET), `fluid-compute`, `regions`, `limits`, `routing-middleware`,
  `errors/<CODE>`.
- Cron / Schedules: `schedules/cron-jobs`, `schedules/cron-jobs/manage-cron-jobs`,
  `schedules/cron-jobs/usage-and-pricing` (in-page links still use the short form `/docs/cron-jobs/...`), `schedules`,
  `schedules/configuration`, `schedules/concepts`, `schedules/handle-runs`, `schedules/manage`, `schedules/limits`,
  `schedules/http-api`, `schedules/migrate-from-cron-jobs`, `schedules/workflows`, `cli/schedules`, `cli/crons`.
- Background work: `background-workers`, `workflows`, `workflows/concepts`, `workflows/pricing`, `queues`,
  `queues/concepts`, `queues/sdk`, `queues/pricing`, `daemons`, `services`; `https://workflow-sdk.dev/docs/getting-started/next.md`.
- Config: `project-configuration/vercel-json`, `project-configuration/git-configuration`, `project-configuration/vercel-ts`.
- CLI: `cli/global-options`, `cli/deploy`, `cli/deploying-from-cli`, `cli/pull`, `cli/build`, `cli/env`, `cli/project`,
  `cli/git`, `cli/link`, `cli/alias`, `cli/domains`, `cli/promote`, `cli/rollback`, `cli/logs`, `cli/inspect`,
  `cli/list`, `cli/redeploy`, `cli/curl`, `cli/api`, `cli/tokens`, `cli/whoami`, `cli/teams`.
- REST: `rest-api`, `rest-api/errors`, `rest-api/<group>/<operation>` (for example
  `rest-api/projects/pause-a-project`), spec `https://vercel.com/openapi.json`.
- Env vars: `environment-variables`, `.../sensitive-environment-variables`, `.../system-environment-variables`,
  `.../managing-environment-variables`, `.../rotating-secrets`, `.../manage-across-environments`.
- Protection: `deployment-protection`, `.../methods-to-protect-deployments/vercel-authentication`,
  `.../methods-to-protect-deployments/password-protection` (definition of "production domains"),
  `.../methods-to-bypass-deployment-protection/protection-bypass-automation`, `.../trusted-sources`,
  `deployment-protection/automated-agent-access`.
- Deployments / domains / Git: `deployments/generated-urls`, `deployments/environments`,
  `deployments/promoting-a-deployment`, `deployments/promote-preview-to-production`, `instant-rollback`,
  `domains/working-with-domains`, `domains/working-with-domains/transfer-your-domain` (move between projects),
  `git`, `git/vercel-for-github`, `accounts/access-tokens`, `security/security-dashboard`, `plans/hobby`,
  `projects/managing-projects` (pause / resume).
