/* global chrome */
/**
 * The extension's service worker: right-click menu items on links to X posts and profiles, and the
 * actions the popup asks for. Every request to Legiit Intelligence is made here, so it completes
 * even when the popup closes.
 *
 * It sends only a post's address or a handle, read from the link or tab address the customer chose.
 * It never reads pages.
 */

import { MESSAGES, actionForAddress, callApi } from "./lib/api.js";
import { activeKey } from "./lib/config.js";
import { loadSettings, saveAccount, setLastResult } from "./lib/storage.js";
import { POST_LINK_PATTERNS, X_LINK_PATTERNS } from "./lib/x-urls.js";

const VERSION = chrome.runtime.getManifest().version;

const MENU = Object.freeze({
  parent: "legiit-intelligence",
  save: "save-post",
  investigate: "investigate-post",
  report: "report-creator",
});

/** How long the ✓ or ! stays on the toolbar button after a right-click action. */
const BADGE_MS = 6000;

/* ------------------------------------------------------------------------------------------------
 * Menus
 * ---------------------------------------------------------------------------------------------- */

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU.parent, title: "Legiit Intelligence", contexts: ["link"], targetUrlPatterns: [...X_LINK_PATTERNS] });
    chrome.contextMenus.create({
      id: MENU.investigate,
      parentId: MENU.parent,
      title: "Investigate this post",
      contexts: ["link"],
      targetUrlPatterns: [...POST_LINK_PATTERNS],
    });
    chrome.contextMenus.create({ id: MENU.save, parentId: MENU.parent, title: "Save post", contexts: ["link"], targetUrlPatterns: [...POST_LINK_PATTERNS] });
    chrome.contextMenus.create({
      id: MENU.report,
      parentId: MENU.parent,
      title: "Report on the creator",
      contexts: ["link"],
      targetUrlPatterns: [...X_LINK_PATTERNS],
    });
  });
}

chrome.runtime.onInstalled.addListener((details) => {
  createMenus();
  // First install: the settings page explains how to connect.
  if (details.reason === "install") void chrome.runtime.openOptionsPage();
});

/* ------------------------------------------------------------------------------------------------
 * Actions
 * ---------------------------------------------------------------------------------------------- */

/** Actions being sent right now. */
const inFlight = new Set();

/**
 * Perform an action with the saved key, and open the result in the app when the customer wants that.
 * Saves never open a tab by themselves: the popup or the badge confirms them.
 * @param {import("./lib/api.js").Action} action
 * @param {{ openerTabId: number | null }} options
 * @returns {Promise<import("./lib/api.js").Outcome & { opened: boolean }>}
 */
async function perform(action, options) {
  // The same action twice in quick succession (a double click) is sent once.
  const key = JSON.stringify(action);
  if (inFlight.has(key)) {
    return { ok: false, action: action.type, code: "in_progress", message: MESSAGES.inProgress, next: null, retryAfterSeconds: null, opened: false };
  }
  inFlight.add(key);
  try {
    return await performOnce(action, options);
  } finally {
    inFlight.delete(key);
  }
}

/**
 * @param {import("./lib/api.js").Action} action
 * @param {{ openerTabId: number | null }} options
 * @returns {Promise<import("./lib/api.js").Outcome & { opened: boolean }>}
 */
async function performOnce(action, options) {
  const settings = await loadSettings();
  const apiKey = activeKey(settings);
  if (!apiKey) {
    return { ok: false, action: action.type, code: "not_connected", message: MESSAGES.notConnected, next: "settings", retryAfterSeconds: null, opened: false };
  }
  const outcome = await callApi({ baseUrl: settings.baseUrl, apiKey, version: VERSION }, action, { fetch: (url, init) => fetch(url, init) });
  if (outcome.ok && outcome.account) await saveAccount(outcome.account);

  let opened = false;
  if (outcome.ok && outcome.openUrl && settings.openResults && (action.type === "investigate" || action.type === "report")) {
    /** @type {{ url: string; active: boolean; openerTabId?: number }} */
    const tab = { url: outcome.openUrl, active: true };
    if (typeof options.openerTabId === "number") tab.openerTabId = options.openerTabId;
    try {
      await chrome.tabs.create(tab);
      opened = true;
    } catch {
      opened = false;
    }
  }
  return { ...outcome, opened };
}

/* ------------------------------------------------------------------------------------------------
 * Right-click menu
 * ---------------------------------------------------------------------------------------------- */

const FAILURE_PREFIX = {
  save: "The post wasn't saved.",
  investigate: "The investigation didn't start.",
  report: "The creator report didn't start.",
};

/** @param {"working" | "ok" | "failed" | "clear"} state @param {string} [title] */
async function setBadge(state, title) {
  const text = { working: "…", ok: "✓", failed: "!", clear: "" }[state];
  const color = { working: "#667085", ok: "#067647", failed: "#B42318", clear: "#667085" }[state];
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: "#FFFFFF" });
    await chrome.action.setBadgeText({ text });
    await chrome.action.setTitle({ title: title ? `Legiit Intelligence: ${title}` : "Legiit Intelligence" });
  } catch {
    // The badge is a courtesy; the outcome is also kept for the popup.
  }
}

/** Show the popup (it displays the stored outcome); not every browser allows this. */
async function tryOpenPopup() {
  try {
    if (typeof chrome.action.openPopup === "function") {
      await chrome.action.openPopup();
      return true;
    }
  } catch {
    // No focused window, or the browser does not allow it: the badge remains.
  }
  return false;
}

/**
 * @param {chrome.contextMenus.OnClickData} info
 * @param {chrome.tabs.Tab | undefined} tab
 */
async function handleMenuClick(info, tab) {
  const kind = info.menuItemId === MENU.save ? "save" : info.menuItemId === MENU.investigate ? "investigate" : info.menuItemId === MENU.report ? "report" : null;
  if (!kind) return;
  const prefix = FAILURE_PREFIX[kind];
  const now = Date.now();

  const chosen = actionForAddress(kind, info.linkUrl);
  if ("error" in chosen) {
    await setLastResult({ ok: false, action: kind, message: `${prefix} ${chosen.error}`, openUrl: null, next: null }, now);
    await setBadge("failed", prefix);
    await tryOpenPopup();
    return;
  }

  await setBadge("working");
  const outcome = await perform(chosen.action, { openerTabId: typeof tab?.id === "number" ? tab.id : null });
  // A second click while the first is still on its way: the first one reports.
  if (!outcome.ok && outcome.code === "in_progress") return;
  // After a time-out the outcome is unknown, so it is not called a failure.
  const failure = !outcome.ok && outcome.code !== "timeout" ? `${prefix} ${outcome.message}` : outcome.message;
  await setLastResult(
    outcome.ok
      ? { ok: true, action: kind, message: outcome.message, openUrl: outcome.openUrl, next: null }
      : { ok: false, action: kind, message: failure, openUrl: null, next: outcome.next },
    Date.now(),
  );

  if (outcome.ok) {
    await setBadge("ok", outcome.message);
    if (!outcome.opened) await tryOpenPopup();
  } else {
    await setBadge("failed", prefix);
    if (outcome.code === "not_connected" || outcome.code === "unauthorized") {
      await chrome.runtime.openOptionsPage();
    } else {
      await tryOpenPopup();
    }
  }
  setTimeout(() => void setBadge("clear"), BADGE_MS);
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void handleMenuClick(info, tab);
});

/* ------------------------------------------------------------------------------------------------
 * Requests from the popup
 * ---------------------------------------------------------------------------------------------- */

/**
 * @param {unknown} message
 * @returns {Promise<Record<string, unknown>>}
 */
async function handlePopupMessage(message) {
  const record = /** @type {Record<string, unknown>} */ (message);
  const kind = typeof record.action === "string" ? record.action : "";
  const chosen = actionForAddress(kind, record.pageUrl, record.question);
  if ("error" in chosen) return { ok: false, code: "invalid_request", message: chosen.error, next: null, opened: false };
  const openerTabId = typeof record.tabId === "number" ? record.tabId : null;
  return perform(chosen.action, { openerTabId });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only this extension's own pages may ask for anything.
  if (sender.id !== chrome.runtime.id || typeof sender.url !== "string" || !sender.url.startsWith(chrome.runtime.getURL(""))) return false;
  if (!message || typeof message !== "object" || /** @type {Record<string, unknown>} */ (message).type !== "run") return false;
  handlePopupMessage(message).then(sendResponse, () =>
    sendResponse({ ok: false, code: "extension_error", message: "Something went wrong in the extension. Please try again.", next: "retry", opened: false }),
  );
  return true;
});
