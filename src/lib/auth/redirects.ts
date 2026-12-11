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
export const RESET_PASSWORD_PATH = "/reset-password";

/**
 * Request header set by `src/proxy.ts` with the path (and query) the visitor asked for, so that
 * `requireActor()` can send them back there after signing in. Only ever used through `safeNextPath`.
 */
export const REQUEST_PATH_HEADER = "x-li-path";

/** `?notice=` values the sign-in page explains to the visitor. */
export type LoginNotice = "link_expired" | "confirm_email" | "signed_out" | "password_updated" | "account_deleted";

const MAX_LENGTH = 2048;
const PROBE_ORIGIN = "https://next.invalid";
/** Never a destination after signing in: auth entry pages (loops) and endpoints that act on a GET. */
const BLOCKED_PREFIXES = ["/login", "/signup", "/forgot-password", "/auth", "/api", "/_next", "/email/unsubscribe"];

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
  const lower = pathname.toLowerCase();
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

  // The same rules must hold after decoding, in case anything downstream decodes before redirecting.
  let current = value;
  for (let round = 0; round < 3; round += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return fallback;
    }
    if (decoded === current) break;
    if (!isSameOriginPath(decoded)) return fallback;
    current = decoded;
  }

  if (isBlocked(url.pathname)) return fallback;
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
