import { env } from "@/lib/env";
import { AUTH_TIMEOUT_MS } from "./session-cookie";
import { ipBucketKey } from "@/lib/limits/ip";

/**
 * What `src/proxy.ts` needs besides the session cookie: which requests it handles, and the
 * referral cookie and visit count.
 *
 * No `server-only` (the proxy imports this file, docs/notes/NEXT_CONVENTIONS.md section 2), and
 * no import of a module that has it. The one database call goes straight to the Data API with the
 * service key read from the environment at call time.
 */

/** Paths the proxy leaves alone: Next internals, and endpoints that authenticate with their own secret or key. */
export const PROXY_SKIPPED_PREFIXES = ["/_next", "/api/cron", "/api/worker", "/api/v1", "/api/mcp"] as const;

/**
 * Does the proxy handle this path? The same rule as `config.matcher` in `src/proxy.ts`
 * (tests/unit/auth-security.test.ts compares the two with Next's own matcher compiler):
 * every path except the skipped prefixes (whole segments only) and files, i.e. paths whose
 * last segment contains a dot ("/favicon.ico", "/brand/logo.svg").
 */
export function proxyApplies(pathname: string): boolean {
  if (PROXY_SKIPPED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) return false;
  const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  return !lastSegment.includes(".");
}

/** Pages that only make sense signed in (the pages check access themselves; this only saves a round trip). */
const SIGNED_IN_PREFIXES = ["/today", "/welcome", "/research", "/saved", "/watchlists", "/settings", "/referrals"] as const;

/**
 * Whether a visitor with no session cookie at all can be sent straight to the sign-in page.
 * `/creators` itself is the signed-in creator tool; `/creators/<handle>` is a public page.
 */
export function signInFirst(pathname: string): boolean {
  if (pathname === "/creators") return true;
  return SIGNED_IN_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/** Cookie that carries the referral code from the first visit to the sign-up form. */
export const REFERRAL_COOKIE = "li_ref";
export const REFERRAL_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

/** Same alphabet as intel.new_referral_code(): 8 characters, no look-alikes. */
const REFERRAL_CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

/** A well-formed referral code in its stored spelling, or null. Does not check that it exists. */
export function normalizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return REFERRAL_CODE.test(code) ? code : null;
}

/** At most this many visits per visitor address and hour are counted. */
export const REFERRAL_VISITS_PER_IP = { limit: 20, windowSeconds: 3600 } as const;

/**
 * Count one visit to a referral link (intel.referral_visits, one row per code and UTC day) through
 * `intel.record_referral_visit`, which limits per visitor address and ignores unknown codes.
 * Best effort: never throws. Returns whether the visit was counted.
 */
export async function recordReferralVisit(code: string, ip: string): Promise<boolean> {
  try {
    const normalized = normalizeReferralCode(code);
    if (!normalized) return false;
    const bucket = `refvisit:ip:${ipBucketKey(env.appSecret(), ip)}`;
    const key = env.supabaseServiceKey();
    const response = await fetch(`${env.supabaseUrl()}/rest/v1/rpc/record_referral_visit`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "Content-Profile": "intel",
        Accept: "application/json",
      },
      body: JSON.stringify({
        p_code: normalized,
        p_bucket: bucket,
        p_limit: REFERRAL_VISITS_PER_IP.limit,
        p_window_seconds: REFERRAL_VISITS_PER_IP.windowSeconds,
      }),
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    return (await response.json()) === true;
  } catch {
    return false;
  }
}
