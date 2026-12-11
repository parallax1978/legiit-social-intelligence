/* global chrome */
/**
 * The toolbar popup. It reads only the address of the active tab (the browser reveals it because the
 * customer clicked the extension), decides what can be done there, and asks the background service
 * worker to do it. It never reads the page itself.
 */

import { cleanQuestion } from "./lib/api.js";
import { activeKey, appPages } from "./lib/config.js";
import { loadSettings, takeLastResult } from "./lib/storage.js";
import { atHandle, describePage } from "./lib/x-urls.js";

/** @param {string} id */
function el(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing #${id}`);
  return node;
}

const VIEWS = ["view-loading", "view-connect", "view-post", "view-profile", "view-elsewhere"];
const ACTION_BUTTONS = ["investigate", "save", "report-from-post", "report-from-profile"];

const WORKING = {
  save: "Saving…",
  investigate: "Starting the investigation…",
  report: "Starting the creator report…",
};

const OPEN_LABEL = {
  save: "Open Saved",
  investigate: "Open the research",
  report: "Open the report",
};

const NEXT_LABEL = {
  settings: "Open settings",
  retry: "Try again",
  app: "Open Legiit Intelligence",
};

const ELSEWHERE_TEXT = {
  "x-other": "Open a single post or a profile to save it, investigate it or get a creator report. You can also right-click any link to a post or a profile.",
  elsewhere: "The extension works on X. Open a post or a profile on x.com, then choose the Legiit Intelligence button again.",
  unknown: "The extension can't see this page's address. Open a post or a profile on x.com, then choose the Legiit Intelligence button again.",
};

const state = {
  /** @type {import("./lib/config.js").Settings | null} */
  settings: null,
  /** @type {string | null} */
  pageUrl: null,
  /** @type {number | null} */
  tabId: null,
  /** @type {string | null} */
  lastAction: null,
  busy: false,
};

/** @param {string} id */
function showView(id) {
  for (const view of VIEWS) el(view).hidden = view !== id;
}

/** Open a page of the app in a new tab, next to the one the customer is on. @param {string} url */
async function openAppPage(url) {
  const settings = state.settings;
  if (!settings || !(url === settings.baseUrl || url.startsWith(`${settings.baseUrl}/`))) return;
  /** @type {{ url: string; active: boolean; openerTabId?: number }} */
  const options = { url, active: true };
  if (typeof state.tabId === "number") options.openerTabId = state.tabId;
  await chrome.tabs.create(options);
  window.close();
}

function openSettings() {
  void chrome.runtime.openOptionsPage();
  window.close();
}

/** @returns {Promise<{ url: string | null; id: number | null }>} */
async function currentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return { url: typeof tab?.url === "string" ? tab.url : null, id: typeof tab?.id === "number" ? tab.id : null };
  } catch {
    return { url: null, id: null };
  }
}

/**
 * Fill a message box: tone, text, an optional "open" button and an optional next step.
 * @param {{ box: HTMLElement; text: HTMLElement; open: HTMLButtonElement; next: HTMLButtonElement; actions?: HTMLElement }} parts
 * @param {{ tone: "positive" | "danger" | "working" | "neutral"; message: string; openUrl?: string | null; action?: string | null; next?: string | null }} content
 */
function fillMessage(parts, content) {
  const { box, text, open, next, actions } = parts;
  box.hidden = false;
  box.classList.remove("positive", "danger", "working");
  if (content.tone !== "neutral") box.classList.add(content.tone);
  box.setAttribute("aria-busy", content.tone === "working" ? "true" : "false");

  text.textContent = "";
  if (content.tone === "working") {
    const spinner = document.createElement("span");
    spinner.className = "spinner";
    spinner.setAttribute("aria-hidden", "true");
    text.append(spinner, " ");
  }
  text.append(content.message);
  el("announce").textContent = content.message;

  const action = content.action ?? null;
  const openUrl = content.openUrl ?? null;
  open.hidden = !(openUrl && action && action in OPEN_LABEL);
  if (!open.hidden && openUrl && action) {
    open.textContent = OPEN_LABEL[/** @type {keyof typeof OPEN_LABEL} */ (action)];
    open.onclick = () => void openAppPage(openUrl);
  }

  const step = content.next ?? null;
  next.hidden = !(step && step in NEXT_LABEL);
  if (!next.hidden && step) {
    next.textContent = NEXT_LABEL[/** @type {keyof typeof NEXT_LABEL} */ (step)];
    next.onclick = () => {
      if (step === "settings") openSettings();
      else if (step === "app" && state.settings) void openAppPage(appPages.home(state.settings.baseUrl));
      else if (step === "retry" && state.lastAction) void run(state.lastAction);
    };
  }
  if (actions) actions.hidden = open.hidden && next.hidden;
}

/** @param {Parameters<typeof fillMessage>[1]} content */
function showResult(content) {
  fillMessage(
    {
      box: el("result"),
      text: el("result-text"),
      open: /** @type {HTMLButtonElement} */ (el("result-open")),
      next: /** @type {HTMLButtonElement} */ (el("result-next")),
      actions: el("result-actions"),
    },
    content,
  );
}

/**
 * The outcome of the last right-click action, shown once at the top.
 * @param {import("./lib/storage.js").LastResult} last
 */
function showNotice(last) {
  const box = el("notice");
  box.hidden = false;
  box.classList.remove("positive", "danger");
  box.classList.add(last.ok ? "positive" : "danger");
  el("notice-text").textContent = last.message;
  el("announce").textContent = last.message;

  const button = /** @type {HTMLButtonElement} */ (el("notice-action"));
  button.hidden = true;
  const openUrl = last.openUrl;
  if (last.ok && openUrl && last.action in OPEN_LABEL) {
    button.hidden = false;
    button.textContent = OPEN_LABEL[/** @type {keyof typeof OPEN_LABEL} */ (last.action)];
    button.onclick = () => void openAppPage(openUrl);
  } else if (!last.ok && (last.next === "settings" || last.next === "app")) {
    button.hidden = false;
    button.textContent = NEXT_LABEL[last.next];
    button.onclick = () => {
      if (last.next === "settings") openSettings();
      else if (state.settings) void openAppPage(appPages.home(state.settings.baseUrl));
    };
  }
  el("notice-dismiss").onclick = () => {
    box.hidden = true;
  };
}

/** @param {boolean} busy */
function setBusy(busy) {
  state.busy = busy;
  for (const id of ACTION_BUTTONS) {
    const button = /** @type {HTMLButtonElement} */ (el(id));
    button.disabled = busy;
  }
  /** @type {HTMLTextAreaElement} */ (el("question")).disabled = busy;
}

/**
 * Ask the background service worker to perform an action on the current page. It runs there so it
 * finishes even if this popup closes.
 * @param {string} action "save" | "investigate" | "report"
 */
async function run(action) {
  if (state.busy || !(action in WORKING)) return;
  state.lastAction = action;
  // Disabling the button that was clicked would lose the keyboard focus; it is given back afterwards.
  const trigger = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
  setBusy(true);
  showResult({ tone: "working", message: WORKING[/** @type {keyof typeof WORKING} */ (action)] });
  /** @type {unknown} */
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      type: "run",
      action,
      pageUrl: state.pageUrl,
      question: action === "investigate" ? (cleanQuestion(/** @type {HTMLTextAreaElement} */ (el("question")).value) ?? null) : null,
      tabId: state.tabId,
    });
  } catch {
    response = null;
  }
  setBusy(false);
  trigger?.focus();
  if (!response || typeof response !== "object") {
    showResult({ tone: "danger", message: "Something went wrong in the extension. Please try again.", next: "retry" });
    return;
  }
  const outcome = /** @type {{ ok: boolean; message?: unknown; openUrl?: unknown; next?: unknown; opened?: unknown }} */ (response);
  const message = typeof outcome.message === "string" ? outcome.message : "";
  if (outcome.ok) {
    if (outcome.opened === true) {
      window.close();
      return;
    }
    showResult({ tone: "positive", message, openUrl: typeof outcome.openUrl === "string" ? outcome.openUrl : null, action });
  } else {
    showResult({ tone: "danger", message, next: typeof outcome.next === "string" ? outcome.next : null });
  }
}

/** @param {import("./lib/config.js").Settings} settings */
function renderFooter(settings) {
  const connected = activeKey(settings) !== null;
  const who = settings.account?.email ?? settings.account?.name ?? null;
  el("account").textContent = connected ? (who ? `Connected as ${who}` : "Connected") : "Not connected";
  const home = el("open-home");
  home.hidden = !connected;
  home.onclick = (event) => {
    event.preventDefault();
    void openAppPage(appPages.home(settings.baseUrl));
  };
}

/** @param {import("./lib/config.js").Settings} settings @param {string | null} pageUrl */
function renderPage(settings, pageUrl) {
  if (activeKey(settings) === null) {
    showView("view-connect");
    return;
  }
  const page = describePage(pageUrl);
  if (page.kind === "post") {
    const handle = page.post.handle;
    el("post-title").textContent = handle ? `Post by ${atHandle(handle)}` : "This post";
    el("post-report-choice").hidden = handle === null;
    if (handle) el("report-from-post").textContent = `Report on ${atHandle(handle)}`;
    showView("view-post");
    return;
  }
  if (page.kind === "profile") {
    el("profile-title").textContent = atHandle(page.profile.handle);
    el("report-from-profile").textContent = `Report on ${atHandle(page.profile.handle)}`;
    showView("view-profile");
    return;
  }
  el("elsewhere-text").textContent = ELSEWHERE_TEXT[page.kind];
  el("elsewhere-title").textContent = page.kind === "x-other" ? "Open a post or a profile" : "Open a post or a profile on X";
  showView("view-elsewhere");
}

async function main() {
  el("open-settings").addEventListener("click", openSettings);
  el("connect").addEventListener("click", openSettings);
  el("open-app").addEventListener("click", () => {
    if (state.settings) void openAppPage(appPages.home(state.settings.baseUrl));
  });
  for (const id of ACTION_BUTTONS) {
    const button = el(id);
    button.addEventListener("click", () => {
      const action = button.dataset.action;
      if (action) void run(action);
    });
  }
  // The badge only signals the outcome of a right-click action; opening the popup acknowledges it.
  void chrome.action.setBadgeText({ text: "" });

  const [settings, tab, last] = await Promise.all([loadSettings(), currentTab(), takeLastResult(Date.now())]);
  state.settings = settings;
  state.pageUrl = tab.url;
  state.tabId = tab.id;
  renderFooter(settings);
  if (last) showNotice(last);
  renderPage(settings, tab.url);
}

void main();
