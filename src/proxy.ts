import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { REFERRAL_COOKIE, REFERRAL_COOKIE_MAX_AGE_SECONDS, normalizeReferralCode, proxyApplies, recordReferralVisit, signInFirst } from "@/lib/auth/proxy-helpers";
import { REQUEST_PATH_HEADER, loginPath } from "@/lib/auth/redirects";
import { isSessionCookieName, sessionCookieOptions, sessionWrites, watchAuthCalls } from "@/lib/auth/session-cookie";
import { env } from "@/lib/env";
import { clientIp } from "@/lib/limits/ip";
import type { Database } from "@/lib/supabase/database.types";

/**
 * Runs before every page request. It does three small things and nothing else:
 *
 * 1. keeps the session cookie fresh, so pages (which cannot write cookies while rendering) always
 *    see a valid session; a session is never removed because the auth server was busy (429) or
 *    failing (5xx) at that moment;
 * 2. tells the page which path was asked for, so a signed-out visitor can be sent back after signing in;
 * 3. remembers a referral code (`?ref=CODE`) in a cookie and counts the visit in the background.
 *
 * As a shortcut only, a visitor with no session cookie at all who opens a signed-in page is sent to
 * the sign-in page at once (instead of the page doing it after rendering). It never decides who may
 * see a page: pages, server actions and route handlers do that themselves (`requireActor()` and friends). It must never fail a request, so every step is allowed to fail quietly.
 *
 * Nothing it imports may carry `import "server-only"` (docs/notes/NEXT_CONVENTIONS.md, section 2).
 */

const MAX_PATH_LENGTH = 2048;

/** The path and query the visitor asked for, without the router's own parameter. */
function requestedPath(request: NextRequest): string {
  const { pathname } = request.nextUrl;
  const params = new URLSearchParams(request.nextUrl.searchParams);
  params.delete("_rsc");
  const query = params.toString();
  const full = query ? `${pathname}?${query}` : pathname;
  if (full.length <= MAX_PATH_LENGTH) return full;
  return pathname.length <= MAX_PATH_LENGTH ? pathname : "/";
}

/** A person opening a page, as opposed to the router or the browser fetching something ahead of time. */
function isPageView(request: NextRequest): boolean {
  if (request.method !== "GET") return false;
  const purpose = `${request.headers.get("sec-purpose") ?? ""} ${request.headers.get("purpose") ?? ""}`.toLowerCase();
  if (purpose.includes("prefetch") || purpose.includes("prerender")) return false;
  const destination = request.headers.get("sec-fetch-dest");
  if (destination) return destination === "document";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

export async function proxy(request: NextRequest, event: NextFetchEvent): Promise<NextResponse> {
  // The same rule as `config.matcher` below, for requests that reach the proxy another way.
  if (!proxyApplies(request.nextUrl.pathname)) return NextResponse.next();

  const requested = requestedPath(request);
  // Always set (and so always overwrite) the header: a value sent by the browser is never passed on.
  const forward = (): NextResponse => {
    const headers = new Headers(request.headers);
    headers.set(REQUEST_PATH_HEADER, requested);
    return NextResponse.next({ request: { headers } });
  };
  let response = forward();

  const hasSession = request.cookies.getAll().some((cookie) => isSessionCookieName(cookie.name));
  if (!hasSession && request.method === "GET" && signInFirst(request.nextUrl.pathname)) {
    response = NextResponse.redirect(new URL(loginPath({ next: requested }), request.url), 307);
  }

  try {
    if (hasSession) {
      const authCalls = watchAuthCalls();
      const supabase = createServerClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
        db: { schema: "intel" },
        cookieOptions: sessionCookieOptions(),
        global: { fetch: authCalls.fetch },
        cookies: {
          getAll() {
            return request.cookies.getAll();
          },
          setAll(cookiesToSet, headers) {
            // A busy (429) or failing (5xx) auth server is not a reason to drop the session.
            const writes = sessionWrites(cookiesToSet, authCalls.troubled());
            if (writes.length === 0) return;
            // The refreshed session must reach both the page being rendered now and the browser.
            for (const { name, value } of writes) {
              if (value === "") request.cookies.delete(name);
              else request.cookies.set(name, value);
            }
            response = forward();
            for (const { name, value, options } of writes) response.cookies.set(name, value, options);
            for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
          },
        },
      });
      // Verifies the token and, when it has expired, exchanges the refresh token for a new session.
      await supabase.auth.getClaims();
    }
  } catch {
    // Signed-in pages check the session again themselves; here a failure only means "not refreshed".
  }

  try {
    const code = normalizeReferralCode(request.nextUrl.searchParams.get("ref"));
    if (code) {
      response.cookies.set(REFERRAL_COOKIE, code, {
        maxAge: REFERRAL_COOKIE_MAX_AGE_SECONDS,
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: sessionCookieOptions().secure,
      });
      if (isPageView(request)) {
        // Counted after the response has been sent; limited per visitor address inside.
        event.waitUntil(recordReferralVisit(code, clientIp(request.headers, env.onVercel())).then(() => undefined));
      }
    }
  } catch {
    // A referral that is not recorded is not worth a failed page.
  }

  return response;
}

export const config = {
  // Every path except Next internals, the endpoints that authenticate with their own secret or API
  // key (whole path segments only), and files (a dot in the last segment). `proxyApplies` in
  // src/lib/auth/proxy-helpers.ts is the same rule; tests/unit/auth-security.test.ts compares them.
  matcher: ["/((?!(?:_next|api/cron|api/worker|api/v1|api/mcp)(?:/|$))(?!(?:.*/)?[^/]*\\.[^/]*$).*)"],
};
