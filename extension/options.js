/* global chrome */
/**
 * The extension's settings page: connect with an extension key, test the connection, see today's
 * allowances, choose whether results open by themselves, and (rarely) change the site address.
 */

import { callApi, missingScopes } from "./lib/api.js";
import {
  DEFAULT_BASE_URL,
  activeKey,
  appPages,
  cleanPastedKey,
  isKeyFormat,
  keyLabel,
  needsExtraPermission,
  normalizeBaseUrl,
  originPattern,
} from "./lib/config.js";
import { clearKey, loadSettings, saveAccount, saveBaseUrl, saveKey, saveOpenResults } from "./lib/storage.js";

const VERSION = chrome.runtime.getManifest().version;

/** What each permission of a key lets the extension do, in plain words. */
const SCOPE_WORDS = { read: "check your account", research: "start investigations and creator reports", write: "save posts" };

/** @type {import("./lib/config.js").Settings | null} */
let settings = null;

/** @param {string} id */
function el(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing #${id}`);
  return node;
}

/** @param {string} id */
function input(id) {
  return /** @type {HTMLInputElement} */ (el(id));
}

/** @param {string} id */
function button(id) {
  return /** @type {HTMLButtonElement} */ (el(id));
}

/** @type {(url: string, init: RequestInit) => Promise<Response>} */
const fetchFn = (url, init) => fetch(url, init);

/**
 * @param {string} boxId
 * @param {string} textId
 * @param {"positive" | "danger" | "caution" | "working" | "neutral"} tone
 * @param {string} message
 */
function showStatus(boxId, textId, tone, message) {
  const box = el(boxId);
  box.hidden = false;
  box.classList.remove("positive", "danger", "caution", "working");
  if (tone !== "neutral") box.classList.add(tone);
  box.setAttribute("aria-busy", tone === "working" ? "true" : "false");
  const text = el(textId);
  text.textContent = "";
  if (tone === "working") {
    const spinner = document.createElement("span");
    spinner.className = "spinner";
    spinner.setAttribute("aria-hidden", "true");
    text.append(spinner, " ");
  }
  text.append(message);
  el("announce").textContent = message;
}

/** @param {string} tone @param {string} message */
function connectionStatus(tone, message) {
  showStatus("connection-status", "connection-text", /** @type {"positive"} */ (tone), message);
}

/** @param {string} id @param {string | null} message @param {HTMLInputElement} [field] */
function fieldError(id, message, field) {
  const node = el(id);
  node.hidden = message === null;
  node.textContent = message ?? "";
  if (message !== null) el("announce").textContent = message;
  if (field) field.setAttribute("aria-invalid", message === null ? "false" : "true");
}

/** @param {string} baseUrl */
function hostOf(baseUrl) {
  return new URL(baseUrl).host;
}

/**
 * @param {HTMLButtonElement} node
 * @param {boolean} busy
 * @param {string} label
 */
function setBusy(node, busy, label) {
  node.disabled = busy;
  node.setAttribute("aria-busy", busy ? "true" : "false");
  node.textContent = label;
}

function render() {
  if (!settings) return;
  const key = activeKey(settings);
  el("disconnected-view").hidden = key !== null;
  el("connected-view").hidden = key === null;
  /** @type {HTMLAnchorElement} */ (el("keys-link")).href = appPages.keys(settings.baseUrl);
  el("site-name").textContent = hostOf(settings.baseUrl);
  if (key) {
    el("account-name").textContent = settings.account?.email ?? settings.account?.name ?? "your account";
    el("key-label").textContent = `${keyLabel(key)}…`;
  } else {
    el("allowances").hidden = true;
  }
  input("open-results").checked = settings.openResults;
  input("site").value = settings.baseUrl;
  button("site-reset").hidden = settings.baseUrl === DEFAULT_BASE_URL;
}

async function refresh() {
  settings = await loadSettings();
  render();
}

/** @param {import("./lib/api.js").Account} account */
function renderAllowances(account) {
  const list = el("allowance-list");
  list.textContent = "";
  for (const line of account.allowances) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    term.textContent = line.label;
    const value = document.createElement("dd");
    value.textContent = line.text;
    if (line.text === "—") value.title = "Not reported";
    row.append(term, value);
    list.append(row);
  }
  const resets = account.allowances.map((line) => line.resetsAt).filter((value) => value !== null);
  const note = el("allowance-note");
  if (resets.length > 0) {
    const earliest = new Date(Math.min(...resets.map((value) => Date.parse(String(value)))));
    note.textContent = `Allowances start again at ${earliest.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} your time (midnight UTC).`;
  } else {
    note.textContent = "Allowances start again at midnight UTC.";
  }
  el("allowances").hidden = account.allowances.length === 0;
}

/** @param {import("./lib/api.js").Account} account */
function scopeWarning(account) {
  const missing = missingScopes(account);
  if (missing.length === 0) return null;
  const words = missing.map((scope) => SCOPE_WORDS[/** @type {keyof typeof SCOPE_WORDS} */ (scope)] ?? scope);
  return `This key can't ${words.join(" or ")}. Create an extension key in Settings, then disconnect here and paste the new key.`;
}

/**
 * Ask the browser for access to a site address other than the default. Must be called straight from
 * a click (before anything is awaited), or the browser refuses to ask.
 * @param {string} baseUrl
 * @returns {Promise<boolean>}
 */
function requestAccess(baseUrl) {
  if (!needsExtraPermission(baseUrl)) return Promise.resolve(true);
  try {
    return chrome.permissions.request({ origins: [originPattern(baseUrl)] }).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

/** @param {SubmitEvent} event */
async function onConnect(event) {
  event.preventDefault();
  if (!settings) return;
  const field = input("key");
  const key = cleanPastedKey(field.value);
  if (!isKeyFormat(key)) {
    fieldError(
      "key-error",
      key === ""
        ? "Paste your extension key first."
        : "That doesn't look like an extension key. Keys start with li_ and are 44 characters long; copy the whole key and try again.",
      field,
    );
    field.focus();
    return;
  }
  fieldError("key-error", null, field);
  el("connection-status").hidden = true;
  const baseUrl = settings.baseUrl;
  const access = requestAccess(baseUrl);
  const connect = button("connect");
  setBusy(connect, true, "Connecting…");
  try {
    if (!(await access)) {
      fieldError("key-error", `Your browser didn't allow the extension to reach ${hostOf(baseUrl)}. Choose Connect again and allow access.`, field);
      return;
    }
    const outcome = await callApi({ baseUrl, apiKey: key, version: VERSION }, { type: "me" }, { fetch: fetchFn });
    if (!outcome.ok || !outcome.account) {
      fieldError("key-error", outcome.ok ? "Legiit Intelligence didn't confirm the key. Please try again." : outcome.message, field);
      field.focus();
      return;
    }
    await saveKey(key, baseUrl);
    await saveAccount(outcome.account);
    field.value = "";
    field.type = "password";
    button("toggle-key").textContent = "Show";
    button("toggle-key").setAttribute("aria-pressed", "false");
    await refresh();
    renderAllowances(outcome.account);
    const warning = scopeWarning(outcome.account);
    if (warning) connectionStatus("caution", warning);
    else connectionStatus("positive", "Connected. Open a post or a profile on X and choose the Legiit Intelligence button to get started.");
    button("test").focus();
  } finally {
    setBusy(connect, false, "Connect");
  }
}

/** @param {{ fromClick: boolean }} how */
async function onTest(how) {
  if (!settings) return;
  const key = activeKey(settings);
  if (!key) return;
  const test = button("test");
  setBusy(test, true, "Testing…");
  connectionStatus("working", "Checking the connection…");
  try {
    const outcome = await callApi({ baseUrl: settings.baseUrl, apiKey: key, version: VERSION }, { type: "me" }, { fetch: fetchFn });
    if (!outcome.ok || !outcome.account) {
      const advice = !outcome.ok && outcome.code === "unauthorized" ? " Disconnect, then paste a new extension key." : "";
      connectionStatus("danger", `${outcome.ok ? "Legiit Intelligence didn't confirm the key." : outcome.message}${advice}`);
      return;
    }
    await saveAccount(outcome.account);
    await refresh();
    renderAllowances(outcome.account);
    const warning = scopeWarning(outcome.account);
    if (warning) connectionStatus("caution", warning);
    else connectionStatus("positive", "The connection works.");
  } finally {
    setBusy(test, false, "Test connection");
    if (how.fromClick && !el("connected-view").hidden) test.focus();
  }
}

async function onDisconnect() {
  await clearKey();
  await refresh();
  el("allowances").hidden = true;
  connectionStatus(
    "neutral",
    "Disconnected: the key is no longer stored in this browser. To stop the key working everywhere, revoke it in Settings under Developer keys.",
  );
  input("key").focus();
}

/**
 * Change the site address: ask for access first (other addresses than the default), then save. A key
 * saved for the previous address is forgotten, and access to that address is given back.
 * @param {string} target a normalised address
 */
async function changeSite(target) {
  if (!settings) return;
  const access = requestAccess(target);
  if (!(await access)) {
    fieldError("site-error", `Your browser didn't allow access to ${hostOf(target)}, so the address wasn't changed.`, input("site"));
    return;
  }
  const { changed, previous } = await saveBaseUrl(target);
  if (changed && needsExtraPermission(previous) && previous !== target) {
    try {
      await chrome.permissions.remove({ origins: [originPattern(previous)] });
    } catch {
      // Access to the old address stays until the extension is removed; nothing is sent there.
    }
  }
  await refresh();
  el("connection-status").hidden = true;
  showStatus(
    "site-status",
    "site-text",
    changed ? "positive" : "neutral",
    changed ? `Address saved. Now paste an extension key created on ${hostOf(target)}.` : "That's already the address in use.",
  );
}

/** @param {SubmitEvent} event */
function onSiteSubmit(event) {
  event.preventDefault();
  const field = input("site");
  const result = normalizeBaseUrl(field.value);
  if (!result.ok) {
    fieldError("site-error", result.message, field);
    field.focus();
    return;
  }
  fieldError("site-error", null, field);
  void changeSite(result.baseUrl);
}

function onToggleKey() {
  const field = input("key");
  const show = field.type === "password";
  field.type = show ? "text" : "password";
  const toggle = button("toggle-key");
  toggle.textContent = show ? "Hide" : "Show";
  toggle.setAttribute("aria-pressed", show ? "true" : "false");
}

async function main() {
  el("key-form").addEventListener("submit", (event) => void onConnect(/** @type {SubmitEvent} */ (event)));
  button("toggle-key").addEventListener("click", onToggleKey);
  button("test").addEventListener("click", () => void onTest({ fromClick: true }));
  button("disconnect").addEventListener("click", () => void onDisconnect());
  input("open-results").addEventListener("change", () => void saveOpenResults(input("open-results").checked));
  el("site-form").addEventListener("submit", (event) => onSiteSubmit(/** @type {SubmitEvent} */ (event)));
  button("site-reset").addEventListener("click", () => void changeSite(DEFAULT_BASE_URL));

  await refresh();
  if (settings && activeKey(settings)) await onTest({ fromClick: false });
}

void main();
