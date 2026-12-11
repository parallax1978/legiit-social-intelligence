# SUPABASE_NOTES

Research date: 2026-12-11. Target: Next.js 16.5 App Router, server-first, reusing an EXISTING Supabase project
(auth users preserved, project shared with another app), all new tables in isolated Postgres schema `intel`.

Installed here (node_modules): `@supabase/supabase-js` 2.120.0 (`auth-js`, `postgrest-js` 2.120.0), `@supabase/ssr` 0.12.7,
`next` 16.5.1, devDep `supabase` CLI ^3.6.0.

Provenance tags used below:

| Tag | Meaning |
| --- | --- |
| [docs] | supabase.com/docs page (`.md` variant), fetched 2026-12-11 |
| [ssr-src] / [auth-js-src] | source in this repo's `node_modules/@supabase/*` |
| [auth-src] | supabase/auth (GoTrue) `master` Go source, fetched 2026-12-11 (hosted projects may lag master) |
| [openapi] | Management API spec `https://api.supabase.com/api/v1-json` (OpenAPI 3.0.0, public, no auth needed) |
| [pgrst] | PostgREST `main` docs (latest release in changelog: 16.8, 2026-12-10) |
| [next-docs] | `node_modules/next/dist/docs` (Next 16.5.1) |
| [local-pg] | executed on a throwaway local PostgreSQL 16 with stand-in roles `anon`/`authenticated`/`service_role`, a stub `auth.users` + `auth.uid()`, and `pg_trgm` in schema `extensions` (not the Supabase platform) |
| [tsc] | type-checked with this repo's TypeScript 5.9.3 against the installed `next`, `@supabase/ssr`, `@supabase/supabase-js` |
| [inference] | my reasoning from the above; not stated verbatim in a doc |
| **UNVERIFIED** | not confirmed in current docs, or depends on live-project state |

What was actually run (2026-12-11):
- All `ts`/`tsx` blocks except the `getClaims` signature illustration in 1.5 were extracted from this file and compiled with
  `tsc --noEmit` (strict, `moduleResolution: bundler`) against a stub `Database` type and stub mail helpers: 0 errors. A negative
  control confirmed the compiler rejects `response.cookies.setAll(...)` and a wrong RPC argument name. Type-checked only:
  no snippet was executed, and nothing was run against any Supabase service. [tsc]
- Every `sql` block of sections 3, 4, 6.4, 6.6, 6.7 and 7.1 was extracted from this file and executed in dependency order on a
  local PostgreSQL 16 without error, plus the behavioural checks quoted inline. [local-pg]
- The pg_cron / pg_net / Vault blocks (6.2, 6.3) were executed only against **stub** functions and tables that copy the documented
  signatures (`cron.schedule`, `cron.alter_job`, `cron.unschedule`, `net.http_post`, `vault.create_secret`, ...): this checks
  syntax, named arguments and the embedded job SQL, not the real extensions. The `create extension` block in 6.1 and the
  Management API `curl` blocks were not executed.

No credentials were used. Nothing here was checked against the live project; every statement about the
project's current settings (signing keys, Confirm email, templates, hooks, SMTP, extensions) is **UNVERIFIED** (section 8).

---

## 0. Read first: traps specific to this app

1. **Auth config is project-wide and shared with the other app.** Templates, SMTP, Send Email Hook, rate limits, Site URL,
   redirect allow-list, password rules, JWT expiry, "Confirm email": changing any of them changes the other app. The
   app-sent-email design (section 2) needs **no** Auth config change: we build links to our own domain carrying
   `token_hash` and call `verifyOtp` server-side, so not even the redirect allow-list is involved. (Existing settings can
   still constrain it, e.g. CAPTCHA or a disabled email provider: run the read-only audit in 5.4 first.)
2. **These calls make Supabase send its own email from the shared templates. Do not call them:** `auth.signUp()`,
   `auth.resetPasswordForEmail()`, `auth.signInWithOtp()`, `auth.resend()`, `auth.updateUser({ email })`,
   `auth.reauthenticate()`, `auth.admin.inviteUserByEmail()`. Use `auth.admin.generateLink()` + own mailer.
3. **`signOut()` defaults to `scope: 'global'`** = revokes every session of that user, including the other app's.
   Always `signOut({ scope: 'local' })`.
4. **`updateUser({ password })` revokes all the user's OTHER sessions** (other app included) and, if
   `mailer_notifications_password_changed_enabled` is on in the shared project, Supabase sends its own
   "password changed" email. `auth.admin.updateUserById(id, { password })` revokes ALL sessions including the current one.
5. **Hard-deleting an auth user deletes the account for the other app too.** "Delete my account" in this app must be a
   product decision: delete only `intel` data, or the whole identity (section 7).
6. **A secret/service_role key does NOT bypass RLS if the request carries a user token.** Never build the service client
   with `createServerClient` (cookie-bound). Keep two clients: cookie-bound (publishable key) and service (secret key, no session).
7. **Supabase docs say `export const dynamic = 'force-dynamic'` on authenticated pages. This repo has
   `cacheComponents: true`, where that segment config is not supported.** Auth-bound reads must simply never sit inside
   `'use cache'`, and `cookies()` readers go under `<Suspense>`. [next-docs]
8. **Supabase docs snippet `myNewResponse.cookies.setAll(supabaseResponse.cookies.getAll())` does not work on Next 16.5.1**:
   `ResponseCookies` has `get/getAll/has/set/delete`, no `setAll` (`node_modules/next`; compiler error TS2551 [tsc]). Use
   `supabaseResponse.cookies.getAll().forEach((c) => res.cookies.set(c))`.
9. **Auth rate limits are per IP, and a server-first app calls Auth from a few server egress IPs** (`/token` 150 per
   5 min, `/verify` 30 per 5 min): all users share one bucket unless IP forwarding is enabled (needs a secret key, section 2.9).
10. **One outstanding token per user per kind.** Generating a new recovery/magic link invalidates the previous one;
    magiclink and recovery share one slot, signup and invite share another. The other app's own recovery email for the
    same user also replaces ours (and vice versa). [auth-src]
11. **Proxy matcher exclusions also skip Server Function POSTs for those paths.** Authorize inside every Server Action
    and Route Handler; the proxy is only a session refresher / coarse redirect. [next-docs]
12. **`generateLink({ type: 'email_change_new' })` returns a `hashed_token` that does not verify**; use the `token`
    query param of `action_link` (section 2.2). [auth-src]
13. **Functions are EXECUTE-able by PUBLIC by default**, so every function in the exposed `intel` schema is callable at
    `/rest/v1/rpc/<name>` by every API role that has `USAGE` on the schema (`anon` included if the docs' permissive grants
    are applied) unless EXECUTE is revoked per function (section 3.4).
14. **`service_role` has no own statement timeout but inherits `authenticator`'s 8 s** over the Data API (section 6.7).

Baseline that follows from these notes [inference]:
- Two client factories: cookie-bound (publishable/anon key, per request) and service (secret/service_role key, no session).
- `proxy.ts` refreshes with `getClaims()`; every Server Action / Route Handler re-checks with `getClaims()`; `getUser()` before destructive actions.
- Sign-up, recovery, resend, email change: `auth.admin.generateLink` + own mailer; link to `/auth/confirm` (GET page, POST verify).
- `signOut({ scope: 'local' })` only.
- `intel`: exposed last in `db_schema`; schema usage and grants for `service_role` only, `authenticated` added per table when a
  user-scoped read path exists; RLS enabled on every table; functions `security invoker`, `set search_path = ''`, explicit per-function revoke/grant.
- Scheduling: pg_cron + pg_net + Vault, all names prefixed `intel-` / `intel_`; job claiming through one VOLATILE RPC with a lease.
- First step on the real project is a read-only audit: `GET /v1/projects/{ref}/config/auth`, `GET /v1/projects/{ref}/postgrest`,
  `GET /v1/projects/{ref}/api-keys`, plus the extension, `cron.job` and default-privilege queries (3.2, 5.4, 6.1, 6.2).

---

## 1. `@supabase/ssr` 0.12.x with Next.js 16

### 1.1 Environment and keys

| Purpose | Docs name today | This repo's `src/lib/env.ts` name |
| --- | --- | --- |
| Project URL | `NEXT_PUBLIC_SUPABASE_URL` | `NEXT_PUBLIC_SUPABASE_URL` |
| Low-privilege key (browser-safe) | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_...`) | `NEXT_PUBLIC_SUPABASE_ANON_KEY` |
| Elevated key (server only) | `SUPABASE_SECRET_KEY` (`sb_secret_...`) | `SUPABASE_SERVICE_ROLE_KEY` |

supabase-js takes either key format in the same constructor argument, so the repo's legacy variable names can hold new-format keys. [docs]

### 1.2 API keys: new vs legacy [docs: getting-started/api-keys, migrating-to-new-api-keys]

| | Publishable `sb_publishable_...` | Secret `sb_secret_...` | Legacy `anon` JWT | Legacy `service_role` JWT |
| --- | --- | --- | --- | --- |
| Postgres role | `anon` (or `authenticated` with a user JWT) | `service_role` (BYPASSRLS) | `anon` / `authenticated` | `service_role` |
| Browser use | yes | rejected with 401 when sent from a browser | yes | never |
| Revocable / rotatable individually | yes | yes, several can coexist | no (tied to JWT secret) | no |

- "Supabase is deprecating the `anon` and `service_role` keys in early 2027." Both systems work simultaneously. An older
  project has new keys only after someone clicks **Create new API keys** (Dashboard > Settings > API Keys). Legacy keys
  can be disabled: `PUT /v1/projects/{ref}/api-keys/legacy?enabled=false` (do not do this on a shared project without the other app migrating).
- Raw HTTP: "Send publishable and secret keys on the `apikey` header, not on `Authorization: Bearer`." supabase-js 2.120
  always sends `apikey: <key>` and `Authorization: Bearer <user access token ?? key>` and the platform handles both formats. [auth-js-src]
- "A secret key bypasses RLS only when the request carries no user access token. If the request carries one, it runs
  under the RLS policies of that signed-in user, even when the client library was initialized with a secret key."
- `GET /rest/v1/` (OpenAPI root) accepts only secret keys. Replacement for tooling:
  Management API `GET /v1/projects/{ref}/database/openapi?schema=intel`.
- JWT signing: new projects default to asymmetric signing keys (ES256 recommended; RS256; HS256 discouraged). An existing
  project may still be on the legacy HS256 JWT secret: Dashboard > Settings > JWT signing keys > "Migrate JWT secret" then "Rotate keys".
  JWKS: `GET https://<ref>.supabase.co/auth/v1/.well-known/jwks.json` (edge-cached 10 min, client libs cache 10 min).

### 1.3 Cookie-bound server client (Server Components, Server Actions, Route Handlers)

```ts
// src/lib/supabase/server.ts
import 'server-only'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import type { Database } from './database.types'

// New client per request. Never cache at module scope (Vercel Fluid compute reuses instances across users).
export async function createSessionClient() {
  const cookieStore = await cookies() // async in Next 16; request-time API
  return createServerClient<Database, 'intel'>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, // publishable or legacy anon key. NEVER the secret key here.
    {
      db: { schema: 'intel' },
      cookieOptions: { secure: process.env.NODE_ENV === 'production' }, // see 1.6
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(cookiesToSet, _headers) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options))
          } catch {
            // Thrown in Server Components (cookies are read-only there). Safe to ignore
            // because proxy.ts refreshes the session and writes the cookies.
          }
        },
      },
    },
  )
}
```

- `createServerClient<Database, SchemaName>` accepts the same two generics as `createClient`. [ssr-src]
- `cookies().set/delete` only work in Server Functions and Route Handlers; reading works in Server Components. [next-docs]
- The second `setAll` argument (`headers`: `Cache-Control: private, no-cache, no-store, must-revalidate, max-age=0`,
  `Expires: 0`, `Pragma: no-cache`) cannot be applied through `next/headers`; it is applied in `proxy.ts` (1.4). Added in ssr 0.10.0. [ssr-src][docs]
- ssr forces these auth options: `flowType: 'pkce'`, `autoRefreshToken: false`, `detectSessionInUrl: false`,
  `persistSession: true`; an `auth.storage` option is ignored. Cookies are written only on `SIGNED_IN`, `TOKEN_REFRESHED`,
  `USER_UPDATED`, `PASSWORD_RECOVERY`, `SIGNED_OUT`, `MFA_CHALLENGE_VERIFIED`. [ssr-src]

### 1.4 `proxy.ts` (was `middleware.ts`) session refresh

Next 16 facts [next-docs]: file is `proxy.ts` at the same level as `app/` (project root or `src/`); exports one function
(default or named `proxy`); **always Node.js runtime, and setting `runtime` in its `config` fails `next build`**; without
`matcher` it runs on every request; matcher values must be constants; codemod `npx @next/codemod@canary middleware-to-proxy .`.
On Next 15 and earlier a `proxy.ts` file is never called. [docs]

```ts
// src/proxy.ts
import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

const PUBLIC_PREFIXES = ['/login', '/signup', '/auth', '/api/cron'] // adjust

export async function proxy(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: { secure: process.env.NODE_ENV === 'production' }, // must equal server.ts
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet, headers) {
          // 1) make refreshed tokens visible to Server Components in this same request
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          // 2) send them to the browser
          cookiesToSet.forEach(({ name, value, options }) => supabaseResponse.cookies.set(name, value, options))
          // 3) forbid CDN caching of a response that carries Set-Cookie
          Object.entries(headers).forEach(([key, value]) => supabaseResponse.headers.set(key, value))
        },
      },
    },
  )

  // Do not run code between createServerClient and getClaims(): a refresh may happen here.
  const { data } = await supabase.auth.getClaims()
  const claims = data?.claims // { sub, email, role, aal, session_id, app_metadata, user_metadata, is_anonymous, exp, ... }

  const { pathname } = request.nextUrl
  if (!claims && !PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    url.search = `?next=${encodeURIComponent(pathname)}`
    return withAuthCookies(NextResponse.redirect(url), supabaseResponse)
  }
  return supabaseResponse // return THIS object (or copy its cookies + cache headers)
}

// Any response other than supabaseResponse must carry its cookies and cache headers,
// otherwise browser and server drift apart and the session ends early.
function withAuthCookies(target: NextResponse, source: NextResponse) {
  source.cookies.getAll().forEach((cookie) => target.cookies.set(cookie)) // no cookies.setAll() in Next 16.5.1
  for (const header of ['cache-control', 'expires', 'pragma']) {
    const value = source.headers.get(header)
    if (value) target.headers.set(header, value)
  }
  return target
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'],
}
```

What the proxy does, per docs: (1) refreshes the token by calling `getClaims()`; (2) passes the refreshed token to
Server Components via `request.cookies.set`; (3) passes it to the browser via `response.cookies.set`.

### 1.5 `getClaims()` vs `getUser()` vs `getSession()` [docs: creating-a-client "Choosing an auth method"; auth-js-src]

| Method | What it does | Network | Use |
| --- | --- | --- | --- |
| `auth.getClaims()` | Reads the access token from cookies, refreshes the session first if near expiry, verifies signature + `exp`. Asymmetric signing keys: local WebCrypto verification against cached JWKS. Legacy symmetric secret: falls back to an Auth server call (`getUser`) purely to validate. Claims always come from decoding the JWT. | none on asymmetric keys (JWKS cached); 1 call per invocation on HS256 projects | **Recommended today** for protecting pages/data and in the proxy |
| `auth.getUser()` | `GET /auth/v1/user` with the access token; returns the fresh user row | always | When a fresh user record matters, or to detect a revoked session / deleted or banned user before the JWT `exp` |
| `auth.getSession()` | Returns the session from cookies without revalidation | none (refresh only if expired) | Only to obtain the raw access/refresh token. "*Never* trust `supabase.auth.getSession()` inside server code such as Proxy." |

```ts
// Signature in auth-js 2.120
getClaims(jwt?: string, options?: { allowExpired?: boolean; jwks?: { keys: JWK[] }; keys?: JWK[] /* deprecated */ }):
  Promise<
    | { data: { claims: JwtPayload; header: JwtHeader; signature: Uint8Array }; error: null }
    | { data: null; error: AuthError }
    | { data: null; error: null } // no session
  >
```

Consequences:
- `getClaims()` cannot see sign-out-elsewhere, ban, or deletion until the access token expires (`jwt_exp`, default 3600 s;
  repo local config `jwt_expiry: 3600`). "The only way to detect that a session ended server-side ... is to fetch the user with `getUser()`."
  Use `getUser()` (or a service-role lookup) before destructive or high-value actions.
- If the existing project still uses the legacy JWT secret, every `getClaims()` (so every proxied request) costs an Auth
  round trip. `GET /auth/v1/user` has no rate limiter in the route table [auth-src], so this is latency, not throttling.
- Claims `user_metadata` is user-editable: never authorize on it. `app_metadata` is server-controlled. Role checks for
  this app belong in `intel` tables or `app_metadata`.

### 1.6 Cookie facts [ssr-src]

- Name: `sb-<project_ref>-auth-token`, chunked as `.0`, `.1`, ... at 3180 bytes; value `base64-` + base64url(JSON session).
  PKCE helper cookie: `sb-<ref>-auth-token-code-verifier` (not used by the `token_hash` flow).
- Defaults: `{ path: '/', sameSite: 'lax', httpOnly: false, maxAge: 400 days }`. Merge order is
  `{ ...defaults, ...cookieOptions, maxAge: <forced 400 days, or 0 on removal> }`, so `maxAge` cannot be shortened;
  `secure`, `httpOnly`, `sameSite`, `domain`, `path`, `name` from `cookieOptions` are honored. **No `secure` by default.**
- `cookieOptions.name` changes the cookie name (it becomes the auth `storageKey`). **Both apps share one project ref, so
  the default cookie name is identical**: if they are ever served under one registrable domain with a shared cookie
  `domain`, set a distinct `name` here, identically in every client factory of this app. [inference]
- `httpOnly`: docs say it is unnecessary because a browser client needs the tokens. A server-first app with **no**
  `createBrowserClient` can set `cookieOptions: { httpOnly: true }`; it is honored for server-written cookies. If a browser
  client is ever added it will then be unable to read the session. [ssr-src][inference]
- Other options: `cookieEncoding: 'base64url' | 'raw'` (default base64url); experimental `cookies.encode: 'user-and-tokens' | 'tokens-only'`.
- Short `Max-Age` does not shorten sessions (docs): session lifetime is server-side (refresh token + project session settings).

### 1.7 Auth entirely in Server Actions / Route Handlers

Mechanics: any auth call on the cookie-bound client that changes the session (`signInWithPassword`, `verifyOtp`,
`updateUser`, `signOut`, refresh) invokes `setAll`, which writes cookies through `cookies()`; that works in Server
Functions and Route Handlers, also when followed by `redirect()`. No client-side Supabase code is required. Sign-up and
recovery use the service client (1.8) + `generateLink` (section 2).

```ts
// src/app/(auth)/actions.ts
'use server'
import { redirect } from 'next/navigation'
import { createSessionClient } from '@/lib/supabase/server'

export async function signInAction(_prev: unknown, formData: FormData) {
  const email = String(formData.get('email') ?? '').trim().toLowerCase()
  const password = String(formData.get('password') ?? '')
  const supabase = await createSessionClient()
  const { error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) {
    switch (error.code) {
      case 'email_not_confirmed': // correct password, email unverified: offer "send a new link" (section 2.8)
        return { error: 'unverified' as const }
      case 'user_banned':
        return { error: 'banned' as const }
      case 'over_request_rate_limit': // HTTP 429, per-IP bucket (section 2.9)
        return { error: 'rate_limited' as const }
      case 'invalid_credentials':
      default:
        return { error: 'invalid' as const } // same message for unknown email and wrong password
    }
  }
  redirect('/') // outside try/catch: redirect() throws NEXT_REDIRECT
}

export async function signOutAction() {
  const supabase = await createSessionClient()
  await supabase.auth.signOut({ scope: 'local' }) // NOT the default 'global' (shared project)
  redirect('/login')
}
```

### 1.8 Service (admin) client

```ts
// src/lib/supabase/service.ts (the repo already has this shape)
import 'server-only'
import { createClient } from '@supabase/supabase-js'
import type { Database } from './database.types'

export const createServiceClient = () =>
  createClient<Database, 'intel'>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    db: { schema: 'intel' },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
```

- Plain `createClient`, no cookies, no session: stays `service_role`. Module-level caching is acceptable only for this
  client (it holds no user state). Never call `auth.signInWithPassword`/`verifyOtp` on it: that stores a user session in
  the instance and later Data API calls would run as that user. [inference from docs RLS rule + auth-js behaviour]
- `auth.admin.*` requires this key; all `/auth/v1/admin/*` routes use only `requireAdminCredentials` and have no rate limiter. [auth-src]

### 1.9 Pitfalls checklist

- New cookie-bound client per request; never module scope. [docs]
- Refresh tokens are single-use with a 10 s reuse interval (`security_refresh_token_reuse_interval`; repo local config 10).
  Parallel refreshes outside that window produce `refresh_token_already_used` / `session: null`. The proxy doing the refresh once per request is what prevents this.
- `<Link>` prefetch and `router.push` can hit the server before the browser has stored new cookies (docs); redirect to a
  page without prefetching right after sign-in. With cookies written by a Server Action redirect this is less of an issue. [inference]
- Never cache (ISR, CDN, `'use cache'`) a response that can carry `Set-Cookie` with tokens: it signs other users in as the
  cached user. ssr >= 0.10.0 hands the no-store headers to `setAll`; apply them (1.4).
- Deprecated: `@supabase/auth-helpers-nextjs`, cookie methods `get`/`set`/`remove` (use `getAll`/`setAll`).
- `getSession().session.user` on the server is unverified cookie content.
- Server Functions are public POST endpoints: call `getClaims()` (and authorization) at the top of each.
- With `cacheComponents: true`: `cookies()`/Supabase user reads make the segment dynamic; wrap in `<Suspense>`; do not
  use `export const dynamic/revalidate/fetchCache/runtime`. [next-docs]

---

## 2. App-sent auth emails without touching the shared templates

Design: server creates the token with `auth.admin.generateLink()`, sends its own email (Resend API etc.) containing a link
to **this app's domain** with `token_hash`, and a route/action calls `verifyOtp({ token_hash, type })` on the cookie-bound
client, which sets the session cookie. Supabase's `/auth/v1/verify` redirect endpoint, Site URL and redirect allow-list are never used.

### 2.1 `auth.admin.generateLink()` request and exact return shape [auth-js-src][auth-src]

HTTP: `POST /auth/v1/admin/generate_link` (secret or service_role key; body `{ type, email, password?, new_email?, data?, redirect_to? }`).

```ts
type GenerateLinkParams =
  | { type: 'signup'; email: string; password: string; options?: { data?: object; redirectTo?: string } }
  | { type: 'invite' | 'magiclink'; email: string; options?: { data?: object; redirectTo?: string } }
  | { type: 'recovery'; email: string; options?: { redirectTo?: string } }
  | { type: 'email_change_current' | 'email_change_new'; email: string; newEmail: string; options?: { redirectTo?: string } }

// const { data, error } = await admin.auth.admin.generateLink(params)
type Data = {
  properties: {
    action_link: string        // `${SUPABASE_URL}/auth/v1/verify?token=<stored hash>&type=<verify type>&redirect_to=<...>`
    email_otp: string          // numeric code, length = mailer_otp_length (6..10, default 6)
    hashed_token: string       // hex(sha224(email + email_otp)), 56 hex chars; this is the `token_hash` for verifyOtp
    redirect_to: string        // options.redirectTo if allow-listed, else the Site URL
    verification_type: 'signup' | 'invite' | 'magiclink' | 'recovery' | 'email_change_current' | 'email_change_new'
  }
  user: User                   // full auth user (id, email, email_confirmed_at, user_metadata, app_metadata, ...)
}
```

- **Supabase sends no email.** The endpoint is not subject to the email rate limit, the default-SMTP authorized-address
  restriction, the Send Email Hook, CAPTCHA, or any request rate limiter (`/admin/*` only checks admin credentials). **The app must throttle per email and per IP itself.**
- Expiry and single use are identical to Supabase-sent links (2.4). `action_link` and `email_otp` and `hashed_token` are
  three presentations of the same single token.
- `options.redirectTo` only matters if you send `action_link`; it must match the allow-list or it silently falls back to Site URL. Not used in this design.

### 2.2 Behaviour matrix [auth-src `internal/api/mail.go`]

| Requested `type` | No user with that email | Existing UNCONFIRMED user | Existing CONFIRMED user |
| --- | --- | --- | --- |
| `signup` | Creates the user **unconfirmed** with the given password (password required, strength rules enforced: 422 `weak_password`; Before-User-Created hook runs). Works regardless of `disable_signup`, "Confirm email" (`mailer_autoconfirm`) or autoconfirm. Token stored in the confirmation slot. | `options.data` merged into user metadata, new token issued, **supplied password is ignored** (first password stays). | 422 `email_exists` |
| `magiclink` | **Silently becomes `signup`**: creates the user with a random 64-char password; response `verification_type: 'signup'`. | New token in the recovery slot. Verifying it confirms the email and **clears the pre-confirmation password**. | New token in the recovery slot; verify = sign-in |
| `recovery` | 404 `user_not_found` | Same as magiclink (confirms + clears old password) | New token in the recovery slot |
| `invite` | Creates user (no password), sets `invited_at` | New token | 422 `email_exists` |
| `email_change_current` | 404 `user_not_found` | n/a | Requires Secure email change on (`mailer_secure_email_change_enabled`), else 400 `validation_failed`; 422 `email_exists` if `newEmail` taken |
| `email_change_new` | 404 `user_not_found` | n/a | Sets pending `email_change`; 422 `email_exists` if `newEmail` taken |

Consequences:
- "Confirm email" does **not** matter for admin-generated signup links: the user is always created unconfirmed and
  the link always confirms. It still matters at sign-in (2.8) and for the other app's own `signUp()` calls.
- Build the verify link from **`data.properties.verification_type`**, not from the type you requested (magiclink can come back as signup).
- **`email_change_new` bug/trap:** returned `hashed_token` = hash(current email + otp) but the stored token is
  hash(new email + otp). Extract the working hash with `new URL(action_link).searchParams.get('token')`. For
  `email_change_current` the two are equal.
- Token slots (one live token per slot per user; a new one deletes the old one): confirmation = signup + invite;
  recovery = recovery + magiclink; email_change_current; email_change_new; reauthentication.
- Pre-hijack consideration: a `signup` link keeps whatever password the first requester set. If an attacker registers a
  victim's email first and the victim later clicks a **signup** link, the attacker's password survives. A `recovery`/`magiclink`
  verification on an unconfirmed user wipes that password (source comment: "a password set before the email was confirmed
  may belong to someone who doesn't own the email"). For "resend confirmation to an unconfirmed account", prefer a
  `recovery` link followed by a set-password step. [auth-src][inference]
- Anti-enumeration is the app's job: return the same response for `email_exists`, `user_not_found` and success; send a
  "you already have an account" mail on `email_exists` if desired.

```ts
// Sign-up Server Action (app-sent confirmation email)
'use server'
import { createServiceClient } from '@/lib/supabase/service'

export async function signUpAction(_prev: unknown, formData: FormData) {
  const email = String(formData.get('email') ?? '').trim().toLowerCase()
  const password = String(formData.get('password') ?? '')
  // TODO app-level throttle (per email + per IP): generateLink has no server-side rate limit.
  const admin = createServiceClient()
  const { data, error } = await admin.auth.admin.generateLink({
    type: 'signup',
    email,
    password,
    options: { data: { signup_source: 'intel' } }, // -> auth.users.raw_user_meta_data (user-editable; never use in RLS)
  })
  if (error) {
    if (error.code === 'weak_password') return { error: 'weak_password' as const }
    if (error.code !== 'email_exists') throw error
    // confirmed account exists: optionally send a "you already have an account" email; fall through
  } else {
    const { hashed_token, verification_type, email_otp } = data.properties // verification_type === 'signup'
    const url = new URL('/auth/confirm', process.env.NEXT_PUBLIC_SITE_URL)
    url.searchParams.set('token_hash', hashed_token)
    url.searchParams.set('type', verification_type)
    await sendConfirmationEmail({ to: email, url: url.toString(), code: email_otp })
    // data.user.email_confirmed_at is null here. If the user already existed unconfirmed, `password` was ignored.
  }
  return { ok: true as const } // identical for all branches
}
```

### 2.3 Verifying: `verifyOtp({ token_hash, type })` and the session cookie [auth-src `verify.go`][auth-js-src]

HTTP: `POST /auth/v1/verify` with body **exactly** `{ token_hash, type }` (adding `email`, `phone`, `redirect_to` or `token`
to a token_hash request is 400 `validation_failed`).

| Token created as (`verification_type`) | `type` for `verifyOtp` | Server effect |
| --- | --- | --- |
| `signup` | `'signup'` (or `'email'`) | sets `email_confirmed_at`, returns session |
| `invite` | `'invite'` | confirms, returns session |
| `magiclink` | `'magiclink'` (or `'email'`) | returns session; confirms if unconfirmed |
| `recovery` | `'recovery'` | returns session; auth-js emits `PASSWORD_RECOVERY` |
| `email_change_current` / `email_change_new` | `'email_change'` | with Secure email change the first of two confirmations returns `{ msg, code }` and **no session**; the second (or the only one) applies the new email and returns a session |

- `type: 'email'` with a `token_hash` matches the confirmation OR recovery slot (treated as signup or magiclink).
- Failure modes: unknown, already used, or expired -> **403 `otp_expired`** "Email link is invalid or has expired" (one code for
  all three); banned user -> 403 `user_banned`; bad type -> 400 `validation_failed`; too many calls -> 429 `over_request_rate_limit`.
- On success auth-js saves the session and emits `SIGNED_IN` (or `PASSWORD_RECOVERY`); `@supabase/ssr` then calls
  `setAll`, i.e. `cookies().set(...)`. Must run in a Route Handler or Server Action (not a Server Component render).
- Alternative for a typed code instead of a link: `verifyOtp({ email, token: email_otp, type: 'signup' | 'recovery' | 'magiclink' | 'email' })`.

**Link-scanner trap [docs: auth-email-templates]:** mail security scanners (e.g. Microsoft Defender Safe Links) and
prefetchers GET the URL and burn the one-time token. Docs' mitigations: send the OTP code, or link to a page with a button
that performs the verification. Also disable click-tracking/link rewriting at the email provider for these messages.
So: **GET renders a confirm button; POST consumes the token.**

```tsx
// src/app/auth/confirm/page.tsx  (GET: renders only; does not touch Supabase)
import { confirmAction } from './actions'

export default async function ConfirmPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { token_hash = '', type = '' } = await searchParams
  return (
    <form action={confirmAction}>
      <input type="hidden" name="token_hash" value={token_hash} />
      <input type="hidden" name="type" value={type} />
      <button type="submit">Continue</button>
    </form>
  )
}
```

```ts
// src/app/auth/confirm/actions.ts
'use server'
import { redirect } from 'next/navigation'
import type { EmailOtpType } from '@supabase/supabase-js'
import { createSessionClient } from '@/lib/supabase/server'

// generateLink verification_type -> verifyOtp type
const VERIFY_TYPE: Record<string, EmailOtpType> = {
  signup: 'signup',
  invite: 'invite',
  magiclink: 'magiclink',
  recovery: 'recovery',
  email_change: 'email_change',
  email_change_current: 'email_change',
  email_change_new: 'email_change',
}

export async function confirmAction(formData: FormData) {
  const token_hash = String(formData.get('token_hash') ?? '')
  const type = VERIFY_TYPE[String(formData.get('type') ?? '')]
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(token_hash) || !type) redirect('/auth/error?code=bad_link') // today: 56 hex chars

  const supabase = await createSessionClient()
  const { data, error } = await supabase.auth.verifyOtp({ token_hash, type })
  if (error) redirect(`/auth/error?code=${encodeURIComponent(error.code ?? 'otp_expired')}`)

  if (type === 'recovery') redirect('/auth/update-password') // session cookie is set; user must now choose a password
  if (!data.session) redirect('/auth/check-other-inbox')     // first half of a secure email change
  redirect('/')
}
```

Docs' one-step variant (consumes on GET; acceptable only if scanners are not a concern) is a Route Handler at
`app/auth/confirm/route.ts` reading `token_hash`, `type`, `next`, validating `next` as a same-origin relative path, calling
`supabase.auth.verifyOtp({ type, token_hash })`, then `redirect(next)` or `redirect('/auth/auth-code-error')`. Never
redirect to an unvalidated `next`.

### 2.4 Token expiry and one-time semantics

- Single setting for **all** email links and OTPs (confirmation, recovery, magic link, email change, invite):
  Management API `mailer_otp_exp` (seconds); Dashboard: Authentication > Sign In / Providers > Email > "Email OTP expiration";
  CLI `auth.email.otp_expiry` (repo local config: 3600). Docs: default 1 hour; "Avoid an expiry longer than 86,400 seconds";
  production checklist: 3600 or lower; advisor lint `auth_otp_long_expiry`.
- Expiry is measured from `confirmation_sent_at` / `recovery_sent_at` / `email_change_sent_at`, which `generateLink` sets to now. [auth-src]
- Cannot be set per call and is shared with the other app. A shorter lifetime for this app can only be enforced by the app
  (e.g. wrap `token_hash` in the app's own signed, expiring parameter, or store an expiry row in `intel`). [inference]
- Consumed on first successful verify; replaced by any newer token in the same slot (2.2); all tokens are cleared on password change. [auth-src]
- OTP length: `mailer_otp_length` 6..10 (CLI `auth.email.otp_length`).

### 2.5 Password recovery and `updateUser({ password })`

```ts
'use server'
export async function requestPasswordResetAction(_prev: unknown, formData: FormData) {
  const email = String(formData.get('email') ?? '').trim().toLowerCase()
  // TODO app-level throttle
  const admin = createServiceClient()
  const { data, error } = await admin.auth.admin.generateLink({ type: 'recovery', email })
  if (error) {
    if (error.code !== 'user_not_found') throw error // 404 for unknown email: swallow
  } else {
    const url = new URL('/auth/confirm', process.env.NEXT_PUBLIC_SITE_URL)
    url.searchParams.set('token_hash', data.properties.hashed_token)
    url.searchParams.set('type', 'recovery')
    await sendRecoveryEmail({ to: email, url: url.toString(), code: data.properties.email_otp })
  }
  return { ok: true as const }
}

export async function updatePasswordAction(_prev: unknown, formData: FormData) {
  const supabase = await createSessionClient()
  const { data } = await supabase.auth.getClaims()
  if (!data) redirect('/login')
  const { error } = await supabase.auth.updateUser({ password: String(formData.get('password') ?? '') })
  if (error) return { error: error.code ?? 'unknown' } // weak_password | same_password | reauthentication_needed | current_password_required | ...
  redirect('/')
}
```

`PUT /auth/v1/user` with a password [auth-src `user.go`]:
- 422 `weak_password` (use `isAuthWeakPasswordError(error)`; `error.reasons`: `length` | `characters` | `pwned`), 422 `same_password`.
  Rules come from the shared project: `password_min_length`, `password_required_characters`, `password_hibp_enabled` (Pro+).
- If `security_update_password_require_reauthentication` is on and the session is older than 24 h: 400
  `reauthentication_needed`; the fix (`reauthenticate()` nonce) sends a Supabase template email. A fresh recovery session is within 24 h.
- If `security_update_password_require_current_password` is on: `current_password` is required unless the session came from
  recovery; 400 `current_password_required` / `current_password_invalid`. Pass via
  `updateUser({ password, current_password })` (supabase-js >= 2.102.0).
- MFA-enrolled users need an AAL2 session (`insufficient_aal`); SSO users get `user_sso_managed`.
- Side effects: all other sessions of the user are revoked (current one kept); all pending one-time tokens cleared; if
  `mailer_notifications_password_changed_enabled` is on, **Supabase sends its "password changed" email** through the shared
  template/SMTP/hook (send failure is only logged).
- `PUT /user` sits behind the per-IP 30 per 5 min limiter.
- A recovery verify yields a full session (the user is signed in). It is recognisable by the JWT claim
  `amr` containing `{ "method": "recovery", "timestamp": ... }` (docs jwt-fields; server `Session.IsRecovery()`), readable via
  `getClaims()`. Forcing "must set a password before continuing" is app logic built on that claim or on an app-side flag.
  Whether the `recovery` entry survives token refreshes for the whole session is **UNVERIFIED**. [inference]
- Passwords longer than 72 characters are rejected (bcrypt limit, `MaxPasswordLength = 72`). [auth-src]
- Admin alternative `auth.admin.updateUserById(id, { password })`: no confirmation, no notification email, revokes **all**
  sessions of the user including the current one. [auth-src]

### 2.6 Sign-out scopes [docs: auth/signout][auth-src `logout.go`]

`POST /auth/v1/logout?scope=global|local|others` -> 204. JS default is **`global`**.

| Scope | Server effect | Local cookies |
| --- | --- | --- |
| `local` | revokes only the current session | cleared always |
| `global` (default) | revokes every session of the user (all devices, **and the other app**) | cleared (kept if the server call fails, since 2.118) |
| `others` | revokes all but the current session | kept |

- "Access Tokens of revoked sessions remain valid until their expiry time" (`exp`): sign-out is not instant for a stolen JWT.
- `auth.admin.signOut(jwt, scope)` takes the user's **access token**, not a user id. To kill a user's sessions by id, ban
  or delete the user, or delete rows in `auth.sessions` via SQL. [auth-js-src]

### 2.7 Admin user API [auth-js-src][auth-src `admin.go`]

| Call | HTTP | Notes |
| --- | --- | --- |
| `auth.admin.deleteUser(id, shouldSoftDelete = false)` | `DELETE /auth/v1/admin/users/{id}` body `{ should_soft_delete }` | **Hard (default):** deletes the `auth.users` row; identities, sessions, tokens and every `ON DELETE CASCADE` FK follow; the email can be registered again. **Soft:** row stays (`deleted_at` set, email/phone replaced by an obfuscated hash, password and tokens nulled, identity data blanked, sessions revoked); FK cascades do NOT fire; irreversible. |
| `auth.admin.listUsers({ page, perPage })` | `GET /auth/v1/admin/users?page=&per_page=` | default 50 per page; returns `{ users, aud, nextPage, lastPage, total }`. No email filter in auth-js 2.120 (server has an undocumented `filter` query param). Do not use it to look up one user. |
| `auth.admin.getUserById(uid)` | `GET /auth/v1/admin/users/{id}` | `{ data: { user }, error }` |
| `auth.admin.updateUserById(uid, attrs)` | `PUT /auth/v1/admin/users/{id}` | `email`, `password`, `email_confirm`, `user_metadata`, `app_metadata`, `ban_duration` (`'24h'`, `'none'`), `role`; applies immediately, no emails |
| `auth.admin.createUser({ email, password, email_confirm })` | `POST /auth/v1/admin/users` | sends no email; `email_confirm: true` creates a confirmed user |

- Docs: "You cannot delete a user if they are the owner of any objects in Supabase Storage." Deleting or banning does not
  invalidate already-issued access tokens (valid until `exp`). A ban does not revoke existing sessions' JWTs.
- Lookup by email without paging: `generateLink` returns `user`; or SQL (`select id from auth.users where email = lower($1)`)
  through a `service_role`-only RPC or the Management API. The `auth` schema is not exposed to the Data API.

### 2.8 Sign-in behaviour for unverified users [auth-src `token.go`]

- Password grant (`signInWithPassword`): unknown email or wrong password -> 400 `invalid_credentials`; banned -> 400
  `user_banned`; **correct password + unconfirmed email -> 400 `email_not_confirmed` ("Email not confirmed")**. This check is
  unconditional for the password grant; `mailer_allow_unverified_email_sign_ins` only affects OAuth/external identities.
- So `email_not_confirmed` is only returned to someone who knows the password: safe to answer it with "we sent you a new link".
  Generate it with `generateLink({ type: 'recovery', email })` or `{ type: 'signup', email, password }` (password ignored), see 2.2.
- Always branch on `error.code` (stable), never on `error.message`. Helpers: `isAuthApiError`, `isAuthWeakPasswordError`.
- Public `signUp()` (not used here, the other app may): with Confirm email on, an already-registered email returns an
  obfuscated fake user and no error; with it off, `user_already_exists`.

### 2.9 Rate limits that still apply [docs: auth/rate-limits]

| Operation | Path | Limited by | Default |
| --- | --- | --- | --- |
| Emails sent by Supabase Auth | all email-sending endpoints | project | 2/hour on built-in SMTP on every plan; configurable only with custom SMTP or Send Email hook |
| Sign-ups and sign-ins | `/signup` `/recover` `/resend` `/magiclink` `/otp` `/user` | IP | 30 per 5 min, burst 30 |
| OTP / signup confirmation / password reset | `/otp`, `/signup`, `/recover` | user | 60 s between requests for the same user |
| Verification | `/verify` | IP | 30 per 5 min, burst 30 |
| Token endpoint | `/token` (password, refresh, ID token, PKCE grants) | IP | 150 per 5 min, burst 30 |
| MFA challenge/verify | `/factors/:id/challenge`, `/factors/:id/verify` | IP | 15 per min, burst 30 (not customizable) |

- Not limited: `/admin/*` (incl. `generate_link`), `GET /user`. [auth-src route table]
- Relevant to this design: `signInWithPassword` and token refresh (`/token`), `verifyOtp` (`/verify`), `updateUser` (`PUT /user`).
- **All of these are counted per caller IP = this app's server egress IPs.** Options:
  1. IP forwarding: `PATCH /v1/projects/{ref}/config/auth` `{"security_sb_forwarded_for_enabled": true}` (or Dashboard >
     Authentication > Rate Limits > "Enable IP address forwarding"), then send header `Sb-Forwarded-For: <end-user IP>`.
     **Requires a secret API key** ("Publishable API keys and legacy `anon` and `service_role` API keys are not supported").
     Docs sample passes the secret key to `createServerClient` with `global.headers`. Caution: such a client is
     `service_role` for Data API calls whenever no user session is present, so dedicate it to `auth.*` calls only. [inference]
  2. Raise the per-IP limits: Management API keys `rate_limit_verify`, `rate_limit_token_refresh`, `rate_limit_otp`,
     `rate_limit_email_sent`, `rate_limit_sms_sent`, `rate_limit_anonymous_users`, `rate_limit_web3` (project-wide, shared).
  3. Keep the app's own per-user/IP throttle in front of every auth action (needed anyway for `generateLink`).
- CAPTCHA (`security_captcha_enabled`), if the other app enabled it, is enforced on sign-up/sign-in style endpoints and
  expects `options.captchaToken`; requests authenticated with admin credentials skip it. Whether it is on is **UNVERIFIED**. [auth-src `middleware.go`]

### 2.10 Alternative A: Send Email Hook [docs: auth-hooks/send-email-hook]

Replaces Supabase's email sending for the **whole project** (both apps): when the hook is enabled, Auth calls it instead of
SMTP for every email. Lets the standard client flows (`signUp`, `resetPasswordForEmail`, ...) be used with custom delivery.

- Config: Dashboard Authentication > Hooks; Management API `hook_send_email_enabled`, `hook_send_email_uri`,
  `hook_send_email_secrets`; CLI `auth.hook.send_email { enabled, uri, secrets }`. URI is `https://...` or
  `pg-functions://postgres/<schema>/<function>`. Available on Free and Pro.
- Payload: `{ user: {...}, email_data: { token, token_hash, redirect_to, email_action_type, site_url, token_new, token_hash_new, old_email, old_phone, provider, factor_type } }`.
  `email_action_type`: `signup | invite | magiclink | recovery | email_change | email | reauthentication | password_changed_notification | email_changed_notification | phone_changed_notification | identity_linked_notification | identity_unlinked_notification | mfa_factor_enrolled_notification | mfa_factor_unenrolled_notification`.
- Email-change naming trap: `token_hash_new` pairs with the CURRENT email (and `token`); `token_hash` pairs with the NEW email (and `token_new`).
- HTTP hooks follow Standard Webhooks: headers `webhook-id`, `webhook-timestamp`, `webhook-signature`; secret format
  `v1,whsec_<base64>`; verify with `new Webhook(secret.replace('v1,whsec_', '')).verify(rawBody, headers)` from `standardwebhooks`.
- Response must be `Content-Type: application/json`, status 200/202/204. 429/503 with `retry-after` are retried up to 3
  times within a **5 s total budget** (Postgres hooks 2 s). Payload limit 20 KB. Errors: `hook_timeout`, `hook_timeout_after_retry`, `hook_payload_over_size_limit`.
- The project email rate limit (`rate_limit_email_sent`) is still checked before the hook is invoked. [auth-src]
- The hook cannot tell which app triggered an email except through `redirect_to` / user metadata, so on a shared
  project it must render both apps' emails. This is why `generateLink` is preferred here. [inference]

### 2.11 Alternative B: custom SMTP (Resend) + templates [docs: auth-smtp, auth-email-templates; resend.com/docs/send-with-supabase-smtp]

- Built-in SMTP: only delivers to members of the Supabase org (`email_address_not_authorized` otherwise), 2 emails/hour, best effort.
- Resend SMTP: host `smtp.resend.com`; port `465` (implicit TLS; also `2465`) or `587` / `2587` / `25` (STARTTLS); username
  `resend`; password = a Resend API key; sender must be on a verified domain. Dashboard: Authentication > Email > SMTP Settings.
- Management API (`PATCH /v1/projects/{ref}/config/auth`):

```json
{
  "external_email_enabled": true,
  "smtp_admin_email": "no-reply@example.com",
  "smtp_host": "smtp.resend.com",
  "smtp_port": "465",
  "smtp_user": "resend",
  "smtp_pass": "<resend api key>",
  "smtp_sender_name": "Example",
  "smtp_max_frequency": 60,
  "rate_limit_email_sent": 30
}
```

  `smtp_port` is a string. "When you enable custom SMTP in the Dashboard, the email rate limit changes to 30 messages per
  hour. When you enable custom SMTP with the Management API, the limit stays at 2 messages per hour until you set `rate_limit_email_sent`."
- Template variables (Go templates): `{{ .ConfirmationURL }}`, `{{ .Token }}`, `{{ .TokenHash }}`, `{{ .SiteURL }}`,
  `{{ .RedirectTo }}`, `{{ .Data }}`, `{{ .Email }}`, `{{ .NewEmail }}`, `{{ .OldEmail }}`, `{{ .Phone }}`, `{{ .OldPhone }}`,
  `{{ .Provider }}`, `{{ .FactorType }}`. Server-side verification link form:
  `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email` (or `&type=recovery&next=/account/update-password`);
  per-app routing would use `{{ .RedirectTo }}` in place of `{{ .SiteURL }}`.
- Management API keys: `mailer_subjects_{confirmation,magic_link,recovery,invite,email_change,reauthentication}`,
  `mailer_subjects_*_notification`, `mailer_templates_{confirmation,magic_link,recovery,invite,email_change,reauthentication}_content`,
  `mailer_templates_*_notification_content`, `mailer_notifications_*_enabled`.
- All of it is project-wide: unusable without coordinating with the other app.

### 2.12 Local development

- CLI stack captures all Auth emails in Mailpit at `http://127.0.0.1:54324` (`local_smtp` in this repo's
  `supabase/config.jsonc`; section was `[inbucket]` before CLI v2.108.0). With `generateLink` there are no Auth emails to
  capture; the app's own transport must target Mailpit (repo env has `MAILPIT_URL`, `EMAIL_TRANSPORT`).
- Repo local config: `auth.email.enable_confirmations: true`, `otp_expiry: 3600`, `otp_length: 6`,
  `secure_password_change: false`, `double_confirm_changes: true`, `max_frequency: "1s"`; `auth.rate_limit.email_sent: 2`,
  `token_verifications: 30`, `sign_in_sign_ups: 30`, `token_refresh: 150`. Local settings say nothing about the hosted project.

---

## 3. Custom schema `intel` through the Data API

supabase-js reaches Postgres only through PostgREST over HTTPS, so `intel` must be exposed even if only the server
(secret key) uses it. An exposed schema is reachable by anyone holding the public publishable/anon key; protection is
three stacked checks: schema `USAGE`, object `GRANT`s, RLS. [docs: api/using-custom-schemas, api/securing-your-api]

### 3.1 Expose the schema

- Dashboard: Project Settings > API (`/dashboard/project/_/settings/api`) or Integrations > Data API > Settings
  (`/dashboard/project/_/integrations/data_api/settings`) > **Exposed schemas**: add `intel`. Same page: "Extra search path", "Max rows",
  and the "Automatically expose new tables" toggle.
- Management API [openapi]:

```bash
# Read. PAT permission: "Data API config" Read (fga data_api_config_read); OAuth scope rest:read
curl -s "https://api.supabase.com/v1/projects/$PROJECT_REF/postgrest" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"
# 200 -> { "db_schema": string, "max_rows": int, "db_extra_search_path": string,
#          "db_pool": int|null, "db_pool_acquisition_timeout": int|null, "db_pool_max_lifetime": int|null,
#          "db_pool_max_idletime": int|null, "jwt_secret"?: string }   (jwt_secret only with "Data API JWT secret" permission)

# Write. PAT permission: "Data API config" Read and write (fga data_api_config_write); OAuth scope rest:write
curl -s -X PATCH "https://api.supabase.com/v1/projects/$PROJECT_REF/postgrest" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "Content-Type: application/json" \
  -d '{"db_schema":"public,graphql_public,intel"}'
# PATCH body (all optional): db_schema string, db_extra_search_path string, max_rows 0..1000000,
#   db_pool 0..1000, db_pool_acquisition_timeout 0..60, db_pool_max_lifetime 0..3600, db_pool_max_idletime 0..60
```

  - `db_schema` is one comma-separated string (PostgREST `db-schemas`). **Always GET, append `intel`, PATCH**: the value is
    replaced as a whole and the other app depends on the existing entries. Exact stored formatting (spaces after commas) is **UNVERIFIED**.
  - **Order matters**: the first schema is the default profile for requests without a profile header. Keep `public` first and append `intel` last. [pgrst]
  - Leave `db_extra_search_path` alone (default `public,extensions`); do not add `intel` to it.
  - Whether PATCH restarts or hot-reloads PostgREST, and how long it takes, is **UNVERIFIED**; poll with a request using `Accept-Profile: intel`.
- Local CLI: `api.schemas` in `supabase/config.jsonc` (this repo already lists `["public","graphql_public","intel"]`; `public` and
  `storage` are always included), `api.extra_search_path`, `api.max_rows` (1000).
- After DDL, PostgREST needs a fresh schema cache. If a new table/function answers `PGRST205`/`PGRST202`, run
  `notify pgrst, 'reload schema';`. Automatic reload after DDL on hosted Supabase is **UNVERIFIED**. [pgrst]

### 3.2 Grants

A new schema has **no** grants for API roles. `service_role` bypasses RLS but not grants ("Missing GRANT -> permission error even for service_role").

Docs' permissive block (everything to every API role; relies entirely on RLS):

```sql
GRANT USAGE ON SCHEMA intel TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA intel TO anon, authenticated, service_role;
GRANT ALL ON ALL ROUTINES IN SCHEMA intel TO anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA intel TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA intel GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA intel GRANT ALL ON ROUTINES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA intel GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
```

Least-privilege variant for a server-first app (recommended; [inference] built from the same docs):

```sql
create schema if not exists intel;

-- Server (secret key) access
grant usage on schema intel to service_role;
grant all on all tables    in schema intel to service_role;
grant all on all sequences in schema intel to service_role;
grant execute on all routines in schema intel to service_role;
alter default privileges for role postgres in schema intel grant all on tables    to service_role;
alter default privileges for role postgres in schema intel grant all on sequences to service_role;
alter default privileges for role postgres in schema intel grant execute on routines to service_role;

-- Nothing for anon. Without USAGE on the schema every request as anon fails with
-- 42501 "permission denied for schema intel" [local-pg] (PostgREST: HTTP 401 for anon, 403 for a signed-in user).

-- Only if signed-in users query intel through the cookie-bound client (RLS-enforced), per table:
-- grant usage on schema intel to authenticated;
-- grant select, insert, update, delete on intel.<table> to authenticated;
```

- `alter default privileges ... for role postgres` only covers objects later created **by `postgres`** (migrations, SQL editor,
  Management API run as `postgres`). Objects created by another role need their own grants. Default privileges never change existing objects.
- Audit what the API roles can actually do:

```sql
select c.relname, c.relkind, c.relrowsecurity as rls,
       has_table_privilege('anon', c.oid, 'select')          as anon_select,
       has_table_privilege('authenticated', c.oid, 'select') as auth_select,
       has_table_privilege('service_role', c.oid, 'select')  as service_select
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'intel' and c.relkind in ('r', 'p', 'v', 'm');

select p.oid::regprocedure as fn, p.prosecdef as security_definer, p.provolatile, p.proconfig,
       has_function_privilege('anon', p.oid, 'execute')          as anon_exec,
       has_function_privilege('authenticated', p.oid, 'execute') as auth_exec
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'intel';

select has_schema_privilege('anon', 'intel', 'usage') as anon_usage,
       has_schema_privilege('authenticated', 'intel', 'usage') as auth_usage;

-- Default privileges for future objects, per creating role and schema ("(global)" = all schemas).
-- Adapted from the docs query; "Default privileges differ between projects". Run this on the shared project before relying on any default.
select d.defaclrole::regrole as creator,
       case when d.defaclnamespace = 0 then '(global)' else d.defaclnamespace::regnamespace::text end as schema,
       case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions'
                            when 'T' then 'types' when 'n' then 'schemas' end as object_type,
       case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end as grantee,
       string_agg(a.privilege_type, ', ' order by a.privilege_type) as privileges
from pg_default_acl d
cross join lateral aclexplode(d.defaclacl) a
group by 1, 2, 3, 4
order by 1, 2, 3, 4;
```

  Docs: the internal `supabase_admin` role also holds default privileges granting to `anon`, `authenticated`, `service_role`; and the
  docs' own query "leaves out the `execute` privilege that every new function receives through `PUBLIC`" (it is a built-in default,
  absent from `pg_default_acl` until someone alters it).

### 3.3 Client usage [auth-js-src / postgrest-js 2.120][docs]

```ts
import { createClient } from '@supabase/supabase-js'
import type { Database } from './database.types'

// Whole client bound to intel. The second generic is required for typing.
const db = createClient<Database, 'intel'>(url, key, { db: { schema: 'intel' } })
await db.from('jobs').select('id,status').eq('status', 'queued')
await db.rpc('claim_jobs', { p_worker: 'w1', p_limit: 5 })

// Or per call on any client
await supabase.schema('intel').from('jobs').select('*')
await supabase.schema('intel').rpc('claim_jobs', { p_worker: 'w1', p_limit: 5 })
```

- `SupabaseClientOptions.db = { schema?, timeout? (ms), urlLengthLimit? (default 8000), retry? }`.
- `rpc(fn, args, { head?, get?, count? })`: POST by default; `get: true` sends GET (only for STABLE/IMMUTABLE functions; runs in a read-only transaction).
- Raw HTTP: `GET/HEAD` use `Accept-Profile: intel`; `POST/PATCH/PUT/DELETE` (including `POST /rest/v1/rpc/<fn>`) use `Content-Profile: intel`.
- `max_rows` (default 1000) silently caps every read, including set-returning RPCs ("A hard limit to the number of rows PostgREST
  will fetch from a view, table, or function" [pgrst]): page with `.range(from, to)`; do not assume completeness.
- Built-in retries (supabase-js >= 2.102.0, on by default, exponential backoff) cover only `GET`/`HEAD`/`OPTIONS` on 503, 520 and
  network failures. `.rpc()` is POST and is **not** retried (good for non-idempotent claims; pass `{ get: true }` for read RPCs).
  Disable with `db: { retry: false }`. A hanging request is never retried: cap with `.abortSignal(AbortSignal.timeout(ms))`. [docs: api/automatic-retries-in-supabase-js]
- Types: `npx supabase gen types typescript --remote="$PROJECT_REF" --schema intel > src/lib/supabase/database.types.ts`
  (local stack: omit `--remote`), or Management API `GET /v1/projects/{ref}/types/typescript?included_schemas=intel` -> `{ "types": "..." }`.

Errors worth mapping [docs: api/rest/postgrest-error-codes]:

| Code | HTTP | Meaning here |
| --- | --- | --- |
| `PGRST106` | 406 | schema not in exposed list ("The schema must be one of the following: ...") |
| `42501` | 403 if authenticated, else 401 | missing grant or schema usage (hint names the GRANT); also RLS `with check` violations |
| `PGRST205` | 404 | table not in schema cache (wrong schema, or stale cache) |
| `PGRST202` | 404 | function not found for the given **argument names** (or stale cache) |
| `PGRST203` | 300 | overloaded function ambiguity |
| `PGRST116` | 406 | `.single()` got 0 or >1 rows (use `.maybeSingle()`) |
| `PGRST301` / `PGRST303` | 401 | invalid JWT / claims validation failed |
| `PGRST003` | 504 | timed out waiting for a PostgREST pool connection |
| `57014` | 500 | statement timeout (section 6.7) |
| `23505` / `23503` | 409 | unique / foreign-key violation |
| `P0001` | 400 | `raise exception` default code |

### 3.4 Functions (RPC) in an exposed schema: security

- Every function in an exposed schema that the request role may execute is callable at `/rest/v1/rpc/<name>`
  (POST body keys = argument names; GET allowed for non-volatile functions). Procedures are not supported. [pgrst]
- **Postgres grants EXECUTE to PUBLIC on every new function.** Docs: "Postgres grants `execute` to `PUBLIC` through a global
  default, and a revoke limited to one schema can't remove it." So `alter default privileges ... in schema intel revoke execute ... from public` does nothing.
  - Global fix (docs): `alter default privileges for role postgres revoke execute on functions from public;` It affects
    functions later created by `postgres` in **every** schema, i.e. also the other app's future functions. Risky on a shared project.
  - Safe fix: revoke per function in the same migration that creates it (template below) and verify with the audit query in 3.2.
  - Confirmed [local-pg]: after the per-schema revoke a newly created function still had
    `has_function_privilege('anon', ..., 'execute') = true`; after the global revoke it was `false`, while the per-schema
    `grant execute ... to service_role` default still applied. Functions that never got an explicit revoke
    (`rebuild_rollups`, `search_titles` in the test) stayed executable by `anon`/`authenticated` via PUBLIC.
  - A role also needs `USAGE` on schema `intel` to call anything in it, so not granting schema usage to `anon` (3.2) already blocks `anon`. `authenticated` is blocked the same way until it is granted usage.
- `security invoker` is the default and the recommendation. For `security definer`: "you must set `search_path = ''`" and schema-qualify
  every identifier; any role can call it by default, including `anon`; check authorization inside the body.
  RLS doc: "A `security definer` function in an exposed schema is callable over the Data API with the creator's privileges.
  Never create one in a schema listed under 'Exposed schemas'." Put definer helpers in a non-exposed schema (e.g. `intel_private`).
- Functions called only by the server with the secret key do not need `security definer`: `service_role` already has the table privileges and BYPASSRLS.
- "Overloaded functions aren't supported. Give every function a unique name."
- Advisor lints: `0011_function_search_path_mutable` (any function without a fixed `search_path`), `0028`/`0029`
  (`anon`/`authenticated_security_definer_function_executable`), `0031`/`0032` (dynamic SQL function executable).

```sql
create or replace function intel.touch_job(p_job_id uuid)
returns void
language sql
volatile                      -- writers must be VOLATILE: PostgREST runs STABLE/IMMUTABLE in a read-only transaction
security invoker
set search_path = ''
as $$
  update intel.jobs set heartbeat_at = now() where id = p_job_id;
$$;

revoke all on function intel.touch_job(uuid) from public, anon, authenticated;
grant execute on function intel.touch_job(uuid) to service_role;
```

### 3.5 Other exposure facts

- Existing projects: new objects in `public` still get automatic grants to `anon, authenticated, service_role`; Supabase
  announced changing the platform default so exposure becomes opt-in. Neither applies to `intel`, which starts with no grants.
- Views in an exposed schema run with the owner's rights unless created `with (security_invoker = true)` (section 4).
  Materialized views cannot have RLS (lint `0016_materialized_view_in_api`): keep them out of `intel` or grant only to `service_role`.
- Pre-request hook exists (`alter role authenticator set pgrst.db_pre_request = 'schema.fn'; notify pgrst, 'reload config';`)
  but it is project-wide: do not use on a shared project.
- GraphQL (`graphql_public`): pg_graphql lints `0026`/`0027` flag tables visible to `anon`/`authenticated`. With no grants to those
  roles `intel` should stay invisible there. **UNVERIFIED**.
- Whether Security Advisor lints with `public` in their name (e.g. `0013_rls_disabled_in_public`) also cover `intel` is **UNVERIFIED**; run the audit queries above regardless.

---

## 4. RLS practice today [docs: database/postgres/row-level-security, row-level-security-performance, ai-prompts/database-rls-policies]

Rules:
1. `alter table ... enable row level security` on **every** table in an exposed schema. RLS on + no policy = no rows for
   `anon`/`authenticated` (deny by default). Server-only tables: RLS on, zero policies, no grants to `anon`/`authenticated`
   (advisor reports `0008_rls_enabled_no_policy` at INFO level; expected).
2. Grants and policies are independent layers. Docs pattern: `revoke all on table t from anon, authenticated;` then grant back the minimum.
3. One policy per operation (`for select | insert | update | delete`). Avoid `for all`.
   - `select`: `using`. `insert`: `with check`. `update`: `using` **and** `with check`, and it also needs a `select` policy. `delete`: `using`.
4. Always `to authenticated` (or a specific role). Without `to`, the policy applies to `public`, so it is evaluated for `anon` too.
5. Wrap helper calls so they are evaluated once per statement (initPlan) instead of once per row:
   `(select auth.uid())`, `(select auth.jwt())`. Lint `0003_auth_rls_initplan` flags the unwrapped form.
6. `auth.uid()` is null for `anon`; never write `auth.uid() is null or ...`.
7. Index every column used in a policy (`user_id`, tenant id).
8. Avoid joins to the row's own table inside policies; prefer `team_id in (select team_id from intel.members where user_id = (select auth.uid()))`,
   or a `security definer` helper living in a **non-exposed** schema. Recursive policies raise `42P17`.
9. Never authorize on `auth.jwt() -> 'user_metadata'` (user-editable). `app_metadata` is safe but JWT claims are stale until the token refreshes (up to `jwt_exp`).
10. Still add explicit filters in queries (`.eq('user_id', userId)`): RLS is not a substitute for a predicate the planner can use.
11. Avoid several permissive policies for the same role + action (lint `0006_multiple_permissive_policies`); never `using (true)` for writes (lint `0024_permissive_rls_policy`).

```sql
create table intel.saved_searches (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  query      text not null,
  created_at timestamptz not null default now()
);
create index saved_searches_user_id_idx on intel.saved_searches (user_id);

alter table intel.saved_searches enable row level security;

revoke all on table intel.saved_searches from anon, authenticated;
grant select, insert, update, delete on table intel.saved_searches to authenticated;  -- plus: grant usage on schema intel to authenticated

create policy saved_searches_select_own on intel.saved_searches
  for select to authenticated using ((select auth.uid()) = user_id);
create policy saved_searches_insert_own on intel.saved_searches
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy saved_searches_update_own on intel.saved_searches
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy saved_searches_delete_own on intel.saved_searches
  for delete to authenticated using ((select auth.uid()) = user_id);
```

Bypass rules:
- `service_role` has `BYPASSRLS`: the secret/service_role key skips all policies, **only when the request has no user JWT** (1.2).
- Table owner (`postgres`) is not subject to RLS unless `alter table ... force row level security`. Hence:
  - views owned by `postgres` bypass RLS unless `create view intel.v with (security_invoker = true) as ...` (PG15+; lint `0010_security_definer_view`);
  - `security definer` functions owned by `postgres` bypass RLS.
- A `security_invoker` view that reads `auth.users` fails with `permission denied for table users`, even with the secret key
  over the Data API. Expose needed auth fields through an `intel` table or a definer function in a non-exposed schema.

Testing and debugging:

```sql
begin;
set local role authenticated;
set local request.jwt.claims to '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000001"}';
explain analyze select * from intel.saved_searches;   -- look for InitPlan on auth.uid()
rollback;
```

Observed with the table and policies above [local-pg]: user A sees only A's row; inserting a row for another `user_id` fails
with `42501`; `authenticated` without a `sub` sees 0 rows; `service_role` sees all rows; `explain` shows `InitPlan` feeding
`Index Cond: (user_id = $0)`; a plain view over the table returned all users' rows to `authenticated` while the
`security_invoker = true` view returned only the caller's row.

pgTAP: `supabase test new <name>`, `supabase test db`. Auto-enabling RLS on every new table is possible with an event trigger
(docs: database/postgres/event-triggers), but event triggers are database-wide: avoid on a shared project.

Realtime: not needed and disabled in the repo's local config. RLS only matters to Realtime for tables added to the
`supabase_realtime` publication: do not add `intel` tables to it.

---

## 5. Management API (`https://api.supabase.com`) [openapi][docs: platform/personal-access-tokens, reference/api]

### 5.1 Auth, tokens, limits

- Header: `Authorization: Bearer <token>`. `{ref}` = 20 lowercase letters (the subdomain of the project URL).
- Personal access tokens: create at `https://supabase.com/dashboard/account/tokens`. Tokens created in the Dashboard are
  **scoped by default** (chosen organizations, projects, permissions) and start with `sbp_fc`. Full-access tokens still
  exist and show a **Legacy** badge. A token never exceeds the account's own role. `supabase login` (browser flow) creates a full-access token.
- CLI picks up `SUPABASE_ACCESS_TOKEN` (takes precedence) or `supabase login --token`.
- Rate limit: **120 requests per minute** per user, per project or organization, per endpoint; exceeding returns 429 for the rest of the
  minute. Headers `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (seconds). Analytics/log endpoints: 30 per minute. All tokens of one user share the limits.
- OAuth-app scopes (for comparison): `auth:read|write`, `database:read|write`, `rest:read|write`, `secrets:read|write`, `projects:read|write`, ...

Scoped-token permissions needed for this project's tasks:

| Task | Endpoint | PAT permission (access) | `x-fga-permissions` |
| --- | --- | --- | --- |
| Run SQL | `POST /v1/projects/{ref}/database/query` | Database (Read only, or Read and write) | `database_read` or `database_write` |
| Run read-only SQL | `POST /v1/projects/{ref}/database/query/read-only` | Database (Read only) | `database_read` |
| Generate types | `GET /v1/projects/{ref}/types/typescript` | Database (Read only) | `database_read` |
| List / apply migrations | `GET` / `POST /v1/projects/{ref}/database/migrations` | Migrations (Read only / Read and write) | `database_migrations_read` / `_write` |
| Read / change Data API config | `GET` / `PATCH /v1/projects/{ref}/postgrest` | Data API config (Read only / Read and write) | `data_api_config_read` / `_write` |
| Read auth config | `GET /v1/projects/{ref}/config/auth` | Auth config (Read only) | `auth_config_read` |
| Change auth config | `PATCH /v1/projects/{ref}/config/auth` | **Auth config (Read and write) AND Project settings (Read and write)** | `auth_config_write` + `project_admin_write` |
| List API keys | `GET /v1/projects/{ref}/api-keys` | API keys (Read only); `?reveal=true` also needs API key secrets (Read only) | `api_gateway_keys_read` (+ `api_gateway_keys_secret_read`) |
| Advisors | `GET /v1/projects/{ref}/advisors/security`, `GET /v1/projects/{ref}/advisors/performance` | Advisors (Read only) | `advisors_read` |
| Health | `GET /v1/projects/{ref}/health` | Project settings (Read only) | |

### 5.2 Run SQL

```bash
curl -s -X POST "https://api.supabase.com/v1/projects/$PROJECT_REF/database/query" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"select extname, extversion from pg_extension order by 1","read_only":true}'
```

- Body: `{ "query": string (required), "parameters"?: any[], "read_only"?: boolean, "disable_statement_timeout"?: boolean }`.
  Spec text for the last one: default true; role/global timeouts still apply.
- Success is **HTTP 201**; the response body schema is not documented in the spec (rows as a JSON array is **UNVERIFIED**). Errors: 401, 403, 429, 500.
- Marked experimental + Beta ("subject to change or removal"). Runs as a privileged database role (`postgres`: **UNVERIFIED**).
- Use `parameters` for secret values (e.g. `select vault.create_secret($1, $2, $3)`) so they do not sit in the query text.
- Whether a token with only Database **Read only** is restricted to `read_only: true` queries is **UNVERIFIED**; assume a
  Read-only token might still be able to write unless tested, and use the dedicated endpoint below for guaranteed read-only.
- Read-only variant: `POST /v1/projects/{ref}/database/query/read-only`, body `{ query, parameters?, disable_statement_timeout? }`, 201.
  "Run a sql query as supabase_read_only_user. All entity references must be schema qualified."

### 5.3 API keys

- `GET /v1/projects/{ref}/api-keys?reveal=true` -> array of
  `{ api_key, id, type: "legacy" | "publishable" | "secret", prefix, name, description, hash, secret_jwt_template, inserted_at, updated_at }`.
  `reveal` is a boolean string (truthy: `true`, `1`, `yes`, `on`, `y`, `enabled`). Masking of secret values without it, and the
  `name` of the legacy entries (`anon` / `service_role` expected), are **UNVERIFIED**.
- `POST /v1/projects/{ref}/api-keys` body `{ type: "publishable" | "secret", name (^[a-z_][a-z0-9_]+$, 4..64 chars), description?, secret_jwt_template? }`.
- `GET | PATCH | DELETE /v1/projects/{ref}/api-keys/{id}`.
- `GET /v1/projects/{ref}/api-keys/legacy` -> `{ enabled }`; `PUT /v1/projects/{ref}/api-keys/legacy?enabled=true|false`.
- A dedicated secret key for this app (e.g. name `intel_server`) can be created and revoked without touching the other app's keys.

### 5.4 Auth config

- `GET /v1/projects/{ref}/config/auth` returns the full flat config. `PATCH` takes any subset (spec lists 236 properties; responses 200/401/402/403/429/500).
- **Read-only audit before building** (no change to the shared project), keys to inspect:
  `site_url`, `uri_allow_list`, `disable_signup`, `external_email_enabled`, `mailer_autoconfirm` (false = "Confirm email" on),
  `mailer_secure_email_change_enabled`, `mailer_otp_exp`, `mailer_otp_length`, `mailer_notifications_password_changed_enabled`
  (and the other `mailer_notifications_*_enabled`), `hook_send_email_enabled`, `hook_before_user_created_enabled`,
  `hook_custom_access_token_enabled`, `smtp_host`, `rate_limit_email_sent`, `rate_limit_verify`, `rate_limit_token_refresh`,
  `rate_limit_otp`, `jwt_exp`, `refresh_token_rotation_enabled`, `security_refresh_token_reuse_interval`,
  `security_update_password_require_reauthentication`, `security_update_password_require_current_password`,
  `security_captcha_enabled`, `security_sb_forwarded_for_enabled`, `sessions_timebox`, `sessions_inactivity_timeout`,
  `sessions_single_per_user`, `password_min_length`, `password_required_characters`, `password_hibp_enabled`.
- Exact key names and ranges [openapi]:
  - URLs: `site_url` (string), `uri_allow_list` (string; comma-separated list is how Auth parses it, exact API formatting **UNVERIFIED**).
    Patterns support `*`, `**`, `?`; Vercel previews: `https://*-<team-slug>.vercel.app/**`.
  - Sign-up: `disable_signup` (bool), `mailer_autoconfirm` (bool), `mailer_allow_unverified_email_sign_ins` (bool).
  - Tokens: `jwt_exp` 0..604800 (s), `mailer_otp_exp` >= 0 (s), `mailer_otp_length` 6..10, `refresh_token_rotation_enabled`,
    `security_refresh_token_reuse_interval` (s).
  - Email: `smtp_admin_email`, `smtp_host`, `smtp_port` (string), `smtp_user`, `smtp_pass`, `smtp_sender_name`,
    `smtp_max_frequency` 0..32767 (s); `mailer_subjects_*`, `mailer_templates_*_content`, `mailer_notifications_*_enabled`
    for `invite | confirmation | recovery | email_change | magic_link | reauthentication` and the notification kinds
    `password_changed | email_changed | phone_changed | mfa_factor_enrolled | mfa_factor_unenrolled | identity_linked | identity_unlinked`.
  - Rate limits (ints >= 1): `rate_limit_email_sent`, `rate_limit_sms_sent`, `rate_limit_verify`, `rate_limit_token_refresh`,
    `rate_limit_otp`, `rate_limit_anonymous_users`, `rate_limit_web3`.
  - Passwords: `password_min_length` 6..32767; `password_required_characters` (enum of charset strings, e.g.
    `abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789`, or empty); `password_hibp_enabled` (Pro and above).
  - Security: `security_sb_forwarded_for_enabled`, `security_captcha_enabled`, `security_captcha_provider` (`turnstile` | `hcaptcha`),
    `security_captcha_secret`, `security_manual_linking_enabled`, `security_update_password_require_reauthentication`,
    `security_update_password_require_current_password`.
  - Sessions (Pro and above): `sessions_timebox`, `sessions_inactivity_timeout`, `sessions_single_per_user`, `sessions_tags`.
  - Hooks: `hook_{send_email,send_sms,custom_access_token,before_user_created,after_user_created,mfa_verification_attempt,password_verification_attempt}_{enabled,uri,secrets}`.
  - Misc: `api_max_request_duration`, `db_max_pool_size`, `db_max_pool_size_unit` (`connections` | `percent`), `external_<provider>_*`.

```bash
# The one change this design may want. Shared impact: Auth starts honoring Sb-Forwarded-For on requests made with a
# secret key; callers that do not send the header are unaffected [inference].
curl -s -X PATCH "https://api.supabase.com/v1/projects/$PROJECT_REF/config/auth" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "Content-Type: application/json" \
  -d '{"security_sb_forwarded_for_enabled": true}'
```

### 5.5 PostgREST config

`GET | PATCH /v1/projects/{ref}/postgrest`: see 3.1 (`db_schema`, `db_extra_search_path`, `max_rows`, `db_pool*`).

### 5.6 Migrations

| Endpoint | Body / params | Result |
| --- | --- | --- |
| `GET /v1/projects/{ref}/database/migrations` | | `[{ version, name? }]` (applied history) |
| `POST /v1/projects/{ref}/database/migrations` | `{ query (required), name?, rollback? }`, optional header `Idempotency-Key` | applies SQL and records it |
| `PUT /v1/projects/{ref}/database/migrations` | same body | records ("upserts") without applying |
| `DELETE /v1/projects/{ref}/database/migrations?gte=<version>` | | rolls back and removes from history |
| `GET`, `PATCH /v1/projects/{ref}/database/migrations/{version}` | PATCH `{ name?, rollback? }` | `{ version, name, statements[], rollback[], created_by, idempotency_key }` |

CLI equivalents [docs: deployment/database-migrations]: files `supabase/migrations/<timestamp>_name.sql`; `supabase migration new <name>`,
`supabase migration up` (local), `supabase db reset` (local), `supabase db push --remote` (`--include-seed`, `--yes`),
`supabase migration list --remote`, `supabase migration repair --status applied|reverted <version> --remote`, `supabase db pull --remote`.
History table: `supabase_migrations.schema_migrations`. `supabase link` with a scoped token needs Project settings + API keys + API key secrets (Read only).

Shared-project cautions:
- The remote history may already hold the other app's migrations. `db push` compares local files with remote history and
  demands `migration repair` on mismatch: never "repair" away the other app's entries. Applying this app's SQL through
  `POST .../database/migrations` or `.../database/query` avoids the comparison. [inference]
- This repo's files are named `0001_core.sql` ... `0007_seed.sql`, not `<timestamp>_name.sql`. Whether CLI 3.x accepts and orders
  them, and what `version` it records, is **UNVERIFIED**. Version collisions with the other app's history are possible with short numeric prefixes.
- Database token access (PAT as Postgres password; public alpha, needs Postgres 17.6.1.081+ and SSL enforcement) exists as
  another path for direct connections; not needed here.

### 5.7 Advisors, types, health

- `GET /v1/projects/{ref}/advisors/security` (optional `?lint_type=sql`) and `GET /v1/projects/{ref}/advisors/performance` (experimental).
  Response shape below. Filter client-side on `metadata.schema == "intel"`; the rest belongs to the other app.

```jsonc
{
  "lints": [
    {
      "name": "function_search_path_mutable",       // spec enum, no numeric prefix (docs pages use 0011_function_search_path_mutable)
      "title": "...",
      "level": "WARN",                               // "ERROR" | "WARN" | "INFO"
      "facing": "EXTERNAL",
      "categories": ["SECURITY"],                    // "SECURITY" | "PERFORMANCE" | "HEALTH"
      "description": "...",
      "detail": "...",
      "remediation": "<url>",
      "metadata": {                                  // optional object
        "schema": "intel", "name": "...", "entity": "...",
        "type": "function",                          // table | view | materialized view | foreign table | auth | function | extension | compliance | health
        "fkey_name": "...", "fkey_columns": []
      },
      "cache_key": "...",
      "observed_at": "..."                           // optional
    }
  ]
}
```

  `name` enum in the spec includes: `unindexed_foreign_keys`, `auth_users_exposed`, `auth_rls_initplan`, `no_primary_key`, `unused_index`,
  `multiple_permissive_policies`, `policy_exists_rls_disabled`, `rls_enabled_no_policy`, `duplicate_index`, `security_definer_view`,
  `function_search_path_mutable`, `rls_disabled_in_public`, `extension_in_public`, `rls_references_user_metadata`,
  `materialized_view_in_api`, `foreign_table_in_api`, `unsupported_reg_types`, `auth_otp_long_expiry`, `auth_otp_short_length`,
  `auth_leaked_password_protection`, `auth_password_policy_missing`, `leaked_service_key`, plus platform health checks.
  `extension_in_public` is a reason to install extensions into schema `extensions`, not `public`.

- `POST /v2/projects/{ref}/advisors/run` body `{ "data": { "type": "project_advisors", "attributes": { "lints": [{ "name": "..." }] } } }` (1..15 lints).
- Lint names seen in docs: `0001_unindexed_foreign_keys`, `0003_auth_rls_initplan`, `0006_multiple_permissive_policies`,
  `0008_rls_enabled_no_policy`, `0010_security_definer_view`, `0011_function_search_path_mutable`, `0013_rls_disabled_in_public`,
  `0016_materialized_view_in_api`, `0019_insecure_queue_exposed_in_api`, `0021_fkey_to_auth_unique`, `0023_sensitive_columns_exposed`,
  `0024_permissive_rls_policy`, `0028_anon_security_definer_function_executable`, `0029_authenticated_security_definer_function_executable`; auth lint `auth_otp_long_expiry`.
- `GET /v1/projects/{ref}/types/typescript?included_schemas=intel` -> `{ "types": "<file contents>" }`.
- `GET /v1/projects/{ref}/health?services=auth,db,rest&timeout_ms=...` -> `[{ "name", "status": "COMING_UP"|"ACTIVE_HEALTHY"|"UNHEALTHY", ... }]`.
- `GET /v1/projects/{ref}/database/openapi?schema=intel` (PostgREST OpenAPI for one schema); `GET /v1/projects/{ref}/database/context` (experimental metadata).
- `GET | PATCH /v1/projects/{ref}/config/database/postgres` (Postgres settings), `GET | PUT /v1/projects/{ref}/pgsodium` (Vault root key).

---

## 6. Postgres features

### 6.1 Availability [supabase/postgres repo test fixtures; docs: database/extensions]

- Supported majors: 15, 17 (and OrioleDB-17). Repo local config: `db.major_version: 17`. The hosted project's version is **UNVERIFIED**.
- Shipped with the image: `pg_cron`, `pg_net`, `supabase_vault`, `pgmq`, `pg_trgm`, `unaccent`, `fuzzystrmatch`, `btree_gin`, `pgcrypto`,
  `pg_stat_statements`, `vector`, `pgtap`, `http`. `pg_cron` is not enabled by default. There is no dedicated Supabase docs page for `pg_trgm`.
- Check the shared project before `create extension` (the other app may already use them; extensions are database-global):

```sql
select extname, extversion, extnamespace::regnamespace as schema
from pg_extension where extname in ('pg_cron', 'pg_net', 'supabase_vault', 'pg_trgm', 'pgmq', 'unaccent');
```

```sql
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;
create extension if not exists pg_net with schema extensions;   -- creates schema "net"; not relocatable
create extension if not exists pg_trgm with schema extensions;
```

Dropping `pg_cron` deletes all jobs; dropping `pg_net` deletes queued requests. Never drop on a shared project.

### 6.2 pg_cron (Supabase Cron) [docs: cron/quickstart, database/extensions/pg_cron]

- `select cron.schedule('job-name', '* * * * *', $$ <sql> $$);` Scheduling an existing name updates that job. Names are case-sensitive,
  cannot be renamed, and are **project-global**: prefix with `intel-`.
- Schedules: 5-field cron in GMT, or `'N seconds'` with N 1..59 (Postgres >= 15.1.1.61). Cron syntax minimum is one minute.
- Docs guidance: at most 8 jobs running concurrently, each under 10 minutes.
- Inspect:

```sql
select jobid, jobname, schedule, active, username, command from cron.job where jobname like 'intel-%';

select jobid, runid, status, return_message, start_time, end_time
from cron.job_run_details
where jobid = (select jobid from cron.job where jobname = 'intel-tick')
order by start_time desc limit 10;
```

- Disable / enable / remove:

```sql
select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'intel-tick'), active := false);
select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'intel-tick'), active := true);
select cron.unschedule('intel-tick');   -- deletes the job; its run history stays
```

  Signature: `cron.alter_job(job_id bigint, schedule text default null, command text default null, database text default null, username text default null, active boolean default null)`.
- `cron.job_run_details` is never cleaned automatically (one row per run: 1440 rows/day for a minutely job). On a shared
  project scope the cleanup to this app's jobs:

```sql
select cron.schedule('intel-cron-history-cleanup', '17 3 * * *', $$
  delete from cron.job_run_details
  where end_time < now() - interval '7 days'
    and jobid in (select jobid from cron.job where jobname like 'intel-%')
$$);
```

- `status = 'succeeded'` in `cron.job_run_details` only means the SQL ran (the request was queued). The HTTP outcome is in `net._http_response`.

### 6.3 pg_net + Vault: HTTPS POST with a secret header every minute [docs: database/extensions/pg_net, database/vault, functions/schedule-functions]

```sql
-- One-time, out of band (SQL editor or Management API with "parameters"). Never commit secret values to migrations.
select vault.create_secret('https://app.example.com', 'intel_app_url', 'Base URL of the intel app');
select vault.create_secret('<CRON_SECRET value>', 'intel_cron_secret', 'Bearer secret for /api/cron/*');

select cron.schedule('intel-tick', '* * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'intel_app_url') || '/api/cron/tick',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'intel_cron_secret')
    ),
    body := jsonb_build_object('source', 'pg_cron', 'scheduled_at', now()),
    timeout_milliseconds := 10000
  ) as request_id;
$$);
```

- `net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{"Content-Type": "application/json"}', timeout_milliseconds int default 2000) returns bigint`.
  Asynchronous: returns a request id; the request is sent after the transaction commits. Also `net.http_get`, `net.http_delete`. No PUT/PATCH; POST bodies are JSON only.
- **Default timeout is 2 s.** A slower route shows `timed_out = true` although the route may still have run. Make the cron route
  answer fast and idempotently, and pass `timeout_milliseconds` explicitly. Upper bound of that parameter: **UNVERIFIED**. No automatic retries.
- Results:

```sql
select id, status_code, timed_out, error_msg, created, left(content, 200) as body
from net._http_response order by created desc limit 20;
```

  Responses are kept 6 hours (`pg_net.ttl`), in unlogged tables (lost on crash). Throughput about 200 requests/s.
- **Secret exposure:** "Any role that can log in to your database can read the secret key while the request waits. `pg_net` writes the
  decrypted key to `net.http_request_queue` until it sends the request." `net` grants `USAGE` to `PUBLIC`, but `net` is not exposed
  through the Data API and `anon`/`authenticated` are `NOLOGIN`. Still: use a dedicated `CRON_SECRET`, never the Supabase secret key, and
  verify it in the route with a constant-time compare.
- Vault: `vault.create_secret(secret, unique_name?, description?) returns uuid`; read
  `select decrypted_secret from vault.decrypted_secrets where name = '...'`; rotate with
  `select vault.update_secret(id, 'new value');` (also name/description); delete from `vault.secrets`. Names are unique project-wide: prefix `intel_`.
  Secrets are encrypted at rest and in backups; the `cron.job.command` text holds only the lookup, not the value.
- Alternative trigger sources (Vercel Cron etc.) are outside this note.

### 6.4 Job claiming with `FOR UPDATE SKIP LOCKED` via supabase-js

PostgREST semantics that shape this [pgrst: transactions]: every HTTP request is exactly one transaction (READ COMMITTED);
`GET`/`HEAD` and `POST` to STABLE/IMMUTABLE functions run READ ONLY; `POST` to a VOLATILE function runs READ WRITE. Row locks
therefore end when the RPC returns: the claim must be persisted as data (status + lease). [inference]

```sql
create table intel.jobs (
  id           uuid primary key default gen_random_uuid(),
  kind         text not null,
  payload      jsonb not null default '{}'::jsonb,
  status       text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  run_at       timestamptz not null default now(),
  attempts     int not null default 0,
  max_attempts int not null default 5,
  locked_by    text,
  locked_until timestamptz,
  heartbeat_at timestamptz,
  last_error   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index jobs_queued_idx  on intel.jobs (run_at)       where status = 'queued';
create index jobs_running_idx on intel.jobs (locked_until) where status = 'running';
alter table intel.jobs enable row level security;           -- no policies: service_role only

create or replace function intel.claim_jobs(p_worker text, p_limit int default 1, p_lease_seconds int default 300)
returns setof intel.jobs
language sql
volatile
security invoker
set search_path = ''
as $$
  with picked as (
    select j.id
    from intel.jobs j
    where (j.status = 'queued'  and j.run_at <= now())
       or (j.status = 'running' and j.locked_until < now())   -- lease expired: reclaim
    order by j.run_at
    limit greatest(p_limit, 0)
    for update skip locked
  )
  update intel.jobs j
     set status = 'running',
         attempts = j.attempts + 1,
         locked_by = p_worker,
         locked_until = now() + make_interval(secs => p_lease_seconds),
         updated_at = now()
    from picked
   where j.id = picked.id
  returning j.*;
$$;

revoke all on function intel.claim_jobs(text, int, int) from public, anon, authenticated;
grant execute on function intel.claim_jobs(text, int, int) to service_role;
```

```ts
const { data: jobs, error } = await db.rpc('claim_jobs', { p_worker: workerId, p_limit: 5, p_lease_seconds: 300 })
// POST /rest/v1/rpc/claim_jobs, Content-Profile: intel. Argument keys must equal the SQL parameter names (else PGRST202).
```

- Checked [local-pg] (plain SQL sessions, not through PostgREST): with 3 due jobs, `claim_jobs('w1', 2)` returned 2, the next call 1,
  the next 0; a job whose `locked_until` had passed was reclaimed with `attempts = 2`; with one session holding its claim
  transaction open, a second concurrent call returned the other rows immediately (no blocking, no duplicate).
- Completion, failure and heartbeat are separate guarded updates (`... where id = $1 and locked_by = $2 and status = 'running'`),
  each its own request/transaction. A crashed worker's job is reclaimed when `locked_until` passes; enforce `attempts < max_attempts` in the app or the function.
- The docs themselves use `for update skip locked` in a dequeue function (Send Email Hook guide).
- Built-in alternative: Supabase Queues (`pgmq`) with `supabase.schema('pgmq_public').rpc('send' | 'read' | 'pop' | 'archive' | 'delete', ...)`.
  It requires exposing `pgmq_public` project-wide and RLS on `pgmq.q_*` tables (lint `0019_insecure_queue_exposed_in_api`); heavier footprint on a shared project.

### 6.5 Advisory locks through PostgREST [inference from pgrst transaction/pool semantics; not in a Supabase doc]

- **Session-level** locks (`pg_advisory_lock`, `pg_try_advisory_lock`) are unsafe: PostgREST multiplexes requests over a connection
  pool, so the lock stays with a pooled connection after the HTTP request ends, later unrelated requests on that connection
  "own" it, and the unlock call may land on a different connection.
- **Transaction-level** locks (`pg_advisory_xact_lock`, `pg_try_advisory_xact_lock`) are safe but only span one RPC call. Useful
  for "only one concurrent executor of this function body".
- Mutual exclusion across HTTP requests (e.g. overlapping cron ticks) needs a lease row
  (`update intel.locks set holder = $1, expires_at = now() + interval '2 min' where name = $2 and expires_at < now() returning *`).

### 6.6 Search: pg_trgm and full-text [docs: database/full-text-search; ai/keyword-search]

```sql
-- Full-text: weighted generated column + GIN
alter table intel.posts add column fts tsvector generated always as (
  setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
  setweight(to_tsvector('english', coalesce(body, '')), 'B')
) stored;
create index posts_fts_idx on intel.posts using gin (fts);

-- Trigram: fuzzy / substring (ILIKE '%x%') on short text
create index posts_title_trgm_idx on intel.posts using gin (title extensions.gin_trgm_ops);
```

```ts
await db.from('posts').select('id,title').textSearch('fts', userQuery, { type: 'websearch', config: 'english' }) // websearch_to_tsquery
```

- `textSearch` types: `plain`, `phrase`, `websearch` (safe for raw user input). Ranking (`ts_rank`) and prefix matching (`to_tsquery('lit:*')`)
  need an RPC that returns ranked rows.
- Trigram similarity operators (`%`, `<->`, `similarity()`) are not expressible as PostgREST filters: wrap them in an RPC. `ilike` filters can use the trigram GIN index.
- If `pg_trgm` lives in schema `extensions`, functions with `set search_path = ''` must reference `extensions.similarity(...)` and
  `operator(extensions.%)`; the index needs `extensions.gin_trgm_ops`. All three forms ran [local-pg]. Which schema the hosted
  project's `pg_trgm` is (or would be) installed in is **UNVERIFIED**.
- Generated-column expressions must be immutable: use the two-argument `to_tsvector('english', ...)`.

### 6.7 Timeouts [docs: database/postgres/timeouts][pgrst]

| Role | Default `statement_timeout` |
| --- | --- |
| `anon` | 3 s |
| `authenticated` | 8 s |
| `service_role` | none set; **falls back to `authenticator`'s 8 s** |
| `postgres` | none; global cap 2 min |

- "Dashboard and Client queries have a max-configurable timeout of 60 seconds."
- Changing a role's timeout is database-global (affects the other app): `alter role service_role set statement_timeout = '30s'; notify pgrst, 'reload config';`.
- Preferred, scoped to one function: PostgREST hoists function-level settings to the transaction
  (`db-hoisted-tx-settings` default: `statement_timeout, plan_filter.statement_cost_limit, default_transaction_isolation`):

```sql
create or replace function intel.rebuild_rollups() returns void
language plpgsql volatile security invoker
set search_path = ''
set statement_timeout to '45s'
as $$ begin /* ... */ end $$;
```

- A session `set statement_timeout` sent through the Data API has no effect (each request is its own transaction on a pooled connection).
- Timeout error: SQLSTATE `57014` ("canceling statement due to statement timeout"). Pool exhaustion: `PGRST003` (504).
- supabase-js side: `db.timeout` (ms) client option and `.abortSignal(AbortSignal.timeout(ms))` abort the HTTP call; whether the
  SQL statement is cancelled server-side is **UNVERIFIED**, so design mutations to be idempotent.
- Long work (> 60 s) does not belong in a Data API call: split it into job steps (6.4) or run it inside pg_cron (which runs as its scheduling role, outside PostgREST).

### 6.8 Connections

- Data API: HTTPS only (`https://<ref>.supabase.co/rest/v1`), no connection string, no pool management in the app; PostgREST holds its own
  pool (`db_pool`, 5.5). This is the only path this app needs.
- Direct Postgres `db.<ref>.supabase.co:5432` is IPv6 unless the IPv4 add-on is bought. Shared pooler (Supavisor):
  session mode `aws-<n>-<region>.pooler.supabase.com:5432`, transaction mode `:6543` (IPv4; no prepared statements in transaction mode).
  Dedicated pooler (PgBouncer) on paid plans. Serverless code using a Postgres driver should use transaction mode with tiny pools.
- No multi-statement transactions from supabase-js: anything that must be atomic goes into one SQL function (one RPC = one transaction).

---

## 7. Account deletion and data export

### 7.1 Foreign keys to `auth.users` [docs: auth/managing-user-data, database/postgres/cascade-deletes]

```sql
create table intel.profiles (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);
-- child tables: user_id uuid not null references auth.users (id) on delete cascade  + index on user_id
```

- Reference only the primary key of Supabase-managed tables (`auth.users.id`); other auth objects "may change at any time".
- `ON DELETE` options: `CASCADE`, `RESTRICT`, `SET NULL`, `SET DEFAULT`, `NO ACTION` (default; blocks the delete). Any `intel` FK to
  `auth.users` that is not `CASCADE`/`SET NULL` makes user deletion fail **for the other app too** (Dashboard and API return a database error).
  Both behaviours ran [local-pg]: the `CASCADE` child rows disappeared with the user; a default (`NO ACTION`) FK blocked the delete with `23503`.
- Index every referencing column (lint `0001_unindexed_foreign_keys`); cascades without an index scan the child table per deleted user.
- Avoid triggers on `auth.users` in a shared project: a failing trigger blocks sign-ups for both apps (`Database error saving new user`).
  If unavoidable: `security definer set search_path = ''`, function in a non-exposed schema, exception-safe body. Prefer lazily creating `intel` rows on first sign-in. [inference]

### 7.2 Deleting

| Intent | How | Effect |
| --- | --- | --- |
| Leave this app only (identity keeps working in the other app) | delete the user's rows in `intel` (one SQL function, `service_role` only) | auth user untouched |
| Delete the whole identity | `auth.admin.deleteUser(userId)` (hard) | `auth.users` row gone; `intel` rows removed by `ON DELETE CASCADE`; the other app loses the user as well |
| Soft delete | `auth.admin.deleteUser(userId, true)` | row kept with `deleted_at` and obfuscated email; **cascades do not fire**; irreversible; `intel` data must be deleted separately |

```ts
'use server'
export async function deleteMyIntelDataAction() {
  const supabase = await createSessionClient()
  const { data, error } = await supabase.auth.getUser()        // fresh server check before a destructive action
  if (error || !data.user) redirect('/login')
  const admin = createServiceClient()
  const { error: rpcError } = await admin.rpc('delete_user_data', { p_user_id: data.user.id }) // intel.delete_user_data
  if (rpcError) throw rpcError
  await supabase.auth.signOut({ scope: 'local' })
  redirect('/goodbye')
}
// Full identity deletion instead: await admin.auth.admin.deleteUser(data.user.id)
```

- Require recent authentication yourself (e.g. re-enter password via `signInWithPassword` on a throwaway non-persisting client) before deletion. [inference]
- After a hard delete the user's access token still validates locally until `exp` (`getClaims()` passes; `getUser()` returns an
  error). `intel` rows are gone, so RLS-scoped reads return nothing, but server code must not assume a profile row exists.
- "You cannot delete a user if they are the owner of any objects in Supabase Storage" (relevant if the other app uses Storage).
- Big cascades run in the Auth server's transaction and are subject to its timeouts: for heavy users delete `intel` data in batches first, then the auth user. [inference]

### 7.3 Export

- App-level export = `select` from each `intel` table filtered by `user_id` with the service client (or one SQL function returning
  `jsonb`), paginated past `max_rows` (1000). Auth-side fields come from `auth.admin.getUserById(id)` (email, created_at,
  last_sign_in_at, user_metadata, identities).
- The `auth` schema is not exposed to the Data API and API roles have no privileges on it; `select * from auth.users` works only through
  SQL (Dashboard, Management API, or a definer function in a non-exposed schema).
- GDPR: shared-responsibility model; DPA at `supabase.com/legal/dpa`. [docs: security/gdpr-compliance]

---

## 8. UNVERIFIED (needs the live project, or not stated in current docs)

Live-project state (requires authenticated read access; none was used):
- JWT signing: legacy HS256 secret vs asymmetric keys (decides whether `getClaims()` is local or a network call).
- Whether new-format API keys exist on the project; whether legacy keys are still enabled.
- Current auth config: `mailer_autoconfirm`, `mailer_otp_exp`, `mailer_notifications_*_enabled`, hooks, SMTP provider, CAPTCHA,
  password rules, `security_update_password_require_*`, rate limits, session settings, `jwt_exp`.
- Postgres major/minor version; which extensions are already installed; existing `cron.job` names, Vault secret names, exposed schemas,
  default privileges, existing triggers on `auth.users`, existing migration history.

Not confirmed in current docs:
- Exact string format of `db_schema` and `uri_allow_list` in the Management API (comma-separated assumed), and PostgREST reload behaviour/latency after `PATCH /postgrest`.
- Automatic PostgREST schema-cache reload after DDL on hosted projects.
- `POST /database/query`: response body shape (spec documents only status 201), executing role, and whether a Database Read-only
  token is limited to read-only statements.
- CLI 3.x handling of non-timestamp migration filenames (`0001_core.sql`) and `db push` behaviour against a history containing another app's migrations.
- PostgREST version deployed on the project (PostgREST docs read were `main`); details such as hoisted settings could differ on old versions.
- Maximum `timeout_milliseconds` for `pg_net`; behaviour of the HTTP target after pg_net gives up.
- `pg_trgm` availability was confirmed only from the supabase/postgres repository test fixtures, not from a docs page.
- Whether advisor lints scoped to `public` by name also evaluate `intel`; whether pg_graphql exposes `intel` tables.
- Whether the `amr` `recovery` entry persists across token refreshes.
- Hosted Auth may run an older build than the `master` source read here; source-derived behaviours (2.2, 2.3, 2.5, 2.7, 2.8) should be
  confirmed with one integration test each against the local stack or a staging project, especially: password ignored for existing unconfirmed
  users, `email_change_new` hash mismatch, unconfirmed-password wipe on recovery verify, `current_password_*` codes.
- Advisory-lock and SKIP LOCKED guidance (6.4, 6.5) is derived from PostgREST transaction semantics, not from a Supabase document.

---

## 9. Sources (all fetched 2026-12-11 unless noted)

Supabase docs (`https://supabase.com/docs/<path>.md`):
`guides/auth/server-side/creating-a-client`, `guides/auth/server-side/advanced-guide`, `guides/ai-tools/ai-prompts/nextjs-supabase-auth`,
`guides/getting-started/api-keys`, `guides/getting-started/migrating-to-new-api-keys`, `guides/auth/signing-keys`, `guides/auth/jwts`,
`guides/auth/jwt-fields`, `guides/auth/sessions`, `guides/auth/signout`, `guides/auth/passwords`, `guides/auth/password-security`,
`guides/auth/auth-email-passwordless`, `guides/auth/auth-email-templates`, `guides/auth/auth-smtp`, `guides/auth/auth-hooks`,
`guides/auth/auth-hooks/send-email-hook`, `guides/auth/rate-limits` (+ `/change`, `/ip-forwarding`), `guides/auth/redirect-urls`,
`guides/auth/debugging/error-codes`, `guides/auth/managing-user-data`, `guides/auth/users`, `guides/auth/testing-auth-flows`,
`guides/api/using-custom-schemas`, `guides/api/securing-your-api`, `guides/api/rest/postgrest-error-codes`, `guides/api/rest/generating-types`,
`guides/database/functions`, `guides/database/postgres/row-level-security`, `guides/database/postgres/row-level-security-performance`,
`guides/database/postgres/roles`, `guides/database/postgres/timeouts`, `guides/database/postgres/cascade-deletes`, `guides/database/views`,
`guides/database/vault`, `guides/database/extensions/pg_cron`, `guides/database/extensions/pg_net`, `guides/database/extensions/pgmq`,
`guides/database/full-text-search`, `guides/database/connecting-to-postgres`, `guides/cron`, `guides/cron/quickstart`, `guides/cron/install`,
`guides/queues`, `guides/functions/schedule-functions`, `guides/deployment/database-migrations`, `guides/deployment/going-into-prod`,
`guides/security/production-checklist`, `guides/security/gdpr-compliance`, `guides/observability/advisors`,
`guides/platform/personal-access-tokens`, `guides/platform/database-token-access`, `guides/local-development/cli/config`.

Other primary sources:
- Management API OpenAPI: `https://api.supabase.com/api/v1-json`; rate limits from `https://supabase.com/docs/reference/api/introduction`.
- supabase/auth `master`: `internal/api/{api,mail,verify,token,user,logout,admin,signup,middleware,password}.go`, `internal/api/apierrors/errorcode.go`,
  `internal/models/{user,one_time_token,sessions}.go`, `internal/crypto/crypto.go`, `internal/mailer/templatemailer/templatemailer.go`, `internal/conf/configuration.go`.
- Installed packages: `node_modules/@supabase/ssr` 0.12.7 (`src/createServerClient.ts`, `src/cookies.ts`, `src/types.ts`, `src/utils/*`),
  `node_modules/@supabase/auth-js` 2.120.0 (`src/GoTrueClient.ts`, `src/GoTrueAdminApi.ts`, `src/lib/types.ts`, `src/lib/errors.ts`).
- Next.js 16.5.1 bundled docs (`node_modules/next/dist/docs`) and `dist/compiled/@edge-runtime/cookies/index.d.ts`.
- PostgREST `main`: `docs/references/{transactions,api/functions,api/schemas,configuration}.rst`, `CHANGELOG.md`.
- supabase/postgres `develop`: `README.md`, `nix/tests/expected/z_17_ext_interface.out`.
- Resend: `https://resend.com/docs/send-with-supabase-smtp`, `https://resend.com/docs/send-with-smtp`.
