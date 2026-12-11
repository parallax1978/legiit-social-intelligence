import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { REQUEST_PATH_HEADER } from "@/lib/auth/redirects";
import { env } from "@/lib/env";
import { clientIp } from "@/lib/limits/rate";
import { REFERRAL_COOKIE, REFERRAL_COOKIE_MAX_AGE_SECONDS, normalizeReferralCode, recordReferralVisit } from "@/lib/referrals/record";
import type { Database } from "@/lib/supabase/database.types";
import { isSessionCookieName, sessionCookieOptions } from "@/lib/supabase/server";

/**
 * Runs before every page request. It does three small things and nothing else:
 *
 * 1. keeps the session cookie fresh, so pages (which cannot write cookies while rendering) always
 *    see a valid session;
 * 2. tells the page which path was asked for, so a signed-out visitor can be sent back after signing in;
 * 3. remembers a referral code (`?ref=CODE`) in a cookie and counts the visit in the background.
 *
 * It never decides who may see a page: pages, server actions and route handlers do that themselves
 * (`requireActor()` and friends). It must never fail a request, so every step is allowed to fail quietly.
 */

/** Requests that never need a session: Next internals, machine endpoints with their own credentials, files. */
const SKIPPED_PREFIXES = ["/_next", "/api/cron", "/api/worker", "/api/v1", "/api/mcp"];
const MAX_PATH_LENGTH = 2048;
/** A refresh that hangs must not hang the whole site. */
const AUTH_TIMEOUT_MS = 5000;

function isSkipped(pathname: string): boolean {
  if (SKIPPED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) return true;
  return pathname.slice(pathname.lastIndexOf("/") + 1).includes(".");
}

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
  if (isSkipped(request.nextUrl.pathname)) return NextResponse.next();

  const requested = requestedPath(request);
  // Always set (and so always overwrite) the header: a value sent by the browser is never passed on.
  const forward = (): NextResponse => {
    const headers = new Headers(request.headers);
    headers.set(REQUEST_PATH_HEADER, requested);
    return NextResponse.next({ request: { headers } });
  };
  let response = forward();

  try {
    if (request.cookies.getAll().some((cookie) => isSessionCookieName(cookie.name))) {
      const supabase = createServerClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
        db: { schema: "intel" },
        cookieOptions: sessionCookieOptions(),
        global: {
          fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(AUTH_TIMEOUT_MS) }),
        },
        cookies: {
          getAll() {
            return request.cookies.getAll();
          },
          setAll(cookiesToSet, headers) {
            // The refreshed session must reach both the page being rendered now and the browser.
            for (const { name, value } of cookiesToSet) {
              if (value === "") request.cookies.delete(name);
              else request.cookies.set(name, value);
            }
            response = forward();
            for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, options);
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
        event.waitUntil(recordReferralVisit(code, clientIp(request.headers)).catch(() => undefined));
      }
    }
  } catch {
    // A referral that is not recorded is not worth a failed page.
  }

  return response;
}

export const config = {
  // Everything except static assets, files, and the endpoints that authenticate with their own secret or API key.
  matcher: ["/((?!_next/static|_next/image|api/cron|api/worker|api/v1|api/mcp|favicon.ico|sitemap.xml|robots.txt|.*\\..*).*)"],
};
