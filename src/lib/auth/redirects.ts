/**
 * Where the accounts flows may send a browser.
 *
 * Pure: no I/O, no server-only imports (the proxy and the tests use it as is).
 */

/** Where a signed-in customer lands by default. Never account settings. */
export const DEFAULT_SIGNED_IN_PATH = "/today";
/** First-run onboarding for a brand-new account. */
export const WELCOME_PATH = "/welcome";
export const LOGIN_PATH = "/login";
export const SIGNUP_PATH = "/signup";
export const FORGOT_PASSWORD_PATH = "/forgot-password";
/** After sign-up and resend: what to do next, and "send it again". */
export const CHECK_EMAIL_PATH = "/check-email";
/** Choose a password after following an emailed link (new account, unconfirmed account, recovery). */
export const RESET_PASSWORD_PATH = "/reset-password";
export const EMAIL_PREFERENCES_PATH = "/email/preferences";

/**
 * Request header set by `src/proxy.ts` with the path (and query) the visitor asked for, so that
 * `requireActor()` can send them back there after signing in. Only ever used through `safeNextPath`.
 */
export const REQUEST_PATH_HEADER = "x-li-path";

/** `?notice=` values the sign-in page explains to the visitor. */
export type LoginNotice =
  | "link_expired"
  | "confirm_email"
  | "signed_out"
  | "password_updated"
  | "account_deleted"
  | "account_closed"
  | "choose_password";

export const LOGIN_NOTICES: readonly LoginNotice[] = [
  "link_expired",
  "confirm_email",
  "signed_out",
  "password_updated",
  "account_deleted",
  "account_closed",
  "choose_password",
];

/** A `?notice=` value from the address bar, or null when it is not one the sign-in page knows. */
export function readLoginNotice(value: unknown): LoginNotice | null {
  return typeof value === "string" && (LOGIN_NOTICES as readonly string[]).includes(value) ? (value as LoginNotice) : null;
}

const MAX_LENGTH = 2048;
const MAX_DECODE_ROUNDS = 4;
const PROBE_ORIGIN = "https://next.invalid";
/** Never a destination after signing in: auth entry pages (loops) and endpoints that act on a GET. */
const BLOCKED_PREFIXES = ["/login", "/signup", "/forgot-password", "/check-email", "/reset-password", "/auth", "/api", "/_next", "/email/unsubscribe"];

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** The checks every form of the value (as given, and percent-decoded) must pass. */
function isSameOriginPath(value: string): URL | null {
  if (value.length === 0 || value.length > MAX_LENGTH) return null;
  if (value[0] !== "/") return null;
  // "//host" and "/\host" are read by browsers as another site.
  if (value[1] === "/" || value[1] === "\\") return null;
  if (hasControlCharacter(value)) return null;
  const pathPart = value.split(/[?#]/, 1)[0] ?? "";
  if (pathPart.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(value, PROBE_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PROBE_ORIGIN) return null;
  // Dot segments can collapse into a leading "//" ("/..//host").
  if (!url.pathname.startsWith("/") || url.pathname.startsWith("//")) return null;
  return url;
}

function isBlocked(pathname: string): boolean {
  // Also blocks "/auth;x" style variants and a trailing dot or slash that some routers ignore.
  const lower = pathname.toLowerCase().replace(/[;.]+(?=\/|$)/g, "");
  return BLOCKED_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`));
}

/**
 * Turn an untrusted `next` value into a path on this site, or return `fallback`.
 *
 * Accepts only a relative path that starts with a single "/". Absolute URLs, protocol-relative
 * URLs ("//host"), backslash tricks ("/\host"), other schemes ("javascript:"), control characters
 * and percent-encoded versions of any of these are refused.
 */
export function safeNextPath(value: unknown, fallback: string = DEFAULT_SIGNED_IN_PATH): string {
  if (typeof value !== "string") return fallback;
  if (/\s/.test(value)) return fallback;
  const url = isSameOriginPath(value);
  if (!url) return fallback;

  if (isBlocked(url.pathname)) return fallback;

  // The same rules must hold after decoding, in case anything downstream decodes before routing or
  // redirecting: Next's router also matches the decoded path, so "/%61uth/confirm" is "/auth/confirm".
  // Only the path is decoded: the query and fragment cannot change where the browser goes.
  let current = value.split(/[?#]/, 1)[0] ?? "";
  let settled = false;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return fallback;
    }
    if (decoded === current) {
      settled = true;
      break;
    }
    const decodedUrl = isSameOriginPath(decoded);
    if (!decodedUrl || isBlocked(decodedUrl.pathname)) return fallback;
    current = decoded;
  }
  // Still changing after several rounds of decoding: refuse rather than guess what it becomes.
  if (!settled) return fallback;

  return `${url.pathname}${url.search}${url.hash}`;
}

/** The sign-in page, optionally remembering where to return to and why the visitor is here. */
export function loginPath(opts: { next?: string | null; notice?: LoginNotice } = {}): string {
  const params = new URLSearchParams();
  if (opts.notice) params.set("notice", opts.notice);
  if (opts.next) {
    const next = safeNextPath(opts.next, "");
    if (next && next !== DEFAULT_SIGNED_IN_PATH) params.set("next", next);
  }
  const query = params.toString();
  return query ? `${LOGIN_PATH}?${query}` : LOGIN_PATH;
}
