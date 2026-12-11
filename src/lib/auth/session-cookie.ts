import type { CookieOptionsWithName } from "@supabase/ssr";
import { env } from "@/lib/env";

/**
 * The session cookie, shared by `src/proxy.ts`, `userClient()` and the server actions.
 *
 * No `server-only` here: the proxy imports this file (docs/notes/NEXT_CONVENTIONS.md, section 2).
 * No I/O except the guarded `fetch` that `watchAuthCalls` hands to the Supabase client.
 */

/**
 * Name of this application's session cookie (long sessions are split into `li-auth.0`, `li-auth.1`, …).
 * Deliberately not the Supabase default: the Supabase project is shared with the previous
 * application, and the two must never read or overwrite each other's browser session.
 */
export const SESSION_COOKIE_NAME = "li-auth";

/**
 * How the session cookie is written. `src/proxy.ts` and `userClient()` must use the same options.
 * HttpOnly: the browser never talks to Supabase directly, so scripts have no reason to read it.
 * Secure on the production deployment always, elsewhere whenever the site is served over https.
 */
export function sessionCookieOptions(): CookieOptionsWithName {
  return {
    name: SESSION_COOKIE_NAME,
    path: "/",
    sameSite: "lax",
    httpOnly: true,
    secure: env.secureCookies(),
  };
}

export function isSessionCookieName(name: string): boolean {
  return name === SESSION_COOKIE_NAME || name.startsWith(`${SESSION_COOKIE_NAME}.`) || name.startsWith(`${SESSION_COOKIE_NAME}-`);
}

/** How long one call to the auth server may take before it counts as failed. */
export const AUTH_TIMEOUT_MS = 5000;

/**
 * Watches the auth server's answers during one request. When it answered 429 (its shared rate
 * limit) or 5xx, or could not be reached, a session that the Supabase client then wants to remove
 * was not proven invalid: the auth server was only busy. `sessionWrites` keeps such a session.
 */
export type AuthCallWatch = {
  /** Pass as `global.fetch` to the Supabase client. Adds a timeout to every call. */
  fetch: typeof fetch;
  /** True once any auth call of this request was refused for load or failed to arrive. */
  troubled: () => boolean;
};

export function isAuthTroubleStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function watchAuthCalls(timeoutMs: number = AUTH_TIMEOUT_MS): AuthCallWatch {
  let troubled = false;
  const guarded: typeof fetch = async (input, init) => {
    try {
      const response = await fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs) });
      if (isAuthTroubleStatus(response.status)) troubled = true;
      return response;
    } catch (err) {
      troubled = true;
      throw err;
    }
  };
  return { fetch: guarded, troubled: () => troubled };
}

/**
 * The cookie writes to apply. When every write is a removal (the client is dropping the session)
 * and the auth server was busy or unreachable during this request, nothing is written: the
 * session stays, and the next request tries again. Any other set of writes is applied whole, so a
 * session that shrinks from two cookie chunks to one never keeps a stale chunk.
 */
export function sessionWrites<T extends { value: string }>(writes: T[], troubled: boolean): T[] {
  if (!troubled) return writes;
  const removesOnly = writes.length > 0 && writes.every((write) => write.value === "");
  return removesOnly ? [] : writes;
}
