# Next.js 16.5.1 conventions: Cache Components + Partial Prefetching (build-verified)

Verified 2026-12-11 for this repository's stack: Next.js 16.5.1 (Turbopack, App Router, `src/`), React 19.3.1,
Tailwind CSS 4.3.3 (`@tailwindcss/turbopack`), TypeScript 5.9.3 strict, ESLint 10.16.0 + `eslint-config-next` 16.5.1,
Node 22, with `cacheComponents: true` and `partialPrefetching: true` in `next.config.ts`.

**How this was verified**

- A throwaway spike app was built outside the repository from a copy of this repository's scaffold (same dependency
  versions, `next.config.ts`, `tsconfig.json`, `eslint.config.mjs`). It implements every pattern in section 3.
  Final state: `next build` exit 0, `next typegen && tsc --noEmit` exit 0, `eslint .` exit 0, 38/38 browser checks
  against `next start`, zero server-log errors.
- About 50 deliberate mistakes and probes were built or run to capture the exact errors in section 5.
- Tags: `[B]` verified by `next build` (plus `tsc`, `eslint`). `[R]` verified at runtime with curl against `next start`
  (local production server). `[P]` verified in a real browser (Playwright, Chromium) against `next start`.
  `[D]` stated by the docs bundled with the installed package (`node_modules/next/dist/docs/`) or another primary
  doc, not run. `UNVERIFIED` = neither (collected in section 9).
- Nothing was verified on Vercel. Everything ran on the Node server locally (`next build` + `next start`, `next dev`).
- No credentials or external services were used. The Supabase observations used `@supabase/ssr` 0.12.7 and
  `@supabase/supabase-js` 2.120.0 (the versions installed in this repository) with a fake local URL and a fake
  key, only to observe what the SDK does inside Next rendering.

## 0. Facts that shape the code

1. **Request data is only legal below a Suspense boundary.** `cookies()`, `headers()`, `params` (without
   `generateStaticParams`), `searchParams`, uncached `fetch`/database calls, timers, `connection()` and `io()` at the
   top level of a page or layout fail `next build` `[B]`. Layouts and pages are synchronous shells; async children
   render inside `<Suspense>` (or under a `loading.tsx`).
2. **Pages cannot produce a real redirect or 404 at request time.** `redirect()` and `notFound()` called while
   rendering a page return **HTTP 200** (client-side redirect, or not-found UI plus `noindex`), even in a blocking
   page with `export const instant = false` `[R]`. Real `307`/`404` come from `proxy.ts`, Route Handlers, Server
   Actions (`303`), unmatched URLs, and prerendered or stored pages `[R]`. See section 4.
3. **Reading time or randomness after `cookies()` logs an error on every request** when `partialPrefetching` is on,
   although `next build` passes `[R]`. The Supabase server client does exactly this as soon as it is created with a
   session cookie present `[R]`. Fix: `await io()` (from `next/cache`) before creating the client. Section 3h.
4. **Route segment configs `dynamic`, `revalidate`, `runtime`, `fetchCache`, `dynamicParams` are build errors**
   (`dynamic`, `revalidate`, `runtime` `[B]`; `fetchCache`, `dynamicParams` `[D]`). Still valid: `maxDuration`,
   `instant`, `prefetch`, `generateStaticParams`, `metadata`/`generateMetadata`, `viewport`.
5. **A `GET` Route Handler that reads no request data is prerendered at build time**, silently, with environment
   variables frozen at build `[R]`. Reading `request.headers`/`request.url`/`cookies()` or calling `await io()` makes it
   request-time `[B][R]`. Check the route table marker.
6. **`middleware.ts` is `proxy.ts`** (`src/proxy.ts`, export `proxy`, Node.js runtime only) `[B][R]`.
7. **Caching is opt-in with `'use cache'` + `cacheLife()` + `cacheTag()`** (all from `next/cache`). `revalidateTag`
   takes two arguments; `updateTag` and `refresh` work only in Server Actions `[B][R]`.
8. **Typed route props are globals**: `PageProps<'/blog/[slug]'>`, `LayoutProps<'/'>`,
   `RouteContext<'/api/jobs/[id]'>`. They exist only after `next typegen`, `next build` or `next dev` has run `[B]`.
9. **ESLint (`react-hooks/purity`) rejects `Date.now()`, `new Date()`, `Math.random()` in component bodies** `[B]`.
   Put them in plain helpers (`src/lib/time.ts`) and still follow fact 3.
10. **`error.tsx` receives `{ error: unknown, retry }`** (`retry` stable since 16.3; `reset` still exists) `[B][D]`.

## 1. Model

`cacheComponents: true` means: everything is rendered at request time unless it can be prerendered, and the build
proves which is which.

| Kind of work | Examples | Where it may run |
|---|---|---|
| Deterministic | synchronous code, module imports, results of `'use cache'` functions | Anywhere. Becomes part of the static shell. |
| Runtime data | `cookies()`, `headers()`, `searchParams`, `params` without `generateStaticParams`, `useSearchParams()` | Only below `<Suspense>` / `loading.tsx`, or inside `'use cache: private'`. |
| Uncached IO | `fetch()` without caching, database queries, `setTimeout` waits, `connection()`, `io()` | Only below `<Suspense>` / `loading.tsx`, or inside `'use cache'`. |
| Unstable sync values | `Date.now()`, `new Date()`, `Math.random()`, `crypto.randomUUID()` | After `await io()` / `await connection()` (below Suspense), inside `'use cache'`, or in client effects and event handlers. |

Route table printed by `next build` (read it after every build):

| Marker | Meaning | Expected for |
|---|---|---|
| `○` | fully prerendered | marketing pages, cached public pages, prebuilt `[slug]` pages, `robots.txt`, `sitemap.xml`, root OG image |
| `◐` | Partial Prerender: static shell + streamed holes | every signed-in page, `[slug]` fallback shell |
| `ƒ` | rendered on demand | Route Handlers that read the request, `proxy.ts`, pages that block without a shell |

Final route table of the spike `[B]`:

```
┌ ○ /                               ├ ◐ /dashboard
├ ○ /_not-found                     ├ ◐ /jobs
├ ƒ /api/auth/signout               ├ ◐ /settings
├ ○ /api/config          1h  1d     ├ ○ /login
├ ƒ /api/health                     ├ ○ /opengraph-image
├ ƒ /api/jobs                       ├ ○ /pricing             1h  1d
├ ƒ /api/jobs/[id]                  ├ ○ /robots.txt
├ ƒ /api/reports                    ├ ○ /sitemap.xml         1d  1w
├ ƒ /api/revalidate                 ├ ◐ /demo/time           1h  1d
├ ◐ /blog/[slug]                    ├ ◐ /demo/env, /demo/expiry, /demo/expiry-private
│ ├ ○ /blog/hello-world  1h  1d     └ ƒ /blog/[slug]/opengraph-image-…
│ └ ○ /blog/second-post  1h  1d     ƒ Proxy (Middleware)
```

`partialPrefetching: true` (requires `cacheComponents`) changes `<Link>` prefetching: one shared static App Shell per
route (`next-router-prefetch: 1`) plus a per-session runtime shell (`next-router-prefetch: 3`) for routes that read
cookies/headers; `<Link prefetch={true}>` adds a per-link runtime prefetch (`2`) `[P]`. Content behind
`connection()` is not prefetched and is fetched on navigation `[P]` (same for `io()` `[D]`); content inside
`'use cache: private'` is prefetched, so that navigation needs no request `[P]`.

## 2. Rules

**Do**

- Keep every `layout.tsx` and `page.tsx` component synchronous unless all it awaits is a `'use cache'` function.
  Pass the `params` / `searchParams` promises down and `await` them inside a Suspense child.
- Give every streamed region a deterministic fallback (no time, random values or request data in skeletons).
- Read the session in one data-access module (`import "server-only"`), memoised per request with React `cache()`.
- Call `await io()` before any code that reads the clock after request data, including the Supabase server client.
- Redirect signed-out visitors in `proxy.ts`; treat the page-level check as the second line of defence.
- Re-check authorization inside every Server Action and Route Handler; validate every input.
- Return expected form errors as state from Server Actions; call `redirect()` outside `try/catch`.
- Put `'use cache'` on data functions, not on Route Handler bodies; always pair it with `cacheLife()` and `cacheTag()`.
- Derive the cache key from function arguments. Pass the user id as an argument; never read cookies inside
  `'use cache'`.
- Provide `generateStaticParams` (at least one entry, or a placeholder) for public SEO `[param]` pages.
- Wrap Route Handler bodies so that failures return JSON; an uncaught throw returns `500` with an empty body `[R]`.
- Run `npx next typegen` before `tsc --noEmit` on a clean checkout.

**Don't**

- Don't export `dynamic`, `revalidate`, `runtime`, `fetchCache` or `dynamicParams` from any segment.
- Don't `await` the session, `cookies()`, `headers()`, `params` or `searchParams` at the top of a layout or page.
- Don't rely on `redirect()` / `notFound()` in a page for the HTTP status (section 4).
- Don't call `Date.now()`, `new Date()`, `Math.random()` inline in a component.
- Don't write `'use cache'` inside a Route Handler function body, and don't call `connection()` inside any cache scope.
- Don't call `updateTag()` or `refresh()` from a Route Handler; use `revalidateTag(tag, "max")` there.
- Don't export anything but async functions from a `"use server"` file (types are fine).
- Don't import a `server-only` module from a client component, and don't add `server-only` to a file `proxy.ts` imports.
- Don't set cookies while rendering a Server Component (only Server Actions, Route Handlers and `proxy.ts` can).
- Don't create `middleware.ts`, and don't export `runtime` or other segment config from `proxy.ts`.
- Don't put a `page.tsx` and a `route.ts` in the same segment.
- Don't use `after()` in a statically prerendered page: the callback runs at build time `[B]`.
- Don't link to a state-changing `GET` handler (such as a sign-out redirect target) with `<Link>`.

## 3. Patterns

All code below is from the spike and passed build, type-check and lint as written. "Mapping" lines say how the
pattern maps onto this repository's modules; those adaptations were not built.

### 3a. Signed-in pages: session module, shell layout, streaming user menu

`src/lib/session-cookie.ts` holds what `proxy.ts`, the session module and Server Actions share. It must not import
`server-only` `[B]`.

```ts
// src/lib/session-cookie.ts
export const SESSION_COOKIE = "session";
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  };
}

export type SessionPayload = { userId: string; name: string };

// Spike: cookie value is "<userId>.<name>". A real app verifies a signed token here.
export function decodeSession(raw: string | undefined): SessionPayload | null {
  if (!raw) return null;
  const [userId, name] = raw.split(".");
  if (!userId) return null;
  return { userId, name: name || "User" };
}
```

```ts
// src/lib/session.ts  (data-access layer)
import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, decodeSession, type SessionPayload } from "@/lib/session-cookie";

export type CurrentUser = { id: string; name: string; email: string };

export async function getSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  return decodeSession(store.get(SESSION_COOKIE)?.value);
}

async function isRevoked(userId: string): Promise<boolean> {
  return userId === "revoked";
}

export async function getCurrentUser(): Promise<CurrentUser> {
  "use cache: private"; // per-request result, serializable, may read cookies(); never stored on the server
  const session = await getSession();
  if (!session) redirect("/login");
  // proxy still accepts this cookie, so /login would bounce back: clear it first.
  if (await isRevoked(session.userId)) redirect("/api/auth/signout");
  return { id: session.userId, name: session.name, email: `${session.userId}@example.com` };
}
```

```tsx
// src/app/(app)/layout.tsx  -- NOT async, no session read: nav prerenders, only <UserMenu> streams
import Link from "next/link";
import { Suspense } from "react";
import { UserMenu, UserMenuSkeleton } from "@/components/user-menu";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="flex items-center justify-between border-b border-line px-6 py-3">
        <nav className="flex items-center gap-4 text-sm font-medium">
          <Link href="/dashboard">Dashboard</Link>
          <Link href="/jobs">Jobs</Link>
          <Link href="/settings">Settings</Link>
        </nav>
        <Suspense fallback={<UserMenuSkeleton />}>
          <UserMenu />
        </Suspense>
      </header>
      <main className="flex-1 px-6 py-8">{children}</main>
    </div>
  );
}
```

```tsx
// src/components/user-menu.tsx
import { logout } from "@/lib/actions";
import { getCurrentUser } from "@/lib/session";

export async function UserMenu() {
  const user = await getCurrentUser();
  return (
    <div className="flex items-center gap-3 text-sm">
      <span className="text-muted">{user.name}</span>
      <form action={logout}>
        <button type="submit" className="rounded-card border border-line px-2 py-1">Sign out</button>
      </form>
    </div>
  );
}

export function UserMenuSkeleton() {
  return <div aria-hidden className="h-8 w-40 animate-pulse rounded-card bg-surface-raised" />;
}
```

```tsx
// src/app/(app)/dashboard/page.tsx  -- sync page: heading is in the shell, <Stats> streams
import type { Metadata } from "next";
import { Suspense } from "react";
import { getDashboardStats } from "@/lib/data";

export const metadata: Metadata = { title: "Dashboard" };

export default function DashboardPage() {
  return (
    <section className="space-y-6">
      <h1 className="text-2xl font-semibold">Dashboard</h1>
      <Suspense fallback={<StatsSkeleton />}>
        <Stats />
      </Suspense>
    </section>
  );
}

async function Stats() {
  const stats = await getDashboardStats(); // derives the user from the session internally
  return <dl>{/* ... */}<dd>{stats.mentions}</dd></dl>;
}

function StatsSkeleton() {
  return <div aria-hidden className="h-24 animate-pulse rounded-card bg-surface-raised" />;
}
```

```ts
// src/lib/data.ts (excerpt) -- per-user server cache keyed by the argument; the exported entry point cannot be
// called with an arbitrary user id
export async function getDashboardStats(): Promise<DashboardStats> {
  const user = await getCurrentUser();
  return getStatsForUser(user.id);
}

async function getStatsForUser(userId: string): Promise<DashboardStats> {
  "use cache";
  cacheLife("minutes");
  cacheTag(`stats:${userId}`);
  return { userId, mentions: userId.length * 7, alerts: userId.length };
}
```

Verified behaviour `[R][P]`: `/dashboard` is `◐`; with a valid cookie the response is `200`,
`Cache-Control: private, no-cache, no-store`, shell first, user name and stats streamed in the same response.

Notes

- `loading.tsx` in a segment is a Suspense boundary around that segment's page, so a page there may `await`
  request data at its top level `[B]`. It does **not** cover the layout of the same segment: a layout that awaits the
  session fails the build for every route below it `[B]`. A group-level `(app)/loading.tsx` covering all pages of
  the group is `[D]`.
- `'use cache: private'` needs a serializable return value. For a value that is not serializable (for example an
  object holding a database client), memoise with React `cache()` instead; one execution per request across
  several Suspense boundaries `[R]`:

```ts
import { io } from "next/cache";
import { cookies } from "next/headers";
import { cache } from "react";

export const getActor = cache(async () => {
  await io(); // keeps the time reads of whatever follows out of every prerender (section 3h)
  const store = await cookies();
  return { name: store.get("session")?.value ?? null, db: new Map<string, string>() };
});
```

**Supabase server client** `[R]` (fake URL and key; `@supabase/ssr` 0.12.7, `@supabase/supabase-js` 2.120.0)

- Creating the cookie-bound client in a Server Component with a session cookie present makes the SDK read
  `Date.now()` (stack: `__loadSession` via `_emitInitialSession`), even when no auth method is called. Every
  document request, client navigation and prefetch of that page then logs
  ``Error: Route "/…": Next.js encountered the unstable value `Date.now()` while prerendering.``
  The response is still `200` and correct. Anonymous requests (no session cookie) log nothing.
- `await io()` or `await connection()` **before** the client is created: no error. `await io()` after
  `createServerClient(...)` but before `auth.getClaims()`: error still logged.
- Wrapping the whole read in a `'use cache: private'` function: no error, and the result is part of the runtime
  prefetch.
- The same client created in a Route Handler or in `proxy.ts`: no error.

Verified order:

```ts
// src/lib/supabase/server.ts (shape; url and key come from src/lib/env.ts)
import "server-only";
import { createServerClient } from "@supabase/ssr";
import { io } from "next/cache";
import { cookies } from "next/headers";

export async function createClient(url: string, publishableKey: string) {
  await io(); // FIRST. Verified in pages, a GET Route Handler and inside "use cache: private"; Server Actions [D]
  const cookieStore = await cookies();
  return createServerClient(url, publishableKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
        } catch {
          // Server Component render: cookies are read-only here. proxy.ts refreshes the session.
        }
      },
    },
  });
}
```

Mapping: `src/lib/supabase/server.ts` = the factory above. `getActor()` in `src/lib/auth/actor.ts` = React `cache()`
(its `db` field is not serializable, so `'use cache: private'` cannot be used). `requireActor()` and
`requireAdmin()` run inside Suspense children or under `loading.tsx`; see section 4 for the status codes they
produce.

### 3b. Public pages: static, cached, dynamic `[slug]`

Static page: no async work, no request APIs → `○` `[B]`, served with `x-nextjs-cache: HIT`,
`Cache-Control: s-maxage=31536000` `[R]`.

```tsx
// src/app/(marketing)/page.tsx
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Home", description: "…", alternates: { canonical: "/" } };

export default function HomePage() {
  return <h1 className="text-4xl font-semibold">…</h1>;
}
```

Cached data: a `'use cache'` function may be awaited at the top level of a page; the result is part of the static
shell → `○ /pricing 1h 1d`, `Cache-Control: s-maxage=3600, stale-while-revalidate=82800` `[B][R]`.

```ts
// src/lib/data.ts
import "server-only";
import { cacheLife, cacheTag } from "next/cache";

export async function getPlans(): Promise<Plan[]> {
  "use cache";
  cacheLife("hours"); // built-in profiles: "default" | "seconds" | "minutes" | "hours" | "days" | "weeks" | "max" [D]
  cacheTag("plans");
  return [/* database or fetch */];
}

export async function getPost(slug: string): Promise<Post | null> {
  "use cache";
  cacheLife("hours");
  cacheTag("posts", `post:${slug}`);
  return /* … */ null;
}
```

```tsx
// src/app/(marketing)/pricing/page.tsx
import { getPlans } from "@/lib/data";

export default async function PricingPage() {
  const plans = await getPlans();
  return <ul>{plans.map((plan) => <li key={plan.id}>{plan.name}</li>)}</ul>;
}
```

- `cacheLife("seconds")` (or any `expire` under 5 minutes) makes the function dynamic again: awaiting it outside
  Suspense fails the build `[B]`.
- A `'use cache'` function that calls another one with a short lifetime needs its own explicit `cacheLife()` `[B]`.
- `new Date()` inside `'use cache'` is allowed and is captured when the entry is generated `[B][R]`.

Dynamic `[slug]` page (SEO): `generateStaticParams` + synchronous page + Suspense child.

```tsx
// src/app/(marketing)/blog/[slug]/page.tsx
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { getPost, listPrebuiltPostSlugs } from "@/lib/data";

// Must return at least one entry. Listed slugs are prerendered; others render on first request, then are stored.
export async function generateStaticParams() {
  const slugs = await listPrebuiltPostSlugs();
  return slugs.map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: PageProps<"/blog/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) return { title: "Post not found" };
  return {
    title: post.title,
    description: post.excerpt,
    alternates: { canonical: `/blog/${post.slug}` },
    // Setting openGraph here REPLACES the parent's openGraph object, including its image [P].
    // This segment's own opengraph-image.tsx supplies og:image again.
    openGraph: { type: "article", title: post.title, description: post.excerpt },
  };
}

// Sync page: do not await params here.
export default function BlogPostPage({ params }: PageProps<"/blog/[slug]">) {
  return (
    <article className="space-y-4">
      <Suspense fallback={<PostSkeleton />}>
        <Post params={params} />
      </Suspense>
    </article>
  );
}

async function Post({ params }: Pick<PageProps<"/blog/[slug]">, "params">) {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();
  return <h1 className="text-3xl font-semibold">{post.title}</h1>;
}

function PostSkeleton() {
  return <div aria-busy="true" className="h-24 animate-pulse rounded-card bg-surface-raised" />;
}
```

Verified behaviour `[B][R]`

| Request | 1st response | 2nd response |
|---|---|---|
| Prebuilt slug | `200`, `HIT`, `s-maxage=3600`, content in the initial HTML | same |
| Valid slug not prebuilt | `200`, `private, no-store`, streamed | `200`, stored, `s-maxage=3600` |
| Unknown slug | **`200`** + `<meta name="robots" content="noindex"/>` + not-found UI | **`404`** (stored) |

- The docs variant (`async` page that awaits `params` at the top level, with `generateStaticParams`) also builds,
  but `next dev` reports `Route "/blog/[slug]": Next.js encountered URL data during prerendering or a navigation.`
  (`messages/instant-shell-url-data`) and an unknown slug answers with a client-rendered error document
  (`<html id="__next_error__">`, status 200) `[R]`. Use the Suspense form.
- Data source empty or unreachable at build time: return a placeholder and 404 it `[B][R]`
  (`○ /x/[slug]/__placeholder__` is stored as a 404; real slugs behave as in the table):

```tsx
export async function generateStaticParams() {
  const slugs = await listSlugs(); // must not throw when the data source is unavailable at build time
  return slugs.length > 0 ? slugs.map((slug) => ({ slug })) : [{ slug: "__placeholder__" }];
}
// in the Suspense child:  if (slug === "__placeholder__") notFound();
```

- Without `generateStaticParams`, `params` is runtime data: every request renders dynamically
  (`private, no-store`), nothing is stored, and an unknown value answers `200` + `noindex` every time `[R]`
  (measured on a blocking page; the Suspense form is `[D]`). Use this for token pages such as `r/[token]`, and set
  `robots: { index: false }` in their metadata.

Mapping: `creators/[handle]` and `topics/[slug]` = SEO form with `generateStaticParams` (top entries or
placeholder). `r/[token]` = no `generateStaticParams`.

### 3c. Server Action form (validation errors, redirect) and a polling client

```ts
// src/lib/actions.ts
"use server"; // file-level: every export must be an async function (types may be exported)

import { updateTag } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { SESSION_COOKIE, sessionCookieOptions } from "@/lib/session-cookie";

export type LoginState = {
  errors?: { email?: string[]; password?: string[] };
  message?: string;
  values?: { email: string };
};

export async function login(_prevState: LoginState, formData: FormData): Promise<LoginState> {
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");

  const errors: NonNullable<LoginState["errors"]> = {};
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) errors.email = ["Enter a valid email address."];
  if (password.length < 8) errors.password = ["Password must be at least 8 characters."];
  if (errors.email || errors.password) {
    return { errors, values: { email } }; // expected errors are returned as state, never thrown
  }

  const userId = email.split("@")[0];
  const store = await cookies();
  store.set(SESSION_COOKIE, `${userId}.${userId}`, sessionCookieOptions());

  redirect("/dashboard"); // throws: keep it outside try/catch; nothing after it runs
}

export async function logout(): Promise<void> {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
  redirect("/login");
}

export type SettingsState = {
  errors?: { displayName?: string[] };
  message?: string;
  values?: { displayName: string };
};

export async function updateSettings(_prevState: SettingsState, formData: FormData): Promise<SettingsState> {
  // Server Actions are public POST endpoints: re-check the session inside every one.
  const session = await getSession();
  if (!session) redirect("/login");

  const displayName = String(formData.get("displayName") ?? "").trim();
  if (displayName.length < 2 || displayName.length > 40) {
    return { errors: { displayName: ["Display name must be 2-40 characters."] }, values: { displayName } };
  }

  // ... persist, then expire this user's cached reads (read-your-own-writes).
  updateTag(`stats:${session.userId}`);
  redirect("/dashboard?saved=1");
}
```

```tsx
// src/app/(auth)/login/login-form.tsx
"use client";

import { useActionState } from "react";
import { login, type LoginState } from "@/lib/actions";

const initialState: LoginState = {};

export function LoginForm() {
  const [state, formAction, pending] = useActionState(login, initialState);

  return (
    <form action={formAction} className="space-y-4" noValidate>
      <div className="space-y-1">
        <label htmlFor="email" className="text-sm font-medium">Email</label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          defaultValue={state.values?.email ?? ""}
          aria-invalid={state.errors?.email ? true : undefined}
          aria-describedby={state.errors?.email ? "email-error" : undefined}
          className="w-full rounded-card border border-line bg-surface px-3 py-2"
        />
        {state.errors?.email && (
          <p id="email-error" role="alert" className="text-sm text-red-600">{state.errors.email.join(" ")}</p>
        )}
      </div>
      {/* password field: same shape */}
      <button type="submit" disabled={pending} className="rounded-card bg-brand-500 px-4 py-2 text-white">
        {pending ? "Signing in..." : "Sign in"}
      </button>
    </form>
  );
}
```

The page that renders the form is a plain synchronous Server Component (`○ /login`).

Verified behaviour

- Invalid input: `200`, same page with the errors, submitted email preserved `[R][P]`.
- Valid input without JavaScript (plain form POST): `303 See Other`, `Location: /dashboard`, `Set-Cookie` `[R]`.
  With JavaScript the router navigates without a full reload `[P]`.
- A Server Action POST whose `Origin` does not match the host is rejected: `500`, log
  `Error: Invalid Server Actions request.` `[R]`.
- `after()` inside a Server Action runs after the response `[R]`.
- `updateTag()` is accepted only in Server Actions `[R]`; that it expires the tagged entries immediately is `[D]`.
- `redirect()` inside a Server Action after `cookies().set()` keeps the cookie on the redirect response `[R]`.

Polling client (2 s): chained timeouts, abort on unmount, stop on a terminal status.

```tsx
// src/components/job-poller.tsx
"use client";

import { useEffect, useState } from "react";

type JobView = { id: string; status: "queued" | "running" | "done" | "failed"; progress: number };

const TERMINAL: ReadonlyArray<JobView["status"]> = ["done", "failed"];

export function JobPoller({ jobId, intervalMs = 2000 }: { jobId: string; intervalMs?: number }) {
  const [job, setJob] = useState<JobView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      try {
        const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const next = (await response.json()) as JobView;
        setJob(next);
        setError(null);
        if (TERMINAL.includes(next.status)) return; // stop polling
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : "Request failed");
      }
      timer = setTimeout(poll, intervalMs); // chained, so slow responses never overlap
    }

    void poll();

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [jobId, intervalMs]);

  if (error) return <p role="alert">Polling failed: {error}</p>;
  if (!job) return <p aria-busy="true">Loading job...</p>;
  return <p>Job {job.id}: {job.status} ({job.progress}%)</p>;
}
```

```tsx
// src/app/(app)/jobs/page.tsx -- searchParams is runtime data: await it inside <Suspense>
import { Suspense } from "react";
import { JobPoller } from "@/components/job-poller";

export default function JobsPage({ searchParams }: PageProps<"/jobs">) {
  return (
    <Suspense fallback={<p aria-busy="true">Loading...</p>}>
      <SelectedJob searchParams={searchParams} />
    </Suspense>
  );
}

async function SelectedJob({ searchParams }: { searchParams: PageProps<"/jobs">["searchParams"] }) {
  const { id } = await searchParams;
  const jobId = Array.isArray(id) ? id[0] : id;
  if (!jobId) return <p className="text-muted">No job selected.</p>;
  return <JobPoller jobId={jobId} />;
}
```

Verified `[P]`: requests 2008–2010 ms apart; no further request after `done`; no console errors.

### 3d. Route Handlers

JSON API reading cookies, headers, query string and body:

```ts
// src/app/api/jobs/route.ts
import { cookies, headers } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { createJob, isJobStatus, listJobs } from "@/lib/jobs";
import { SESSION_COOKIE, decodeSession } from "@/lib/session-cookie";

// GET /api/jobs?status=running -> 200 { jobs } | 400 { error } | 401 { error }
export async function GET(request: NextRequest) {
  const session = decodeSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const status = request.nextUrl.searchParams.get("status");
  if (status !== null && !isJobStatus(status)) {
    return NextResponse.json({ error: "invalid_status" }, { status: 400 });
  }
  return NextResponse.json({ jobs: listJobs(session.userId, status ?? undefined) });
}

// POST /api/jobs  body { "topic": string } -> 201 { job } + Location | 400 | 401 | 415
export async function POST(request: NextRequest) {
  const session = decodeSession(request.cookies.get(SESSION_COOKIE)?.value);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const headerList = await headers();
  if (!headerList.get("content-type")?.includes("application/json")) {
    return NextResponse.json({ error: "unsupported_media_type" }, { status: 415 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const topic = typeof body === "object" && body !== null && "topic" in body ? body.topic : undefined;
  if (typeof topic !== "string" || topic.trim().length === 0) {
    return NextResponse.json({ error: "validation_failed", fields: { topic: "required" } }, { status: 400 });
  }

  const job = createJob({ id: crypto.randomUUID(), topic: topic.trim(), ownerId: session.userId });
  return NextResponse.json({ job }, { status: 201, headers: { Location: `/api/jobs/${job.id}` } });
}
```

Dynamic params (`params` is a Promise; `RouteContext` is a generated global type):

```ts
// src/app/api/jobs/[id]/route.ts
import { NextResponse, type NextRequest } from "next/server";
import { getJob } from "@/lib/jobs";
import { SESSION_COOKIE, decodeSession } from "@/lib/session-cookie";

// GET /api/jobs/:id -> 200 { id, status, progress } | 401 | 404
export async function GET(request: NextRequest, ctx: RouteContext<"/api/jobs/[id]">) {
  const { id } = await ctx.params;

  const session = decodeSession(request.cookies.get(SESSION_COOKIE)?.value);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const job = getJob(id);
  if (!job || job.ownerId !== session.userId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 }); // someone else's id == missing id
  }
  return NextResponse.json(
    { id: job.id, status: job.status, progress: job.progress },
    { headers: { "Cache-Control": "no-store" } },
  );
}
```

Long-running work: `maxDuration` + `after()`:

```ts
// src/app/api/reports/route.ts
import { cookies, headers } from "next/headers";
import { after, NextResponse, type NextRequest } from "next/server";
import { createJob, updateJob } from "@/lib/jobs";
import { SESSION_COOKIE, decodeSession } from "@/lib/session-cookie";

export const maxDuration = 300; // seconds; also bounds how long after() callbacks may keep running

// POST /api/reports  body { "topic": string } -> 202 { jobId, status: "queued" }
export async function POST(request: NextRequest) {
  const session = decodeSession(request.cookies.get(SESSION_COOKIE)?.value);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as { topic?: unknown } | null;
  if (!body || typeof body.topic !== "string" || !body.topic.trim()) {
    return NextResponse.json({ error: "validation_failed" }, { status: 400 });
  }

  const job = createJob({ id: crypto.randomUUID(), topic: body.topic.trim(), ownerId: session.userId });

  after(async () => {
    // Runs after the response is sent. In Route Handlers, cookies()/headers() still work here.
    const userAgent = (await headers()).get("user-agent") ?? "unknown";
    const stillSignedIn = (await cookies()).has(SESSION_COOKIE);
    console.log(`[after] job ${job.id} started ua=${userAgent} session=${stillSignedIn}`);
    try {
      updateJob(job.id, { status: "running", progress: 10 });
      // ... await every step; nothing un-awaited is guaranteed to finish
      updateJob(job.id, { status: "done", progress: 100 });
    } catch (cause) {
      updateJob(job.id, { status: "failed" });
      console.error(`[after] job ${job.id} failed`, cause);
    }
  });

  return NextResponse.json({ jobId: job.id, status: job.status }, { status: 202 });
}
```

Scheduler-style `GET` authorised by a bearer secret (reading `request.headers` makes it `ƒ`):

```ts
// src/app/api/cron/tick/route.ts (shape verified as /x/cron)
import { after, type NextRequest } from "next/server";

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const expected = process.env.CRON_SECRET; // read at request time because the handler is dynamic
  if (!expected || request.headers.get("authorization") !== `Bearer ${expected}`) {
    return new Response("Unauthorized", { status: 401 });
  }
  const startedAt = Date.now(); // allowed: Route Handlers are not component renders
  after(async () => {
    /* await the work */
  });
  return Response.json({ ok: true, startedAt });
}
```

Request-time `GET` with no request data, cached `GET`, and on-demand revalidation:

```ts
// src/app/api/health/route.ts -> ƒ
import { connection, NextResponse } from "next/server";

export async function GET() {
  await connection(); // or: await io() from "next/cache". Without it this handler is prerendered at build time.
  return NextResponse.json({ ok: true, now: new Date().toISOString(), flag: process.env.SPIKE_SERVER_FLAG ?? null });
}
```

```ts
// src/app/api/config/route.ts -> ○ /api/config 1h 1d
import { cacheLife, cacheTag } from "next/cache";
import { getPlans } from "@/lib/data";

// "use cache" cannot go in the handler body (a Response is not serializable): cache a data helper.
async function getPublicConfig() {
  "use cache";
  cacheLife("hours");
  cacheTag("public-config");
  return { plans: await getPlans(), generatedAt: new Date().toISOString() };
}

export async function GET() {
  return Response.json(await getPublicConfig());
}
```

```ts
// src/app/api/revalidate/route.ts
import { revalidateTag } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";

const ALLOWED_TAGS = new Set(["plans", "posts", "public-config"]);

// POST /api/revalidate  header x-revalidate-token, body { "tag": string } -> 200 { revalidated, tag } | 400 | 401
export async function POST(request: NextRequest) {
  const expected = process.env.REVALIDATE_TOKEN;
  if (!expected || request.headers.get("x-revalidate-token") !== expected) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await request.json().catch(() => null)) as { tag?: unknown } | null;
  const tag = body?.tag;
  if (typeof tag !== "string" || !ALLOWED_TAGS.has(tag)) {
    return NextResponse.json({ error: "invalid_tag" }, { status: 400 });
  }
  revalidateTag(tag, "max"); // stale-while-revalidate. { expire: 0 } = next read blocks on fresh data [D]
  return NextResponse.json({ revalidated: true, tag });
}
```

Cookie write plus redirect in a `GET` handler (email-link confirmation shape) `[R]`:

```ts
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { NextRequest } from "next/server";

export async function GET(request: NextRequest) {
  const nextParam = request.nextUrl.searchParams.get("next") ?? "/";
  const next = nextParam.startsWith("/") && !nextParam.startsWith("//") ? nextParam : "/"; // same-origin paths only
  (await cookies()).set("probe", "1", { httpOnly: true, sameSite: "lax", path: "/" });
  redirect(next); // 307, relative Location, Set-Cookie included
}
```

Verified behaviour `[R]` unless tagged otherwise

| Topic | Result |
|---|---|
| `/api/jobs` | no cookie `401`; bad `status` `400`; POST wrong content type `415`; bad JSON `400 invalid_json`; missing field `400 validation_failed`; ok `201` + `Location` |
| `/api/jobs/[id]` | other user's id `404`; own id `200` with `Cache-Control: no-store` |
| `/api/reports` | `202` in about 11 ms; the job then moved 10 → 60 → 100 from inside `after()`; `headers()` and `cookies()` readable there |
| `after()` callback throws | response unaffected; log ``An error occurred in a function passed to `after()`: Error: …`` |
| Uncaught throw in a handler | `500` with an **empty body** |
| `updateTag()` in a handler | `500`; `Error: updateTag can only be called from within a Server Action. To invalidate cache tags in Route Handlers or other contexts, use revalidateTag instead.` |
| `refresh()` in a handler | `Error: refresh can only be called from within a Server Action.` |
| `/api/config` | `○`; `x-nextjs-cache: HIT`; `Cache-Control: s-maxage=3600, stale-while-revalidate=82800`; after `revalidateTag(tag, "max")` the first read is stale, the next is fresh |
| `revalidateTag("posts")` (one argument) | type error `TS2554: Expected 2 arguments, but got 1.` `[B]` |
| Cookie + redirect in a `GET` handler | `307` + `Set-Cookie` with both `redirect(path)` and `NextResponse.redirect(url)` |
| `NextResponse.redirect(new URL(path, request.url))` in a handler | `Location` was absolute with host `localhost:<port>` although the request went to `127.0.0.1:<port>`; `redirect(path)` gives a relative `Location`. Prefer `redirect(path)`. |

How a `GET` handler is classified `[B]`

| Handler body | Marker | Notes |
|---|---|---|
| Returns a constant or only `process.env.X` | `○` | Prerendered at build. Env value frozen at build `[R]`: a handler reporting `Boolean(process.env.CRON_SECRET)` kept answering `false` after the variable was set at start. |
| Awaits a `'use cache'` helper | `○` with revalidate/expire | |
| Reads `request.url`, `request.headers`, `request.cookies`, `cookies()`, `headers()` | `ƒ` | |
| `await connection()` or `await io()` first | `ƒ` | runtime env and fresh time on every request `[R]` |
| `Date.now()`, `Math.random()`, `crypto.randomUUID()` | `ƒ` | no error in handlers |
| `try { await cookies() } catch { … }` | `ƒ` | the catch block runs at build and logs ``Error: During prerendering, `cookies()` rejects when the prerender is complete.`` (digest `HANGING_PROMISE_REJECTION`). Do not wrap request APIs in a catch-all. |
| `'use cache'` directly in the handler body | build error | misleading text: `Only plain objects, and a few built-ins, can be passed to Client Components from Server Components.` |

`POST`/`PUT`/`PATCH`/`DELETE` handlers are never prerendered.

`maxDuration` and `after()` limits

- `export const maxDuration = 300` builds in Route Handlers and pages under Cache Components `[B]`. Enforcement is
  the platform's: "Deployment platforms can use `maxDuration` from the Next.js build output to add specific
  execution limits" `[D]`. For Server Actions, set `maxDuration` on the page that uses them `[D]`.
- `after()` is best-effort `[D]` (`functions/after.md`, `guides/background-jobs.md`): it runs in the same process as
  the request, is not retried, and stops when the request reaches `maxDuration` or the server stops. The docs'
  rule: "if losing the work would be a bug", use a durable queue. So `after()` is for kicking the worker and for
  work the scheduler can recover, never the only record that work is owed.
- Vercel public docs (functions duration and limitations pages, fetched 2026-12-11): with fluid compute the default
  maximum duration is 300 s on every plan; the configurable maximum is 300 s on Hobby and 800 s on Pro and
  Enterprise. Work started with `after()` / `waitUntil()` counts against the same limit and is cancelled when it is
  reached `[D]`. So response time plus `after()` time must fit inside `maxDuration`. UNVERIFIED on Vercel.
- Pattern for long work: answer `202` immediately, do the work inside `after()` with every promise awaited, and
  keep each job resumable, because a callback can be cut off.
- `after()` in a Server Component cannot call `cookies()`/`headers()` inside the callback:
  ``Route … used `cookies()` inside `after()` while rendering. This is not supported.`` `[R]` Read them before
  `after()` and pass the values in.

Mapping: `api/cron/tick` and `api/worker/run` = the bearer-secret shape with `maxDuration`. `api/app/*` polling
endpoints = `api/jobs/[id]` (`Cache-Control: no-store`). `auth/confirm` = cookie write plus `redirect(path)`.
`api/v1/*` and `api/mcp` = the JSON shape, wrapped so that every failure returns a JSON body.

### 3e. `proxy.ts`: cookie refresh, redirect of signed-out visitors, matcher

```ts
// src/proxy.ts  (next to src/app; the file must not be named middleware.ts)
import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, decodeSession, sessionCookieOptions } from "@/lib/session-cookie";

const PROTECTED_PREFIXES = ["/dashboard", "/jobs", "/settings"];

function isProtected(pathname: string): boolean {
  return PROTECTED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const raw = request.cookies.get(SESSION_COOKIE)?.value;
  const session = decodeSession(raw); // the SAME stateless verification the session module uses

  if (isProtected(pathname) && !session) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", `${pathname}${search}`);
    const response = NextResponse.redirect(loginUrl);
    if (raw) response.cookies.delete(SESSION_COOKIE);
    return response;
  }

  if (pathname === "/login" && session) {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  const response = NextResponse.next();
  if (raw && session) response.cookies.set(SESSION_COOKIE, raw, sessionCookieOptions()); // sliding expiration
  else if (raw) response.cookies.delete(SESSION_COOKIE);
  return response;
}

export const config = {
  // Everything except API routes, Next internals and files with an extension.
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|.*\\..*).*)"],
};
```

Verified behaviour

- `/dashboard?x=1` without a cookie: `307`, `location: /login?next=%2Fdashboard%3Fx%3D1` `[R]`.
- With a valid cookie: page `200` plus `Set-Cookie: session=…; Max-Age=604800; HttpOnly; SameSite=lax` `[R]`.
- `/login` with a valid cookie: `307` to `/dashboard` `[R]`.
- `/api/*` is outside the matcher: `/api/jobs` without a cookie answers `401` from the handler `[R]`.
- A cookie set on `NextResponse.next()` is visible to `cookies()` in the same request `[R]`.
- Real 404 from the proxy: `NextResponse.rewrite(new URL("/__not-found__", request.url), { status: 404 })` answers
  `404` with the root not-found UI, also for router (`rsc`) requests `[R]`.
- The proxy may be `async` and may create the Supabase client from `request.cookies`; no time error is logged
  there `[R]`.
- The build lists it as `ƒ Proxy (Middleware)`. `export const runtime` in the file is a build error; it always
  runs on Node.js `[B]`.

Redirect-loop lesson `[P]`: when the proxy only checked that a cookie existed while the session module rejected it,
`/dashboard` and `/login` redirected to each other forever. Both layers must run the same verification, and the
proxy must delete a cookie it rejects. For a denial only the server can detect (revoked or deleted account), the
session module redirects to a Route Handler that deletes the cookie and then redirects to `/login`:

```ts
// src/app/api/auth/signout/route.ts -- redirect target only; never <Link> to it
import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE } from "@/lib/session-cookie";

export async function GET(request: NextRequest) {
  const response = NextResponse.redirect(new URL("/login", request.url));
  response.cookies.delete(SESSION_COOKIE);
  return response;
}
```

Mapping: `src/proxy.ts` calls the proxy helper in `src/lib/supabase`. Because the matcher skips `/api`, every Route
Handler authenticates the request itself and refreshes nothing on behalf of pages.

### 3f. Tailwind 4 CSS-first theming, light/dark, Inter via `next/font/local`

Wiring `[B]`: `next.config.ts` has `turbopack.rules["*.css"] = { loaders: ["@tailwindcss/turbopack"], as: "*.css" }`.
There is no PostCSS config and no `tailwind.config.*`. Everything is in CSS.

```css
/* src/app/globals.css */
@import "tailwindcss";

/* dark: = explicit data-theme="dark", or OS dark unless data-theme="light" */
@custom-variant dark {
  &:where([data-theme="dark"], [data-theme="dark"] *) {
    @slot;
  }
  @media (prefers-color-scheme: dark) {
    &:where(:root:not([data-theme="light"]), :root:not([data-theme="light"]) *) {
      @slot;
    }
  }
}

/* Fixed brand tokens: generate utilities (bg-brand-500, rounded-card, …) and CSS variables. */
@theme {
  --color-brand-50: #eef6ff;
  --color-brand-100: #d9eaff;
  --color-brand-500: #2f7df6;
  --color-brand-600: #1f63d6;
  --color-brand-700: #1a4fab;
  --radius-card: 0.75rem;
}

/* Semantic tokens that point at runtime variables: `inline` makes utilities use var(--surface) directly. */
@theme inline {
  --color-surface: var(--surface);
  --color-surface-raised: var(--surface-raised);
  --color-ink: var(--ink);
  --color-muted: var(--muted);
  --color-line: var(--line);
  --font-sans: var(--font-inter), ui-sans-serif, system-ui, sans-serif;
}

:root {
  color-scheme: light;
  --surface: #ffffff;
  --surface-raised: #f6f8fb;
  --ink: #0f172a;
  --muted: #5b6577;
  --line: #e2e8f0;
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --surface: #0b0f19;
    --surface-raised: #141a29;
    --ink: #e8edf7;
    --muted: #9aa6bd;
    --line: #232c40;
  }
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --surface: #0b0f19;
  --surface-raised: #141a29;
  --ink: #e8edf7;
  --muted: #9aa6bd;
  --line: #232c40;
}
```

```tsx
// src/app/layout.tsx
import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";

const inter = localFont({
  src: "./fonts/InterVariable-latin.woff2", // variable font file, path relative to this file
  variable: "--font-inter",
  display: "swap",
  weight: "100 900",
});

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"),
  title: { default: "Spike", template: "%s | Spike" },
  description: "…",
  openGraph: { type: "website", siteName: "Spike" },
};

export const viewport: Viewport = {
  colorScheme: "light dark",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0b0f19" },
  ],
};

// Runs during HTML parsing, before first paint. No attribute => follow the OS.
const themeScript = `(function(){try{var t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}})()`;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${inter.variable} h-full antialiased`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="flex min-h-full flex-col bg-surface font-sans text-ink">{children}</body>
    </html>
  );
}
```

```tsx
// src/components/theme-toggle.tsx
"use client";

import { useLayoutEffect, useSyncExternalStore } from "react";

type ThemeChoice = "system" | "light" | "dark";

const STORAGE_KEY = "theme";
const listeners = new Set<() => void>();

function readChoice(): ThemeChoice {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

function applyChoice(choice: ThemeChoice) {
  const root = document.documentElement;
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  window.addEventListener("storage", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

function setChoice(choice: ThemeChoice) {
  try {
    if (choice === "system") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // storage unavailable: still apply for this page view
  }
  applyChoice(choice);
  listeners.forEach((listener) => listener());
}

const OPTIONS: ThemeChoice[] = ["system", "light", "dark"];

export function ThemeToggle() {
  // Server snapshot is "system" so hydration matches the static HTML.
  const choice = useSyncExternalStore<ThemeChoice>(subscribe, readChoice, () => "system");

  // Dev only: the Strict Mode remount drops attributes the inline script set on <html>.
  useLayoutEffect(() => {
    applyChoice(readChoice());
  }, []);

  return (
    <div role="radiogroup" aria-label="Theme" className="inline-flex gap-1">
      {OPTIONS.map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={choice === option}
          onClick={() => setChoice(option)}
          className="rounded-card border border-line px-2 py-1 text-sm aria-checked:bg-brand-500 aria-checked:text-white"
        >
          {option}
        </button>
      ))}
    </div>
  );
}
```

Verified `[P]`: light OS and nothing stored → no `data-theme`, light surface; dark OS → dark surface through the media
query; explicit choice overrides the OS in both directions; a `dark:` utility flips with it
(`text-brand-500 dark:text-brand-100` → `rgb(47, 125, 246)` / `rgb(217, 234, 255)`); the stored choice is applied
before paint after reload; computed body font is `inter, "inter Fallback", ui-sans-serif, system-ui, sans-serif`;
no console or hydration warnings in production or in `next dev`.

Compiled CSS `[B]`: `.bg-surface{background-color:var(--surface)}`,
`.font-sans{font-family:var(--font-inter), ui-sans-serif, system-ui, sans-serif}`,
`.dark\:text-brand-100:where([data-theme=dark],[data-theme=dark] *){…}` plus the same rule inside
`@media (prefers-color-scheme:dark)` with `:root:not([data-theme=light])`, and
`@font-face{font-family:inter;src:url(../media/InterVariable_latin-….woff2)format("woff2");font-display:swap;font-weight:100 900}`
with an automatic `inter Fallback` face (`size-adjust`, `ascent-override`).

Font file used in the spike: `inter-latin-wght-normal.woff2` (48 KB, variable, latin subset) from the npm package
`@fontsource-variable/inter` 5.3.1 (SIL OFL 1.1), stored as `src/app/fonts/InterVariable-latin.woff2`.
`next dev` served through `http://127.0.0.1:<port>` blocks hot reload
(`Blocked cross-origin request to Next.js dev resource /_next/hmr from "127.0.0.1"`): open `http://localhost:<port>`
or set `allowedDevOrigins` `[R]`.

### 3g. Open Graph image, metadata, robots, sitemap, error / not-found / loading

```tsx
// src/app/opengraph-image.tsx -> ○ /opengraph-image (PNG 1200x630) [B][R]
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

export const alt = "Spike";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// Top-level await at module scope. The font must be ttf, otf or woff (not woff2).
const interBold = await readFile(join(process.cwd(), "src/assets/og/Inter-Bold-latin.woff"));

export default async function Image() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex", // ImageResponse lays out with flexbox only
          flexDirection: "column",
          justifyContent: "center",
          padding: 80,
          background: "#0b0f19",
          color: "#e8edf7",
          fontFamily: "Inter",
        }}
      >
        <div style={{ fontSize: 72, fontWeight: 700 }}>Spike</div>
        <div style={{ fontSize: 32, color: "#9aa6bd", marginTop: 16 }}>Tagline</div>
      </div>
    ),
    { ...size, fonts: [{ name: "Inter", data: interBold, weight: 700, style: "normal" }] },
  );
}
```

- With the file read started at module scope but awaited inside the handler (`const p = readFile(…)` then
  `await p` in `Image()`), the route was `ƒ` in 2 of 6 cold builds and `○` in the rest, with no error. With the
  top-level `await` above it was `○` in 4 of 4 `[B]`.
- Per-segment image: `src/app/(marketing)/blog/[slug]/opengraph-image.tsx` with
  `export default async function Image({ params }: { params: Promise<{ slug: string }> })` → listed as
  `ƒ /blog/[slug]/opengraph-image-…`, served as PNG, and used as that page's `og:image` `[B][P]`.
- A page that sets only `title`/`description` keeps the root image and gets `og:title`/`og:description` derived
  from them `[P]`. A page that sets `openGraph` replaces the parent's whole `openGraph` object, image included `[P]`.
- `metadataBase` comes from `NEXT_PUBLIC_SITE_URL`, which is inlined at build time.
- `generateMetadata` that reads `cookies()`/`headers()` on an otherwise static page is a build error `[B]`.

```ts
// src/app/robots.ts -> ○ /robots.txt
import type { MetadataRoute } from "next";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/api/", "/dashboard", "/jobs", "/settings", "/login"] }],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
```

```ts
// src/app/sitemap.ts -> ○ /sitemap.xml 1d 1w
import type { MetadataRoute } from "next";
import { cacheLife } from "next/cache";
import { listPostSlugs } from "@/lib/data";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  "use cache";
  cacheLife("days");
  const slugs = await listPostSlugs();
  return [
    { url: `${SITE_URL}/`, changeFrequency: "weekly", priority: 1 },
    ...slugs.map((slug) => ({ url: `${SITE_URL}/blog/${slug}`, changeFrequency: "weekly" as const, priority: 0.6 })),
  ];
}
```

```tsx
// src/app/error.tsx -- must be a Client Component
"use client";

import { useEffect } from "react";

export default function ErrorBoundary({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error && "digest" in error ? String(error.digest) : undefined;

  return (
    <main>
      <h1>Something went wrong</h1>
      {digest && <p>Reference: {digest}</p>}
      <button type="button" onClick={() => retry()}>Try again</button>
    </main>
  );
}
```

```tsx
// src/app/global-error.tsx -- replaces the root layout: must render <html> and <body>; globals.css is not applied
"use client";

export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  const message = error instanceof Error ? error.message : "Unknown error";
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", padding: 32 }}>
        <h1>Application error</h1>
        <p>{message}</p>
        <button type="button" onClick={() => retry()}>Try again</button>
      </body>
    </html>
  );
}
```

```tsx
// src/app/not-found.tsx -- Server Component, no props
import Link from "next/link";

export default function NotFound() {
  return (
    <main>
      <h1>Page not found</h1>
      <Link href="/">Back to home</Link>
    </main>
  );
}
```

```tsx
// src/app/(app)/dashboard/loading.tsx -- Suspense fallback for this segment's page; must be deterministic
export default function Loading() {
  return <div aria-busy="true" className="h-24 animate-pulse rounded-card bg-surface-raised" />;
}
```

### 3h. Time, randomness and environment variables

```ts
// src/lib/time.ts -- time reads live in plain helpers so that react-hooks/purity stays quiet.
// Callers must still make the read request-time (io()/connection()) or cache it ("use cache").
export function nowMs(): number {
  return Date.now();
}

export function nowIso(): string {
  return new Date().toISOString();
}
```

Three correct ways to show a time `[B][P]`:

```tsx
// 1. Request time, on every request: io()/connection() first, inside <Suspense>
import { connection } from "next/server"; // or: import { io } from "next/cache"
async function RequestTime() {
  await connection(); // or: await io()
  return <time>{nowIso()}</time>;
}

// 2. Cached stamp: part of the static shell, refreshed with the cache entry
async function getGeneratedAt(): Promise<string> {
  "use cache";
  cacheLife("hours");
  return new Date().toISOString();
}

// 3. Browser clock: client component, server snapshot is null
"use client";
import { useSyncExternalStore } from "react";
function subscribe(onTick: () => void) {
  const id = setInterval(onTick, 1000);
  return () => clearInterval(id);
}
const getSnapshot = () => new Date().toLocaleTimeString("en-US");
const getServerSnapshot = () => null;
export function ClientClock() {
  const time = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return <time>{time ?? "--:--:--"}</time>;
}
```

Time after request data (the case that passes the build and fails at runtime):

```tsx
// WRONG: builds (◐), then logs an error on every request while partialPrefetching is on
async function Expiry() {
  const store = await cookies();
  const expiresAt = Number(store.get("expires")?.value ?? 0);
  return <p>{expiresAt > nowMs() ? "valid" : "expired"}</p>;
}

// RIGHT (a): end the prerender before the time read
async function Expiry() {
  const store = await cookies();
  await connection(); // or await io(); either side of cookies(), but before the time read
  const expiresAt = Number(store.get("expires")?.value ?? 0);
  return <p>{expiresAt > nowMs() ? "valid" : "expired"}</p>;
}

// RIGHT (b): a private cache scope may read cookies() and the clock together; result is prefetched per session
async function readExpiry(): Promise<"valid" | "expired"> {
  "use cache: private";
  const store = await cookies();
  const expiresAt = Number(store.get("expires")?.value ?? 0);
  return expiresAt > nowMs() ? "valid" : "expired";
}
```

What happens where

| Code | `next build` | Runtime (`next start`) |
|---|---|---|
| `new Date()` / `Date.now()` / `Math.random()` in a static page or shell | error (section 5) `[B]`; still an error with `export const instant = false` `[B]` | n/a |
| Same, inside Suspense after `await cookies()` | passes, `◐` `[B]`; ESLint fails if written inline in the component `[B]` | `partialPrefetching: true`: one logged error per document request, per navigation and per prefetch; response still `200` and correct `[R][P]`. `partialPrefetching: false`: no error `[R]` |
| Same, after `await connection()` or `await io()` | passes `[B]` | no error; value changes per request `[R][P]` |
| Same, inside `'use cache'` | passes; `○` or shell `[B]` | value fixed until the entry is regenerated `[R]` |
| Same, inside `'use cache: private'` with `cookies()` | passes `[B]` | no error; no request on navigation after prefetch `[P]` |
| `new Date()` rendered by a client component during prerender | error `…in a Client Component.` `[B]` | use `useSyncExternalStore`, an effect or an event handler |
| Any of them in a Route Handler, Server Action or `proxy.ts` | allowed; a `GET` handler becomes `ƒ` `[B]` | no error `[R]` (Server Action `[D]`) |

`io()` versus `connection()` `[D]` (`app/api-reference/functions/io.md`, added in 16.3.0): outside a cache scope both
exclude the following code from every prerender, at build time and for prefetches. `io()` also works inside
`'use cache'` scopes (no-op there; verified inside a helper called from `'use cache: private'` `[R]`), while
`connection()` throws inside a cache scope. The docs say to prefer `io()` and to use `connection()` only when the
code must wait for a real user request.

Environment variables `[R]`

| Where it is read | Value used |
|---|---|
| Static shell, statically prerendered page, prerendered `GET` handler, `robots.ts`, `sitemap.ts`, module scope evaluated at build | Build-time value, frozen. In the spike the shell environment at build time took precedence over `.env`. |
| After `await io()` / `await connection()`, in dynamic Route Handlers, Server Actions, `proxy.ts`, inside `after()` | Process environment of the running server. |
| `NEXT_PUBLIC_*` | Inlined at build time, also in server code. |

Consequence: a status or health page that reports whether a variable is configured must read it at request time
(below Suspense after `await io()`, or in a dynamic handler); otherwise it reports the build machine's state.

## 4. HTTP status codes: what a page can and cannot do

All rows `[R]` on `next start` unless tagged.

| Where the decision is made | Response |
|---|---|
| `proxy.ts`: `NextResponse.redirect(url)` | `307` + `Location` |
| `proxy.ts`: `NextResponse.rewrite(new URL("/__not-found__", request.url), { status: 404 })` | `404` + root not-found UI |
| Route Handler: `redirect(path)` / `NextResponse.json(body, { status })` | `307` + relative `Location` / the status given |
| Server Action: `redirect(path)` | `303` for a plain form POST; router navigation with JavaScript `[P]` |
| URL that matches no route | `404` + `noindex` |
| Page: `redirect()` inside a Suspense child at request time | **`200`**; HTML carries `<meta id="__next-page-redirect" http-equiv="refresh" content="1;url=/login"/>`; the router redirects in the browser `[P]` |
| Page: `redirect()` at the top of a blocking page (`export const instant = false`, no Suspense) | **`200`**; the document is `<html id="__next_error__">` and redirects in the browser (about 0.3 s `[P]`). A `Twitterbot` user agent received `307`. |
| Page: `notFound()` at request time, nothing stored yet | **`200`** + `<meta name="robots" content="noindex"/>` + not-found UI. A `Twitterbot` user agent received `404`; a `Googlebot` user agent received `200`. |
| `[param]` page with `generateStaticParams`, unknown value | first request `200` + `noindex`; later requests `404` (stored for the `cacheLife` period) |
| `[param]` page without `generateStaticParams`, unknown value | `200` + `noindex` on every request |
| Prerendered param, including a placeholder that calls `notFound()` | the stored status (`200`, or `404` for the placeholder) |
| For comparison, `cacheComponents` off | unknown value on a `generateStaticParams` page: `404` on the first request. `redirect()` inside Suspense: still `200` + meta refresh. |

Consequences

- **Signed-out visitors must be redirected by `proxy.ts`** (real `307`). A page-level guard such as `requireActor()`
  still works for people (they end up on `/login`) but answers `200`.
- **An admin guard that calls `notFound()` answers `200` with the not-found UI**, while a URL that does not exist
  answers `404`. If the two must be indistinguishable by status code, decide it in the proxy with the rewrite
  above; that requires an admin signal the proxy can verify itself. Otherwise accept the `200`.
- **Public SEO pages** need `generateStaticParams` so that unknown values turn into stored `404`s. The first hit on
  an unknown value is a soft 404 with `noindex`. List only existing pages in `sitemap.ts`.
- `htmlLimitedBots` in `next.config.ts` controls which user agents get blocking (non-streamed) responses `[D]`;
  whether adding a user agent there also gives it real status codes was not tested.

## 5. Error catalogue (exact text → fix)

Build errors come from `next build`; add `--debug-prerender` to get source file and line and every failing route.

**Request data, IO and Suspense**

1. Runtime data or uncached IO outside Suspense. Triggers verified: top-level `await cookies()` in a page;
   `await headers()` in the root layout (reported on `/_not-found`); a layout awaiting the session (reported on
   each route below it); top-level `await params` without `generateStaticParams`; top-level `await searchParams`;
   uncached `fetch`; `await new Promise(r => setTimeout(r, 10))`; a `'use cache'` function with
   `cacheLife("seconds")`.
   ``Error: Route "/x": Next.js encountered uncached or runtime data during prerendering.``
   ``…`fetch(...)`, `cookies()`, `headers()`, `params`, `searchParams`, or `connection()` accessed outside of `<Suspense>` prevents the route from being prerendered…``
   (`messages/blocking-prerender-dynamic`). Fix: move the access into a Suspense child, add `loading.tsx` for a
   page, or cache it with `'use cache'`. Last resort `export const instant = false` (a page that awaits
   `cookies()` at its top level then builds as `ƒ` with no shell).
2. `useSearchParams()` in a client component outside Suspense.
   ``Error: Route "/x": Next.js encountered URL data `useSearchParams()` in a Client Component outside of `<Suspense>`.``
   (`messages/blocking-prerender-client-hook`). Fix: wrap the component in `<Suspense>`.
3. `generateMetadata` reads request data on a page that is otherwise static.
   ``Route "/x": Next.js encountered uncached or runtime data in `generateMetadata()`.``
   (`messages/blocking-prerender-metadata-runtime`). Fix: static `metadata`, or cache the lookup with `'use cache'`.
4. `params`/`searchParams` awaited at the top of a page that has `generateStaticParams` (builds; reported by
   `next dev` only).
   ``Error: Route "/blog/[slug]": Next.js encountered URL data during prerendering or a navigation. `params` or `searchParams` accessed outside of `<Suspense>` may prevent the navigation from being instant…``
   (`messages/instant-shell-url-data`; "generateStaticParams does not resolve this error"). Fix: synchronous page,
   `await params` in a Suspense child (section 3b).
5. `generateStaticParams` returns `[]`.
   ``Error: When using Cache Components, all `generateStaticParams` functions must return at least one result.``
   (`messages/empty-generate-static-params`). Fix: at least one real entry, or a placeholder that calls
   `notFound()`.

**Time and randomness**

6. `new Date()` / `Date.now()` / `Math.random()` during prerender.
   ``Error: Route "/x": Next.js encountered the unstable value `new Date()` while prerendering.``
   (`messages/blocking-prerender-current-time`, `…-random`). `export const instant = false` does not help.
   Fix: `await io()` or `await connection()` first inside Suspense, or `'use cache'`, or a client effect.
7. The same message **in the server log at runtime, not at build**, for a time read that follows `cookies()`,
   `headers()` or `params` (including the Supabase client, stack `__loadSession`). Fix: `await io()` before the read
   or before creating the client; or `'use cache: private'`.
8. Time read rendered by a client component.
   ``Error: Route "/x": Next.js encountered the unstable value `new Date()` in a Client Component.``
   (`messages/blocking-prerender-current-time-client`). Fix: `useSyncExternalStore` with a `null` server snapshot,
   `useEffect`, or an event handler.
9. ESLint, time read written inline in a component (the build itself passes).
   ``Error: Cannot call impure function during render`` followed by `` `Date.now` is an impure function. `` (rule
   `react-hooks/purity`). Fix: call a helper from `src/lib/time.ts`.

**Caching**

10. Request API inside `'use cache'`.
    ``Error: Route "/x": `cookies()` can't be read inside `"use cache"`. Read it outside the cached function and pass what you need as an argument.``
    (`messages/next-request-in-use-cache`). Fix: pass the value as an argument, or use `'use cache: private'`.
11. `'use cache'` in a Route Handler body.
    ``Error: Only plain objects, and a few built-ins, can be passed to Client Components from Server Components. Classes or null prototypes are not supported.``
    Fix: cache a data helper and build the `Response` outside it.
12. Short-lived cache nested in a cache without its own lifetime.
    ``Error: Route "/x": A nested `"use cache"` with a short `expire` (under 5 minutes) is inside an outer `"use cache"` that has no `cacheLife()`.``
    (`messages/nested-use-cache-no-explicit-cachelife`). Fix: add `cacheLife()` to the outer function.
13. `revalidateTag("posts")`. ``error TS2554: Expected 2 arguments, but got 1.`` Fix: `revalidateTag("posts", "max")`.
14. `updateTag()` or `refresh()` in a Route Handler (runtime, `500`).
    ``Error: updateTag can only be called from within a Server Action. To invalidate cache tags in Route Handlers or other contexts, use revalidateTag instead.``
    ``refresh can only be called from within a Server Action.``
15. `'use cache'` with `cacheComponents` off.
    ``Error: To use "use cache", please enable the feature flag `cacheComponents` in your Next.js config.``

**Segment config and files**

16. `export const dynamic = "force-dynamic"` (also `revalidate`, `runtime`) in a page or Route Handler.
    ``Error: Route segment config "dynamic" is not compatible with `nextConfig.cacheComponents`. Please remove it.``
    Fix: delete it. Request-time: `await io()`. Lifetime: `cacheLife()`. Runtime: Node.js is the only option.
17. `export const instant` in a `"use client"` page.
    ``Error: Next.js can't recognize the exported `instant` field in route. "instant" is a route segment config and can only be used when the segment is a Server Component module.``
18. `page.tsx` and `route.ts` in one segment.
    ``Conflicting route and page at /x: route at /x/route and page at /x/page``
19. `middleware.ts` next to `proxy.ts`.
    ``Error: Both middleware file "./src/src/middleware.ts" and proxy file "./src/src/proxy.ts" are detected. Please use "./src/src/proxy.ts" only.``
    (`messages/middleware-to-proxy`; the doubled `src/` is what the build prints for files in `src/`).
20. `export const runtime` in `proxy.ts`.
    ``Error: Route segment config is not allowed in Proxy file at "./src/proxy.ts". Proxy always runs on Node.js runtime.``
21. `partialPrefetching: true` without `cacheComponents`.
    ``Error: `partialPrefetching` requires `cacheComponents` to be enabled. Please update your next.config.ts accordingly.``

**Server/client boundary**

22. Client component imports a `server-only` module (four errors, among them):
    ``'server-only' cannot be imported from a Client Component module``
    ``You're importing a module that depends on "next/headers" into a React Client Component module.``
    ``It is not allowed to define inline "use cache" annotated functions in Client Components.``
    Fix: pass data down as props, or call a Server Action.
23. Non-async export from a `"use server"` file.
    ``Error: A "use server" file can only export async functions, found object.``
    (`messages/invalid-use-server-value`). Fix: move constants and schemas to another module.
24. Cookie write while rendering (runtime).
    ``Cookies can only be modified in a Server Action or Route Handler.``
25. `cookies()` inside `after()` in a Server Component (runtime).
    ``Route … used `cookies()` inside `after()` while rendering. This is not supported.``
26. Catch-all `try/catch` around a request API in a `GET` handler (build log, build still passes).
    ``Error: During prerendering, `cookies()` rejects when the prerender is complete.`` (digest
    `HANGING_PROMISE_REJECTION`). Fix: do not catch around `cookies()`/`headers()`; catch around your own IO.
27. Cross-origin Server Action POST (runtime, `500`). ``Error: Invalid Server Actions request.``

**Tooling**

28. `tsc --noEmit` on a clean checkout. ``error TS2304: Cannot find name 'PageProps'.`` (also `LayoutProps`,
    `RouteContext`). Fix: `npx next typegen` first.
29. `next dev` opened through `127.0.0.1`.
    ``⚠ Blocked cross-origin request to Next.js dev resource /_next/hmr from "127.0.0.1"`` Fix: use `localhost`, or
    set `allowedDevOrigins`.
30. A second server on a port that is still in use fails with `EADDRINUSE` while the old process keeps serving the
    old build, and it can write stale entries into a rebuilt `.next`. Stop the old process, delete `.next`,
    rebuild.

## 6. Verification commands

```bash
export NEXT_TELEMETRY_DISABLED=1
npx next build                         # exit 0, then read the route table (markers in section 1)
npx next build --debug-prerender       # only when a prerender error needs file/line and the full list of routes
npx next typegen && npx tsc --noEmit   # typegen writes .next/types; required on a clean checkout
npx eslint .                           # catches react-hooks/purity and friends
npx next start -p 3000                 # production server for the checks below
```

```bash
# static page: expect 200, x-nextjs-cache: HIT
curl -sI http://localhost:3000/ | grep -i -E "^HTTP|x-nextjs-cache|cache-control"
# protected page without a session: expect 307 and location: /login?next=…
curl -s -o /dev/null -w "%{http_code} %header{location}\n" http://localhost:3000/dashboard
# dynamic GET handler: the value must change between two calls
curl -s http://localhost:3000/api/health; curl -s http://localhost:3000/api/health
```

Checklist after every build

- Signed-in pages are `◐`. A signed-in page marked `ƒ` has lost its shell (something blocks above Suspense or
  `instant = false` is set). A signed-in page marked `○` is not reading the session at all.
- Every `GET` Route Handler that must run per request is `ƒ`. A handler marked `○` is frozen at build time.
- Public cached pages show revalidate/expire columns (`1h 1d` for `cacheLife("hours")`).
- While clicking through signed-in pages against `next start` (and in `next dev`), the server log must not contain
  `Next.js encountered the unstable value`. `next build` cannot catch this case.
- `next dev` reports instant-navigation problems that `next build` accepts (error 4 in section 5). Open new routes
  in `next dev` once and read the overlay.

File facts: `next build` and `next typegen` make `next-env.d.ts` import `./.next/types/routes.d.ts`; `next dev`
rewrites it to `./.next/dev/types/routes.d.ts`. The file is ignored by git in this repository.

This repository's `typecheck` and `check` scripts call `tsc --noEmit` directly. On a clean checkout (CI) that fails
with `TS2304: Cannot find name 'PageProps'` as soon as one file uses the typed helpers, unless `next typegen` or a
build ran first `[B]`. Run `npx next typegen` before them.

Bundled docs worth opening before touching a topic (under `node_modules/next/dist/docs/`):
`app/getting-started/caching.md`, `app/guides/migrating-to-cache-components.md`, `app/guides/authentication.md`,
`app/guides/data-security.md`, `app/guides/prefetching.md`, `app/api-reference/directives/use-cache.md`,
`…/directives/use-cache-private.md`, `…/functions/io.md`, `…/functions/connection.md`, `…/functions/cacheLife.md`,
`…/functions/revalidateTag.md`, `…/functions/updateTag.md`, `…/functions/after.md`,
`…/file-conventions/proxy.md`, `…/file-conventions/route.md`, `…/file-conventions/dynamic-routes.md`,
`…/file-conventions/error.md`, `…/file-conventions/route-segment-config/{instant,maxDuration,prefetch}.md`,
`…/config/next-config-js/{cacheComponents,partialPrefetching,htmlLimitedBots}.md`, and `messages/*.md` for every
error slug quoted above.

## 7. What was verified, and how

| Pattern | `next build` + `tsc` + `eslint` | curl against `next start` | Browser (Playwright) |
|---|---|---|---|
| a. Session module, sync shell layout, streaming user menu, per-user cached data | yes | shell + streamed content, `private, no-store` | redirect to login, login, streamed menu and stats, logout |
| a. React `cache()` request dedupe with a non-serializable result | yes | one execution per request | – |
| a. Supabase server client inside pages, a handler and the proxy (fake URL and key) | yes | error / no-error matrix in 3a | prefetch and navigation behaviour |
| b. Static page, cached page, `[slug]` with `generateStaticParams`, placeholder param | yes | statuses and cache headers in 3b | metadata, `og:image`, not-found UI |
| c. Server Action form with `useActionState`, validation, redirect | yes | plain form POST: errors, `303`, cookie | errors shown, values kept, redirect |
| c. Polling client every 2 s | yes | – | request spacing, stop on terminal status |
| d. JSON handlers, dynamic params, `maxDuration`, `after()`, cached `GET`, revalidation, cron-style `GET`, cookie + redirect | yes | every status and header in 3d | `202` then progress through polling |
| e. `proxy.ts` redirect, sliding cookie, matcher, 404 rewrite | yes | `307`, `Set-Cookie`, `401` for `/api` | invalid cookie removed, no redirect loop |
| f. `@theme`, `@theme inline`, `@custom-variant dark`, `next/font/local` | yes, compiled CSS inspected | – | light/dark by OS and by `data-theme`, font family, no flash after reload |
| g. OG image, metadata, robots, sitemap, error / not-found / loading files | yes | PNG 1200x630, `robots.txt`, `sitemap.xml` | titles, `og:*` tags, not-found UI |
| h. Time, randomness, env under Cache Components | yes, every failing variant captured | per-request errors, frozen and runtime env | request time changes, cached stamp stable, client clock |
| `partialPrefetching: false` with `cacheComponents: true` | yes (spike unchanged) | no time-after-cookies error | 38/38 checks |
| `cacheComponents` off | fails until every `'use cache'`/`cacheLife`/`cacheTag` line is removed (24 lines in the spike), then builds | status comparison in section 4 | – |

## 8. Recommendation: keep `cacheComponents: true` and `partialPrefetching: true`

Workload assumed: mostly signed-in dynamic pages, some public SEO pages, many API Route Handlers, long-running
handlers (up to 300 s) that use `after()`.

Keep both flags. Reasons, in order of weight:

1. **It is where the framework is going.** `partialPrefetching.md`: "Both features will be enabled everywhere in
   the next major release, and the options will be removed." `cacheComponents.md` says to set
   `partialPrefetching` to `false` only while migrating an older Cache Components app. Code written for the legacy
   model would have to be re-audited page by page later (Suspense placement, segment configs, caching calls).
2. **The API surface the app is built from does not get in the way.** Non-`GET` Route Handlers are untouched.
   `GET` handlers that read the request stay dynamic. `maxDuration = 300` and `after()` build and run under Cache
   Components `[B][R]`. The only handler trap is the prerendered `GET` (fact 5), visible in the route table.
3. **Signed-in pages get a prerendered shell plus streamed personal content** (`◐`), which is the best case for
   perceived speed, and the build proves that no page blocks on request data by accident.
4. **Public SEO pages get static and incremental pages with tag invalidation** through `'use cache'`,
   `cacheLife`, `cacheTag`, `generateStaticParams`. With the flag off none of these exist
   (`To use "use cache", please enable the feature flag cacheComponents`); `/pricing` in the spike became static
   forever and `/api/config` became fully dynamic until legacy options were added back.
5. **Mistakes fail at build time** with precise messages (section 5) instead of silently changing rendering mode.

Costs, each with a verified mitigation:

| Cost | Mitigation |
|---|---|
| Pages cannot answer `307`/`404` at request time (section 4). The legacy model returns a real `404` on the first request for unknown params; it has the same `200` for redirects inside Suspense. | Redirect in `proxy.ts`. `generateStaticParams` on SEO pages. Accept the soft 404 (`noindex`) on the first hit. |
| Time read after request data logs an error per request with `partialPrefetching` on; the Supabase client triggers it. Not caught by `next build`. | `await io()` first in the Supabase client factory (one line); server-log check in section 6. |
| `dynamic`, `revalidate`, `runtime` exports are gone; most third-party guides still show them. | Section 5, item 16. Follow this file over external snippets. |
| Every async region needs a Suspense boundary and a deterministic fallback. | Sync layouts and pages, `loading.tsx`, the patterns in section 3. |
| Platform behaviour (Partial Prerender delivery, `after()`, `maxDuration`) was verified only on the Node server. | Smoke-test the first deployment with the section 6 checks. |

If something forces a retreat, do it in this order:

1. `partialPrefetching: false` only. The spike built and passed all 38 browser checks unchanged, and the
   time-after-cookies error disappeared `[R]`. Lost: the per-session runtime shell prefetch (navigation fetches
   dynamic content on click instead). The option disappears in the next major, so keep the `io()` discipline anyway.
2. `cacheComponents: false` only as a last resort: every `'use cache'`, `cacheLife`, `cacheTag` line must go,
   caching moves to legacy APIs, signed-in pages become `ƒ` with no prerendered shell, and
   `partialPrefetching` cannot stay on (config error).

## 9. UNVERIFIED

- Everything on Vercel: delivery of `◐` pages, `after()` and `maxDuration` enforcement, cron invocation, cache
  storage for `'use cache'`, behaviour of `request.url`. Limits quoted in 3d are from Vercel's public docs.
- `maxDuration` enforcement of any kind: `next start` does not enforce it.
- `after()` with promises that are not awaited, and `after()` cut off at the duration limit.
- `await io()` inside a Server Action (docs: resolves immediately); `Date.now()` inside a Server Action.
- The exact composition "Supabase client factory with `io()` inside a React `cache()` actor function". Each part
  was verified separately (factory order in pages; `cache()` with `io()` + `cookies()`).
- Supabase behaviour against a real project (token refresh, `getClaims()` with real keys). Only SDK-internal clock
  reads were observed, with a fake session cookie.
- A group-level `(app)/loading.tsx` covering all pages of the group (same-segment `loading.tsx` was verified).
- `[param]` page without `generateStaticParams` in the Suspense form: status behaviour was measured on the blocking
  form only.
- That `updateTag()` expires entries immediately and that `revalidateTag(tag, { expire: 0 })` blocks the next read.
- `fetchCache` and `dynamicParams` exports as build errors (docs only).
- Whether `<Link>` prefetching would invoke a `GET` Route Handler it points at. Avoid such links regardless.
- Nonce-based Content Security Policy. Docs: "Partial Prerendering (PPR) is incompatible with nonce-based CSP"
  (`app/guides/content-security-policy.md`).
- `use cache: remote`, custom cache handlers, `unauthorized()` / `forbidden()`, `ensureStatic`,
  `preferredRegion`, deployment adapters other than the Node server.
- Whether `htmlLimitedBots` changes status codes for user agents added to it.
- Environment variable precedence beyond what the spike showed (shell environment at build time over `.env`).
