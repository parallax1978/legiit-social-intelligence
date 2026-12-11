// @ts-check
/**
 * Settings rules: the site address, the extension key and the app pages results open in.
 *
 * Pure: no browser APIs, no network. chrome.storage access lives in storage.js.
 */

/** The production site. Its address is the only host permission the extension holds by default. */
export const DEFAULT_BASE_URL = "https://legiit-intelligence.vercel.app";

/** Hosts that may be reached over plain http (a copy of the app running on this computer). */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** Key format, as issued by the app: li_<8 public characters>_<32 secret characters>. */
const KEY_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
const KEY_RE = new RegExp(`^li_[${KEY_ALPHABET}]{8}_[${KEY_ALPHABET}]{32}$`);

/** An id the server returned, safe to put in a page address. */
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * @typedef {{ ok: true; baseUrl: string } | { ok: false; message: string }} BaseUrlResult
 */

/**
 * Check and normalise the site address typed in the options page.
 *
 * Accepted: any https address, or http on this computer (localhost, 127.0.0.1) for a local copy of
 * the app. Only the origin is kept ("https://example.com/settings" → "https://example.com").
 * A scheme may be left out: https is assumed, http for localhost.
 *
 * @param {unknown} input
 * @returns {BaseUrlResult}
 */
export function normalizeBaseUrl(input) {
  if (typeof input !== "string" || input.trim() === "") {
    return { ok: false, message: "Enter the address of Legiit Intelligence, for example https://legiit-intelligence.vercel.app." };
  }
  let text = input.trim();
  if (text.length > 300) return { ok: false, message: "That address is too long. Check it and try again." };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const local = /^(?:localhost|127\.0\.0\.1)(?:[:/?#]|$)/i.test(text);
    text = `${local ? "http" : "https"}://${text}`;
  }
  /** @type {URL} */
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, message: "That doesn't look like a web address. Check it and try again." };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, message: "Enter the address without a user name or password." };
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol === "http:") {
    if (!LOCAL_HOSTS.has(host)) {
      return { ok: false, message: "Use a secure address that starts with https:// (plain http only works for localhost)." };
    }
  } else if (url.protocol !== "https:") {
    return { ok: false, message: "Use an address that starts with https://." };
  }
  if (url.protocol === "https:" && !LOCAL_HOSTS.has(host) && !isPublicHostname(host)) {
    return { ok: false, message: "That doesn't look like a web address. Check it and try again." };
  }
  return { ok: true, baseUrl: url.origin };
}

/**
 * A host name with at least two labels, made of letters, digits and hyphens (no bare IP addresses,
 * no single-word intranet names).
 * @param {string} host
 */
function isPublicHostname(host) {
  if (host.length > 253 || /^[0-9.]+$/.test(host) || host.startsWith("[")) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/**
 * The match pattern that grants the extension access to a site address ("https://host/*",
 * "http://localhost:3000/*"). Used with chrome.permissions for addresses other than the default.
 * @param {string} baseUrl a value returned by normalizeBaseUrl
 */
export function originPattern(baseUrl) {
  return `${new URL(baseUrl).origin}/*`;
}

/**
 * True when the address is not the production site, so access to it must be granted separately.
 * @param {string} baseUrl
 */
export function needsExtraPermission(baseUrl) {
  return baseUrl !== DEFAULT_BASE_URL;
}

/**
 * True for text with the shape of a Legiit Intelligence key. Says nothing about whether it works.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isKeyFormat(value) {
  return typeof value === "string" && KEY_RE.test(value);
}

/**
 * A pasted key, tidied: surrounding spaces, quotes and a "Bearer " prefix removed.
 * @param {unknown} value
 */
export function cleanPastedKey(value) {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .replace(/^bearer\s+/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
}

/**
 * The visible start of a key ("li_AB12cd34"), to recognise it. Never the secret part.
 * @param {string} key
 */
export function keyLabel(key) {
  return isKeyFormat(key) ? key.slice(0, 11) : "";
}

/**
 * @typedef {{
 *   baseUrl: string;
 *   apiKey: string | null;
 *   keyBaseUrl: string | null;
 *   openResults: boolean;
 *   account: { email: string | null; name: string | null } | null;
 * }} Settings
 */

/**
 * Settings as stored, checked: a stored value that is missing or malformed falls back to the default.
 * @param {Record<string, unknown>} stored
 * @returns {Settings}
 */
export function readSettings(stored) {
  const base = normalizeBaseUrl(typeof stored.baseUrl === "string" ? stored.baseUrl : DEFAULT_BASE_URL);
  const baseUrl = base.ok ? base.baseUrl : DEFAULT_BASE_URL;
  const apiKey = isKeyFormat(stored.apiKey) ? stored.apiKey : null;
  const keyBaseUrl = typeof stored.keyBaseUrl === "string" ? stored.keyBaseUrl : null;
  const openResults = typeof stored.openResults === "boolean" ? stored.openResults : true;
  /** @type {Settings["account"]} */
  let account = null;
  const raw = stored.account;
  if (raw && typeof raw === "object") {
    const record = /** @type {Record<string, unknown>} */ (raw);
    account = {
      email: typeof record.email === "string" ? record.email : null,
      name: typeof record.name === "string" ? record.name : null,
    };
  }
  return { baseUrl, apiKey, keyBaseUrl, openResults, account };
}

/**
 * The key to send, or null. A key is only ever sent to the site address it was saved for: after the
 * address changes, the customer pastes a key again, so a key can never travel to a different site.
 * @param {Settings} settings
 */
export function activeKey(settings) {
  return settings.apiKey !== null && settings.keyBaseUrl === settings.baseUrl ? settings.apiKey : null;
}

/**
 * Pages of the app that results open in. Ids from the server are checked before they become part
 * of an address; anything unexpected falls back to the list page.
 */
export const appPages = Object.freeze({
  /** @param {string} baseUrl */
  home: (baseUrl) => `${baseUrl}/today`,
  /** @param {string} baseUrl */
  saved: (baseUrl) => `${baseUrl}/saved`,
  /** @param {string} baseUrl @param {unknown} sessionId */
  research: (baseUrl, sessionId) => (typeof sessionId === "string" && SAFE_ID_RE.test(sessionId) ? `${baseUrl}/research/${sessionId}` : `${baseUrl}/research`),
  /** @param {string} baseUrl @param {unknown} handle */
  creator: (baseUrl, handle) =>
    typeof handle === "string" && /^[A-Za-z0-9_]{1,15}$/.test(handle) ? `${baseUrl}/creators/${handle.toLowerCase()}` : `${baseUrl}/creators`,
  /** Where keys are created (Settings → Developer keys). @param {string} baseUrl */
  keys: (baseUrl) => `${baseUrl}/settings/developer-keys`,
  /** Public instructions for the extension. @param {string} baseUrl */
  developers: (baseUrl) => `${baseUrl}/developers`,
});
