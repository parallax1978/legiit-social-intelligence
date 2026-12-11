import "server-only";
import { createServerClient } from "@supabase/ssr";
import { io } from "next/cache";
import { cookies } from "next/headers";
import { isSessionCookieName, sessionCookieOptions, sessionWrites, watchAuthCalls, type AuthCallWatch } from "@/lib/auth/session-cookie";
import { env } from "@/lib/env";
import type { Database } from "./database.types";
import type { Db } from "./service";

export { SESSION_COOKIE_NAME, isSessionCookieName, sessionCookieOptions } from "@/lib/auth/session-cookie";

/** The cookie-bound client together with what it saw of the auth server during this request. */
export type SessionClient = { db: Db; authCalls: AuthCallWatch };

/**
 * `userClient()` plus its auth-call watch: `authCalls.troubled()` tells whether the auth server
 * was busy (429), failing (5xx) or unreachable during this request, so that a missing user can be
 * told apart from an auth server that could not answer.
 */
export async function sessionClient(): Promise<SessionClient> {
  // First: the Supabase client reads the clock, which must not happen inside a prerender
  // (docs/notes/NEXT_CONVENTIONS.md, section 3h).
  await io();
  const store = await cookies();
  const authCalls = watchAuthCalls();
  const db = createServerClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
    db: { schema: "intel" },
    cookieOptions: sessionCookieOptions(),
    global: { fetch: authCalls.fetch },
    cookies: {
      getAll() {
        return store.getAll();
      },
      setAll(cookiesToSet) {
        try {
          // A session is never dropped because the auth server was busy (429) or failing (5xx).
          for (const { name, value, options } of sessionWrites(cookiesToSet, authCalls.troubled())) store.set(name, value, options);
        } catch {
          // Rendering a Server Component: cookies are read-only here. The proxy refreshes the session.
        }
      },
    },
  });
  return { db, authCalls };
}

/**
 * The cookie-bound Supabase client of the current request: it acts as the signed-in customer
 * (anon key + their session), so row-level security applies to everything it reads.
 *
 * Create one per request and never share it. It can write cookies only inside a Server Action or
 * a Route Handler; while rendering, the session is kept fresh by `src/proxy.ts` instead.
 */
export async function userClient(): Promise<Db> {
  return (await sessionClient()).db;
}

/**
 * Remove every session cookie of this application from the browser. Only works in a Server Action
 * or a Route Handler. Used when signing out must succeed even if the auth service cannot be reached.
 */
export async function clearSessionCookies(): Promise<void> {
  const store = await cookies();
  const options = sessionCookieOptions();
  for (const cookie of store.getAll()) {
    if (!isSessionCookieName(cookie.name)) continue;
    store.set(cookie.name, "", { path: options.path, sameSite: options.sameSite, httpOnly: options.httpOnly, secure: options.secure, maxAge: 0 });
  }
}
