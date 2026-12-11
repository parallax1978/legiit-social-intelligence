/**
 * Reading an X handle from whatever a customer typed: "name", "@name", "x.com/name",
 * "https://twitter.com/Name/status/123?s=20" … always the lower-case handle, or null.
 *
 * A handle is only ever an identifier for a PUBLIC account. Entering one never means owning it.
 *
 * Pure: no I/O, safe to import anywhere.
 */

/** X handles: 1–15 letters, digits or underscores. Stored and compared in lower case. */
export const HANDLE_PATTERN = /^[a-z0-9_]{1,15}$/;

/** First path segments on x.com / twitter.com that are pages of the site, not accounts. */
export const RESERVED_HANDLES: ReadonlySet<string> = new Set([
  "home",
  "i",
  "explore",
  "search",
  "settings",
  "notifications",
  "messages",
  "intent",
  "share",
  "hashtag",
]);

/** Longest input worth looking at; anything longer is not a handle or a profile link. */
const MAX_INPUT = 300;

/** An address on x.com or twitter.com (any scheme or none, optional www./mobile./m.), capturing the path. */
const PROFILE_LINK = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com(?::\d{1,5})?(?:\/(.*))?$/i;

/**
 * The lower-case handle in `input`, or null when it is not one.
 * Accepts a bare handle, an @handle, or a link to a profile or a post on x.com / twitter.com
 * (any letter case or scheme; trailing paths, query strings and fragments are ignored).
 * Site pages that are not accounts (home, explore, search, …) are rejected.
 */
export function parseHandle(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (text === "" || text.length > MAX_INPUT) return null;

  let candidate: string;
  const link = PROFILE_LINK.exec(text);
  if (link) {
    const path = link[1] ?? "";
    // The first path segment is the account; everything after it (status/…, ?query, #fragment) is ignored.
    candidate = path.split(/[/?#]/, 1)[0] ?? "";
  } else {
    if (/[/\s]/.test(text)) return null;
    candidate = text;
  }

  const handle = candidate.replace(/^@+/, "").toLowerCase();
  if (!HANDLE_PATTERN.test(handle)) return null;
  if (RESERVED_HANDLES.has(handle)) return null;
  return handle;
}

/** The public profile address of a handle. */
export function profileLink(handle: string): string {
  return `https://x.com/${handle}`;
}

/**
 * A handle made safe for a case-insensitive LIKE comparison: the underscore (a LIKE wildcard)
 * is matched literally. Only call it with a handle that passed `parseHandle`.
 */
export function handleLikePattern(handle: string): string {
  return handle.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
