// @ts-check
/**
 * Reading addresses on X (x.com and twitter.com).
 *
 * Pure: no browser APIs, no network, no page content. The extension only ever looks at the address
 * of the tab or link the customer chose, and only ever sends the canonical address of one post or one
 * public handle to Legiit Intelligence.
 *
 * The rules mirror the server's own parsers (src/lib/intel/snowflake.ts parsePostUrl,
 * src/lib/saved/types.ts parseSavedPostUrl, src/lib/creators/handles.ts parseHandle) and are a little
 * stricter, so anything the extension offers to send is something the server accepts.
 */

/** X handles: 1 to 15 letters, digits or underscores. */
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

/** Post ids are "snowflakes": decimal, and ids below this number predate them. */
const POST_ID_RE = /^[0-9]{5,25}$/;
const FIRST_SNOWFLAKE = 29700859247n;

/** Longest address worth reading. */
const MAX_URL_LENGTH = 2048;

/** Hosts that serve X. Sub-domains other than these prefixes are not X pages. */
const X_HOSTS = new Set(["x.com", "twitter.com"]);
const HOST_PREFIX_RE = /^(?:www\.|mobile\.|m\.)/;

/**
 * First path segments on x.com that are pages of the site, not accounts (lower case).
 * A superset of the server's lists, so a handle the extension accepts is never refused for this reason.
 */
export const RESERVED_PATHS = Object.freeze(
  new Set([
    "about",
    "account",
    "bookmarks",
    "communities",
    "compose",
    "connect_people",
    "display",
    "download",
    "explore",
    "follower_requests",
    "grok",
    "hashtag",
    "help",
    "home",
    "i",
    "intent",
    "jobs",
    "keyboard_shortcuts",
    "lists",
    "login",
    "logout",
    "messages",
    "notifications",
    "oauth",
    "premium",
    "premium_sign_up",
    "privacy",
    "rules",
    "search",
    "search-advanced",
    "sessions",
    "settings",
    "share",
    "signin",
    "signup",
    "topics",
    "tos",
    "verified-choose",
    "who_to_follow",
  ]),
);

/** Second path segments that are still the account's own profile (its tabs and lists). */
const PROFILE_TABS = new Set([
  "affiliates",
  "articles",
  "communities",
  "creator-subscriptions",
  "followers",
  "followers_you_follow",
  "following",
  "highlights",
  "likes",
  "lists",
  "media",
  "photo",
  "header_photo",
  "superfollows",
  "verified_followers",
  "with_replies",
]);

/**
 * @typedef {{ kind: "post"; id: string; handle: string | null; url: string }} PostAddress
 *   A post. `handle` is the author as written in the address, or null for "/i/status/<id>" links.
 *   `url` is the canonical address: no query string, no tracking parameters.
 * @typedef {{ kind: "profile"; handle: string; url: string }} ProfileAddress
 *   A public profile (any of its tabs). `url` is the canonical profile address.
 * @typedef {PostAddress | ProfileAddress} XAddress
 */

/**
 * True for a string that has the shape of an X handle (without the leading at sign).
 * @param {unknown} value
 * @returns {value is string}
 */
export function isHandle(value) {
  return typeof value === "string" && HANDLE_RE.test(value) && !RESERVED_PATHS.has(value.toLowerCase());
}

/**
 * True for a string that has the shape of an X post id.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isPostId(value) {
  if (typeof value !== "string" || !POST_ID_RE.test(value)) return false;
  try {
    return BigInt(value) >= FIRST_SNOWFLAKE;
  } catch {
    return false;
  }
}

/**
 * The canonical address of a post.
 * @param {string | null} handle
 * @param {string} id
 */
export function canonicalPostUrl(handle, id) {
  return handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/status/${id}`;
}

/**
 * The canonical address of a profile.
 * @param {string} handle
 */
export function canonicalProfileUrl(handle) {
  return `https://x.com/${handle}`;
}

/**
 * Parse an address into a URL on X, or null. Accepts "x.com/…" without a scheme.
 * Refuses addresses with credentials or a port, and every host other than X's.
 * @param {unknown} input
 * @returns {URL | null}
 */
function readXUrl(input) {
  if (typeof input !== "string") return null;
  let text = input.trim();
  if (text === "" || text.length > MAX_URL_LENGTH) return null;
  if (/^(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com(?:[/?#]|$)/i.test(text)) text = `https://${text}`;
  /** @type {URL} */
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "" || url.port !== "") return null;
  const host = url.hostname.toLowerCase().replace(HOST_PREFIX_RE, "");
  if (!X_HOSTS.has(host)) return null;
  return url;
}

/**
 * Path segments of an address, without empty ones. Percent-encoded segments are not decoded:
 * a handle or an id never contains one, so such a segment simply fails the checks below.
 * @param {URL} url
 */
function segments(url) {
  return url.pathname.split("/").filter((part) => part !== "");
}

/**
 * What an address on X points to: a post, a profile, or null for anything else (the home feed,
 * search, settings, other sites, malformed addresses).
 *
 * Posts: /<handle>/status/<id>[/…], /<handle>/statuses/<id>, /i/status/<id>, /i/web/status/<id>,
 * with or without www., mobile. or m., any query string or fragment (dropped).
 * Profiles: /<handle> and the account's own tabs (/<handle>/media, /<handle>/likes, …).
 *
 * @param {unknown} input
 * @returns {XAddress | null}
 */
export function parseXUrl(input) {
  const url = readXUrl(input);
  if (!url) return null;
  const parts = segments(url);
  const first = parts[0];
  if (first === undefined) return null;

  // /i/status/<id> and /i/web/status/<id>: a post whose author the address does not name.
  if (first.toLowerCase() === "i") {
    const rest = parts.slice(1).map((part) => part.toLowerCase());
    const at = rest[0] === "web" ? 1 : 0;
    if (rest[at] === "status" || rest[at] === "statuses") {
      const id = parts[at + 2];
      if (isPostId(id)) return { kind: "post", id, handle: null, url: canonicalPostUrl(null, id) };
    }
    return null;
  }

  if (!isHandle(first)) return null;
  const second = parts[1]?.toLowerCase();

  if (second === "status" || second === "statuses") {
    const id = parts[2];
    if (!isPostId(id)) return null;
    return { kind: "post", id, handle: first, url: canonicalPostUrl(first, id) };
  }

  if (second === undefined || (parts.length === 2 && PROFILE_TABS.has(second))) {
    return { kind: "profile", handle: first, url: canonicalProfileUrl(first) };
  }
  return null;
}

/**
 * True when the address is a page on X (any page, including ones that are neither posts nor profiles).
 * @param {unknown} input
 */
export function isXPage(input) {
  return readXUrl(input) !== null;
}

/**
 * @typedef {{ kind: "post"; post: PostAddress }
 *   | { kind: "profile"; profile: ProfileAddress }
 *   | { kind: "x-other" }
 *   | { kind: "elsewhere" }
 *   | { kind: "unknown" }} PageKind
 */

/**
 * What the extension can do on the page the customer is looking at, from its address alone.
 * "unknown": the browser did not reveal the address (for example on its own internal pages).
 * @param {unknown} pageUrl
 * @returns {PageKind}
 */
export function describePage(pageUrl) {
  if (typeof pageUrl !== "string" || pageUrl === "") return { kind: "unknown" };
  const address = parseXUrl(pageUrl);
  if (address?.kind === "post") return { kind: "post", post: address };
  if (address?.kind === "profile") return { kind: "profile", profile: address };
  return isXPage(pageUrl) ? { kind: "x-other" } : { kind: "elsewhere" };
}

/**
 * The handle as it is written on X, with the leading at sign, for display.
 * @param {string} handle
 */
export function atHandle(handle) {
  return `@${handle}`;
}

/**
 * Link patterns for the right-click menu (Chrome match patterns). Posts only.
 * Chrome patterns cannot express "/<handle>/status/<id>" exactly; every click is checked again
 * with parseXUrl before anything is sent.
 */
export const POST_LINK_PATTERNS = Object.freeze(
  ["x.com", "twitter.com"].flatMap((host) =>
    ["", "www.", "mobile.", "m."].flatMap((prefix) => [`https://${prefix}${host}/*/status/*`, `https://${prefix}${host}/*/statuses/*`]),
  ),
);

/** Link patterns for "Report on the creator": any link on X (profiles and posts). */
export const X_LINK_PATTERNS = Object.freeze(["x.com", "twitter.com"].flatMap((host) => ["", "www.", "mobile.", "m."].map((prefix) => `https://${prefix}${host}/*`)));
