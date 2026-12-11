// @ts-check
/* global chrome */
/**
 * Where the extension keeps its settings.
 *
 * chrome.storage.local (this browser only, never synced): the site address, the extension key and
 * the site address the key belongs to, the "open results" preference and the account name shown in
 * the popup. chrome.storage.session (memory, cleared when the browser closes): the outcome of the
 * last right-click action, so the popup can show it once.
 */

import { DEFAULT_BASE_URL, activeKey, readSettings } from "./config.js";

const SETTING_KEYS = ["baseUrl", "apiKey", "keyBaseUrl", "openResults", "account"];
const LAST_RESULT_KEY = "lastResult";
/** A right-click outcome older than this is not shown any more. */
const LAST_RESULT_MAX_AGE_MS = 10 * 60_000;

/** @typedef {import("./config.js").Settings} Settings */

/** @returns {Promise<Settings>} */
export async function loadSettings() {
  const stored = await chrome.storage.local.get(SETTING_KEYS);
  return readSettings(stored);
}

/**
 * The key to send and the address to send it to, or null when the extension is not connected.
 * @returns {Promise<{ baseUrl: string; apiKey: string } | null>}
 */
export async function loadConnection() {
  const settings = await loadSettings();
  const apiKey = activeKey(settings);
  return apiKey ? { baseUrl: settings.baseUrl, apiKey } : null;
}

/**
 * Store a key for the current site address.
 * @param {string} apiKey a key that passed isKeyFormat
 * @param {string} baseUrl
 */
export async function saveKey(apiKey, baseUrl) {
  await chrome.storage.local.set({ apiKey, keyBaseUrl: baseUrl });
}

/** Forget the key and the account shown with it. */
export async function clearKey() {
  await chrome.storage.local.remove(["apiKey", "keyBaseUrl", "account"]);
}

/**
 * Change the site address. A key saved for another address is forgotten: keys never travel to a
 * different site.
 * @param {string} baseUrl a value returned by normalizeBaseUrl
 * @returns {Promise<{ changed: boolean; previous: string }>}
 */
export async function saveBaseUrl(baseUrl) {
  const settings = await loadSettings();
  if (settings.baseUrl === baseUrl) return { changed: false, previous: settings.baseUrl };
  await chrome.storage.local.set({ baseUrl });
  await clearKey();
  return { changed: true, previous: settings.baseUrl };
}

/** Back to the production site (also forgets the key). */
export async function resetBaseUrl() {
  return saveBaseUrl(DEFAULT_BASE_URL);
}

/** @param {boolean} openResults */
export async function saveOpenResults(openResults) {
  await chrome.storage.local.set({ openResults });
}

/**
 * Remember the account a working key belongs to, for the popup's footer.
 * @param {{ email: string | null; name: string | null }} account
 */
export async function saveAccount(account) {
  await chrome.storage.local.set({ account: { email: account.email, name: account.name } });
}

/**
 * @typedef {{ at: number; ok: boolean; action: string; message: string; openUrl: string | null; next: string | null }} LastResult
 */

/** @param {Omit<LastResult, "at">} result @param {number} at */
export async function setLastResult(result, at) {
  await chrome.storage.session.set({ [LAST_RESULT_KEY]: { ...result, at } });
}

/**
 * The last right-click outcome, once: it is removed as it is read.
 * @param {number} now
 * @returns {Promise<LastResult | null>}
 */
export async function takeLastResult(now) {
  const stored = await chrome.storage.session.get(LAST_RESULT_KEY);
  const value = stored[LAST_RESULT_KEY];
  await chrome.storage.session.remove(LAST_RESULT_KEY);
  if (!value || typeof value !== "object") return null;
  const record = /** @type {Record<string, unknown>} */ (value);
  if (typeof record.at !== "number" || now - record.at > LAST_RESULT_MAX_AGE_MS) return null;
  if (typeof record.message !== "string" || typeof record.action !== "string") return null;
  return {
    at: record.at,
    ok: record.ok === true,
    action: record.action,
    message: record.message,
    openUrl: typeof record.openUrl === "string" ? record.openUrl : null,
    next: typeof record.next === "string" ? record.next : null,
  };
}
