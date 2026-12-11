import { redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import { applyUnsubscribe, verifyUnsubscribeToken, type UnsubscribeClaim } from "@/lib/email/unsubscribe";
import { AUTH_LIMITS, buckets, clientIp, takeLimit } from "@/lib/limits/rate";

/**
 * The address in the "Unsubscribe" link and in the List-Unsubscribe header of every non-essential email.
 *
 *   GET  /email/unsubscribe?token=...   a person clicked the link: show the preferences page.
 *        Nothing changes on GET, because mail scanners follow links too.
 *   POST /email/unsubscribe?token=...   one-click unsubscribe (RFC 8058): the mail provider posts
 *        "List-Unsubscribe=One-Click" on the customer's behalf. No sign-in and no cookie are involved;
 *        the signed token says whose preference changes, and that is all it can do.
 */

const PREFERENCES_PATH = "/email/preferences";

function readClaim(token: string): UnsubscribeClaim | null {
  try {
    return verifyUnsubscribeToken(token);
  } catch {
    // The signing secret is not configured: treat every link as invalid rather than fail the request.
    return null;
  }
}

function plain(message: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(`${message}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers } });
}

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get("token") ?? "";
  const valid = readClaim(token) !== null;
  redirect(valid ? `${PREFERENCES_PATH}?token=${encodeURIComponent(token)}` : `${PREFERENCES_PATH}?notice=invalid_link`);
}

export async function POST(request: NextRequest) {
  const ip = clientIp(request.headers);
  let token = request.nextUrl.searchParams.get("token") ?? "";
  if (token === "") {
    // A form on our own preferences page may send the token in the body instead.
    try {
      const value = (await request.formData()).get("token");
      if (typeof value === "string") token = value;
    } catch {
      // No readable body: the token stays empty and is refused below.
    }
  }

  // The signed token is checked first: a valid one-click unsubscribe is never refused for load,
  // because mail providers post them from a few shared addresses (finding 9). Only requests with
  // a token that is not valid count against the visitor's address.
  const claim = readClaim(token);
  if (!claim) {
    try {
      const limit = await takeLimit(buckets.unsubscribeInvalidIp(ip), AUTH_LIMITS.unsubscribeInvalidPerIp);
      if (!limit.allowed) {
        return plain("Too many requests. Please try again in a few minutes.", 429, { "Retry-After": String(limit.retryAfterSeconds) });
      }
    } catch {
      return plain("We could not process that just now. Please try again in a moment.", 503);
    }
    return plain("This unsubscribe link is not valid.", 400);
  }

  const saved = await applyUnsubscribe(claim);
  if (!saved) return plain("We could not save that just now. Please try again in a moment.", 503);
  return plain("You have been unsubscribed.", 200);
}
