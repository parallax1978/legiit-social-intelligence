import "server-only";
import { createServerClient, type CookieOptionsWithName } from "@supabase/ssr";
import { io } from "next/cache";
import { cookies } from "next/headers";
import { env } from "@/lib/env";
import type { Database } from "./database.types";
import type { Db } from "./service";

/**
 * Name of this application's session cookie (long sessions are split into `li-auth.0`, `li-auth.1`, …).
 * Deliberately not the Supabase default: the Supabase project is shared with the previous
 * application, and the two must never read or overwrite each other's browser session.
 */
export const SESSION_COOKIE_NAME = "li-auth";

/**
 * How the session cookie is written. `src/proxy.ts` and `userClient()` must use the same options.
 * HttpOnly: the browser never talks to Supabase directly, so scripts have no reason to read it.
 */
export function sessionCookieOptions(): CookieOptionsWithName {
  return {
    name: SESSION_COOKIE_NAME,
    path: "/",
    sameSite: "lax",
    httpOnly: true,
    secure: env.siteUrl().startsWith("https://"),
  };
}

export function isSessionCookieName(name: string): boolean {
  return name === SESSION_COOKIE_NAME || name.startsWith(`${SESSION_COOKIE_NAME}.`) || name.startsWith(`${SESSION_COOKIE_NAME}-`);
}

/**
 * The cookie-bound Supabase client of the current request: it acts as the signed-in customer
 * (anon key + their session), so row-level security applies to everything it reads.
 *
 * Create one per request and never share it. It can write cookies only inside a Server Action or
 * a Route Handler; while rendering, the session is kept fresh by `src/proxy.ts` instead.
 */
export async function userClient(): Promise<Db> {
  // First: the Supabase client reads the clock, which must not happen inside a prerender
  // (docs/notes/NEXT_CONVENTIONS.md, section 3h).
  await io();
  const store = await cookies();
  return createServerClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
    db: { schema: "intel" },
    cookieOptions: sessionCookieOptions(),
    cookies: {
      getAll() {
        return store.getAll();
      },
      setAll(cookiesToSet) {
        try {
          for (const { name, value, options } of cookiesToSet) store.set(name, value, options);
        } catch {
          // Rendering a Server Component: cookies are read-only here. The proxy refreshes the session.
        }
      },
    },
  });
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
