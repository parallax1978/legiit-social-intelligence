// @ts-check
/**
 * Talking to the Legiit Intelligence REST API (docs/INTERFACES.md §2).
 *
 * The extension makes four requests, each with the customer's key as a bearer token:
 *   GET  /api/v1/me                 the account and today's allowances (connection test)
 *   POST /api/v1/saved              { post_url }             save a post
 *   POST /api/v1/investigate        { post_url, question? }  research one post
 *   POST /api/v1/creators/reports   { handle }               creator report on a public handle
 *
 * It sends only a post's address or a handle. It never sends numbers, text or anything else read
 * from a page.
 *
 * Pure except for `callApi`, which takes the fetch function to use (tests pass a fake).
 */

import { appPages } from "./config.js";
import { canonicalPostUrl, isHandle, isPostId, parseXUrl } from "./x-urls.js";

export const API_PREFIX = "/api/v1";
/**
 * How long a request may take. Kept under 30 seconds: the browser stops an extension's service
 * worker that waits longer than that for an answer.
 */
export const REQUEST_TIMEOUT_MS = 25_000;
/** Longest question sent with an investigation. */
export const MAX_QUESTION_LENGTH = 500;

/**
 * @typedef {{ type: "me" }
 *   | { type: "save"; postId: string; handle: string | null }
 *   | { type: "investigate"; postId: string; handle: string | null; question?: string }
 *   | { type: "report"; handle: string }} Action
 *
 * @typedef {{ baseUrl: string; apiKey: string; version: string }} Connection
 *
 * @typedef {{ url: string; init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string;
 *   credentials: "omit"; cache: "no-store"; redirect: "manual"; referrerPolicy: "no-referrer" } }} BuiltRequest
 *
 * @typedef {{ key: string; label: string; limit: number | null; used: number | null; remaining: number | null;
 *   resetsAt: string | null; text: string }} AllowanceLine
 *
 * @typedef {{ email: string | null; name: string | null; scopes: string[] | null; allowances: AllowanceLine[] }} Account
 *
 * @typedef {"settings" | "retry" | "wait" | "app" | null} NextStep
 *   What the customer can do after a failure: open the extension settings, try again now, try again
 *   later, or open the app.
 *
 * @typedef {{ ok: true; action: Action["type"]; message: string; openUrl: string | null; account: Account | null }} Success
 * @typedef {{ ok: false; action: Action["type"]; code: string; message: string; next: NextStep; retryAfterSeconds: number | null }} Failure
 * @typedef {Success | Failure} Outcome
 */

/** Customer-facing wording, in one place. */
export const MESSAGES = Object.freeze({
  saved: "Saved to your library.",
  investigating: "Investigation started. It keeps running if you close this window.",
  reportStarted: (/** @type {string} */ handle) => `Creator report on @${handle} started. It keeps running if you close this window.`,
  connected: "Connected.",
  notConnected: "Connect the extension to your Legiit Intelligence account first.",
  network: "We couldn't reach Legiit Intelligence. Check your internet connection and try again.",
  timeout: "Legiit Intelligence took too long to answer. Please try again.",
  slow: "Legiit Intelligence is taking longer than usual, and your request may still go through. Check in the app in a minute before trying again.",
  inProgress: "That's already on its way. Give it a moment.",
  redirected: "The site address in the extension's settings sends requests somewhere else. Check the address and try again.",
  notTheApp: "The site address in the extension's settings didn't answer like Legiit Intelligence. Check the address and try again.",
  unauthorized: "Your extension key isn't working. Paste a new key in the extension's settings.",
  forbidden: "Your extension key isn't allowed to do that. Create an extension key in Settings and paste it in the extension's settings.",
  rateLimited: "You've made a lot of requests in a short time. Please wait a moment and try again.",
  allowance: "You've reached today's allowance for this. It resets at midnight UTC.",
  busy: "Legiit Intelligence is busy right now. Please try again in a moment.",
  serverError: "Something went wrong on our side. Please try again in a moment.",
  invalid: "Legiit Intelligence couldn't accept that request. Check the post or profile and try again.",
  notFound: "We couldn't find that. Check the post or profile and try again.",
  badPost: "That isn't a link to a post on X.",
  badHandle: "That isn't an X profile.",
  noCreator: "That link doesn't name an account on X. Right-click the creator's name or picture instead.",
  unknownAction: "That action isn't available.",
});

/* ------------------------------------------------------------------------------------------------
 * Requests
 * ---------------------------------------------------------------------------------------------- */

/**
 * A question for an investigation: trimmed, at most MAX_QUESTION_LENGTH characters, or undefined.
 * @param {unknown} value
 */
export function cleanQuestion(value) {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  if (text === "") return undefined;
  return text.slice(0, MAX_QUESTION_LENGTH);
}

/**
 * The action for a popup button or right-click item on a link or tab address, or the reason it does
 * not apply (for example "Report on the creator" on a link to the home feed). The address is always
 * read again here: nothing a page or a message claims about it is trusted.
 * @param {string} kind "save" | "investigate" | "report"
 * @param {unknown} address
 * @param {unknown} [question] for "investigate"
 * @returns {{ action: Action } | { error: string }}
 */
export function actionForAddress(kind, address, question) {
  const parsed = parseXUrl(address);
  if (kind === "save" || kind === "investigate") {
    if (parsed?.kind !== "post") return { error: MESSAGES.badPost };
    if (kind === "save") return { action: { type: "save", postId: parsed.id, handle: parsed.handle } };
    const cleaned = cleanQuestion(question);
    return { action: { type: "investigate", postId: parsed.id, handle: parsed.handle, ...(cleaned ? { question: cleaned } : {}) } };
  }
  if (kind === "report") {
    const handle = parsed?.kind === "profile" || parsed?.kind === "post" ? parsed.handle : null;
    if (!handle) return { error: MESSAGES.noCreator };
    return { action: { type: "report", handle } };
  }
  return { error: MESSAGES.unknownAction };
}

/**
 * The method, path and JSON body of an action. Throws on an action that would send anything other
 * than a valid post address or handle.
 * @param {Action} action
 * @returns {{ method: "GET" | "POST"; path: string; body: Record<string, string> | null }}
 */
export function describeRequest(action) {
  switch (action.type) {
    case "me":
      return { method: "GET", path: "/me", body: null };
    case "save":
    case "investigate": {
      if (!isPostId(action.postId) || (action.handle !== null && !isHandle(action.handle))) throw new Error(MESSAGES.badPost);
      /** @type {Record<string, string>} */
      const body = { post_url: canonicalPostUrl(action.handle, action.postId) };
      if (action.type === "save") return { method: "POST", path: "/saved", body };
      const question = cleanQuestion(action.question);
      if (question) body.question = question;
      return { method: "POST", path: "/investigate", body };
    }
    case "report":
      if (!isHandle(action.handle)) throw new Error(MESSAGES.badHandle);
      return { method: "POST", path: "/creators/reports", body: { handle: action.handle } };
    default:
      throw new Error("Unknown action.");
  }
}

/**
 * The full request for an action: the site address from settings, the key as a bearer token, JSON.
 * Cookies are never sent (the key alone identifies the customer), redirects are not followed (a key
 * must not be carried to another address), and no referrer is sent.
 * @param {Connection} connection
 * @param {Action} action
 * @returns {BuiltRequest}
 */
export function buildRequest(connection, action) {
  const { method, path, body } = describeRequest(action);
  /** @type {Record<string, string>} */
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${connection.apiKey}`,
    "X-Legiit-Client": `extension/${connection.version}`,
  };
  /** @type {BuiltRequest["init"]} */
  const init = { method, headers, credentials: "omit", cache: "no-store", redirect: "manual", referrerPolicy: "no-referrer" };
  if (body) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return { url: `${connection.baseUrl}${API_PREFIX}${path}`, init };
}

/* ------------------------------------------------------------------------------------------------
 * Responses
 * ---------------------------------------------------------------------------------------------- */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The response body as JSON, or undefined when it is not JSON.
 * @param {string} text
 * @returns {unknown}
 */
export function parseJson(text) {
  if (typeof text !== "string" || text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The object that carries the result: the body itself, or its "data" member.
 * @param {unknown} body
 * @returns {Record<string, unknown>}
 */
function payload(body) {
  if (!isRecord(body)) return {};
  return isRecord(body.data) ? body.data : body;
}

/**
 * A message the server wrote for the customer, made safe to show as plain text: control characters
 * removed, at most 400 characters. Null when there is none.
 * @param {unknown} value
 */
export function safeText(value) {
  if (typeof value !== "string") return null;
  const printable = Array.from(value, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : ch;
  }).join("");
  const text = printable.replace(/\s+/g, " ").trim();
  if (text === "") return null;
  return text.length > 400 ? `${text.slice(0, 399)}…` : text;
}

/**
 * The documented error body: { error: { code, message } }.
 * @param {unknown} body
 * @returns {{ code: string | null; message: string | null }}
 */
export function readError(body) {
  if (!isRecord(body) || !isRecord(body.error)) return { code: null, message: null };
  const code = typeof body.error.code === "string" && /^[a-z_]{1,40}$/.test(body.error.code) ? body.error.code : null;
  return { code, message: safeText(body.error.message) };
}

/**
 * Seconds from a Retry-After header (seconds or an HTTP date), or null.
 * @param {string | null} header
 * @param {Date} now
 */
export function retryAfterSeconds(header, now) {
  if (typeof header !== "string" || header.trim() === "") return null;
  const text = header.trim();
  if (/^\d{1,7}$/.test(text)) return Math.max(1, Number(text));
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(1, Math.ceil((at - now.getTime()) / 1000));
}

/**
 * "in 30 seconds", "in 2 minutes", "in about 3 hours".
 * @param {number} seconds
 */
export function waitPhrase(seconds) {
  if (seconds < 60) return `in ${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return `in about ${hours} hour${hours === 1 ? "" : "s"}`;
}

const ALLOWANCE_LABELS = /** @type {Record<string, string>} */ ({
  research: "Research",
  deepresearch: "Deep research",
  followups: "Follow-up questions",
  grades: "Creator reports",
  creatorreports: "Creator reports",
  drafts: "Content drafts",
  apiresearch: "Research from the API and extension",
});
const ALLOWANCE_ORDER = ["research", "deepresearch", "followups", "grades", "creatorreports", "drafts", "apiresearch"];

/**
 * A whole number of at least zero, or null (unknown is never shown as zero).
 * @param {unknown} value
 */
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/**
 * One allowance as the options page shows it.
 * @param {string} key
 * @param {Record<string, unknown>} raw
 * @returns {AllowanceLine | null}
 */
function allowanceLine(key, raw) {
  const id = key.replace(/[^a-z]/gi, "").toLowerCase();
  if (id === "") return null;
  const label = ALLOWANCE_LABELS[id] ?? safeText(raw.label) ?? key.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
  const limit = count(raw.limit);
  const used = count(raw.used);
  let remaining = count(raw.remaining);
  if (remaining === null && limit !== null && used !== null) remaining = Math.max(0, limit - used);
  const resetValue = raw.reset_at ?? raw.resets_at ?? raw.resetAt;
  const resetsAt = typeof resetValue === "string" && !Number.isNaN(Date.parse(resetValue)) ? resetValue : null;
  /** @type {string} */
  let text;
  if (limit === null && remaining === null && raw.limit === null) text = "No daily limit";
  else if (remaining !== null && limit !== null) text = `${remaining} of ${limit} left today`;
  else if (remaining !== null) text = `${remaining} left today`;
  else text = "—";
  return { key: id, label, limit, used, remaining, resetsAt, text };
}

/**
 * The account and allowances from GET /me. Tolerant of the exact layout (a list of allowances or an
 * object keyed by kind, at the top level or under "data"); unknown numbers stay null.
 * @param {unknown} body
 * @returns {Account}
 */
export function readAccount(body) {
  const data = payload(body);
  const nested = isRecord(data.account) ? data.account : isRecord(data.user) ? data.user : {};
  const email = safeText(data.email) ?? safeText(nested.email);
  const name = safeText(data.name) ?? safeText(data.display_name) ?? safeText(nested.name) ?? safeText(nested.display_name);
  const scopesValue = Array.isArray(data.scopes) ? data.scopes : Array.isArray(nested.scopes) ? nested.scopes : null;
  const scopes = scopesValue ? scopesValue.filter((scope) => typeof scope === "string") : null;

  const source = data.allowances ?? data.usage ?? data.limits;
  /** @type {AllowanceLine[]} */
  const allowances = [];
  if (Array.isArray(source)) {
    for (const entry of source) {
      if (!isRecord(entry)) continue;
      const key = typeof entry.kind === "string" ? entry.kind : typeof entry.name === "string" ? entry.name : null;
      const line = key ? allowanceLine(key, entry) : null;
      if (line) allowances.push(line);
    }
  } else if (isRecord(source)) {
    for (const [key, entry] of Object.entries(source)) {
      const line = isRecord(entry) ? allowanceLine(key, entry) : null;
      if (line) allowances.push(line);
    }
  }
  const rank = (/** @type {AllowanceLine} */ line) => {
    const at = ALLOWANCE_ORDER.indexOf(line.key);
    return at === -1 ? ALLOWANCE_ORDER.length : at;
  };
  allowances.sort((a, b) => rank(a) - rank(b));
  return { email, name, scopes, allowances };
}

/**
 * The scopes the extension needs that a key lacks (from GET /me), or [] when the answer did not say.
 * @param {Account} account
 */
export function missingScopes(account) {
  if (!account.scopes) return [];
  return ["read", "research", "write"].filter((scope) => !account.scopes?.includes(scope));
}

/**
 * @typedef {{ status: number; type?: string; contentType: string | null; retryAfter: string | null; text: string }} RawResponse
 */

/**
 * Turn an HTTP answer into what the customer sees and the page a result opens.
 * @param {Action} action
 * @param {RawResponse} response
 * @param {{ baseUrl: string; now: Date }} context
 * @returns {Outcome}
 */
export function interpretResponse(action, response, context) {
  const kind = action.type;
  /** @param {string} code @param {string} message @param {NextStep} next @param {number | null} [retry] @returns {Failure} */
  const fail = (code, message, next, retry = null) => ({ ok: false, action: kind, code, message, next, retryAfterSeconds: retry });

  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    return fail("redirected", MESSAGES.redirected, "settings");
  }
  const body = parseJson(response.text);
  const looksLikeJson = body !== undefined && (response.contentType === null || /json/i.test(response.contentType));

  if (response.status >= 200 && response.status < 300) {
    // Every answer of the API is JSON; a web page here means the address is not the app.
    if (!looksLikeJson && (kind === "me" || response.status !== 204)) return fail("not_the_app", MESSAGES.notTheApp, "settings");
    return succeed(action, body, context.baseUrl);
  }

  const { code, message } = readError(looksLikeJson ? body : undefined);
  const retry = retryAfterSeconds(response.retryAfter, context.now);
  if (!looksLikeJson || code === null) {
    // Not the documented error shape: an HTML error page, a proxy, or no app at this address.
    if (response.status === 404 || response.status === 405) return fail("not_the_app", MESSAGES.notTheApp, "settings");
    if (response.status === 401) return fail("unauthorized", MESSAGES.unauthorized, "settings");
    if (response.status === 429) return fail("rate_limited", rateLimitedMessage(retry), "wait", retry);
    if (response.status === 503 || response.status === 502 || response.status === 504) return fail("unavailable", MESSAGES.busy, "retry", retry);
    if (response.status >= 500) return fail("server_error", MESSAGES.serverError, "retry", retry);
    return fail("invalid_request", MESSAGES.invalid, null);
  }

  switch (response.status) {
    case 401:
      return fail(code, message ?? MESSAGES.unauthorized, "settings");
    case 403:
      return fail(code, message ?? MESSAGES.forbidden, "settings");
    case 404:
      return fail(code, message ?? MESSAGES.notFound, null);
    case 429:
      if (code === "allowance_reached") return fail(code, message ?? MESSAGES.allowance, "app", retry);
      return fail(code, message ?? rateLimitedMessage(retry), "wait", retry);
    case 503:
      return fail(code, message ?? MESSAGES.busy, "retry", retry);
    default:
      if (response.status >= 500) return fail(code, message ?? MESSAGES.serverError, "retry", retry);
      return fail(code, message ?? MESSAGES.invalid, null);
  }
}

/**
 * "Too many requests", with the wait when the server said how long.
 * @param {number | null} retry
 */
function rateLimitedMessage(retry) {
  return retry ? `You've made a lot of requests in a short time. Please try again ${waitPhrase(retry)}.` : MESSAGES.rateLimited;
}

/**
 * A successful answer: the confirmation to show and the app page that holds the result.
 * @param {Action} action
 * @param {unknown} body
 * @param {string} baseUrl
 * @returns {Success}
 */
function succeed(action, body, baseUrl) {
  const data = payload(body);
  switch (action.type) {
    case "me":
      return { ok: true, action: "me", message: MESSAGES.connected, openUrl: null, account: readAccount(body) };
    case "save":
      return { ok: true, action: "save", message: MESSAGES.saved, openUrl: appPages.saved(baseUrl), account: null };
    case "investigate":
      return { ok: true, action: "investigate", message: MESSAGES.investigating, openUrl: appPages.research(baseUrl, data.session_id), account: null };
    case "report":
      return { ok: true, action: "report", message: MESSAGES.reportStarted(action.handle), openUrl: appPages.creator(baseUrl, action.handle), account: null };
    default:
      throw new Error("Unknown action.");
  }
}

/* ------------------------------------------------------------------------------------------------
 * The call
 * ---------------------------------------------------------------------------------------------- */

/**
 * @typedef {(url: string, init: RequestInit) => Promise<Response>} FetchLike
 */

/**
 * Make one request and interpret the answer. Never throws: every failure becomes a Failure with a
 * message for the customer.
 * @param {Connection} connection
 * @param {Action} action
 * @param {{ fetch: FetchLike; timeoutMs?: number; now?: () => Date }} deps
 * @returns {Promise<Outcome>}
 */
export async function callApi(connection, action, deps) {
  /** @type {BuiltRequest} */
  let request;
  try {
    request = buildRequest(connection, action);
  } catch (error) {
    const message = error instanceof Error ? error.message : MESSAGES.invalid;
    return { ok: false, action: action.type, code: "invalid_request", message, next: null, retryAfterSeconds: null };
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deps.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const response = await deps.fetch(request.url, { ...request.init, signal: controller.signal });
    const text = response.type === "opaqueredirect" ? "" : await response.text();
    const now = deps.now ? deps.now() : new Date();
    return interpretResponse(
      action,
      {
        status: response.status,
        type: response.type,
        contentType: response.headers.get("content-type"),
        retryAfter: response.headers.get("retry-after"),
        text,
      },
      { baseUrl: connection.baseUrl, now },
    );
  } catch {
    if (timedOut) {
      // A request that changes something may have reached the server: trying again blindly could
      // start the same research twice, so the customer checks the app first.
      if (action.type === "me") return { ok: false, action: action.type, code: "timeout", message: MESSAGES.timeout, next: "retry", retryAfterSeconds: null };
      return { ok: false, action: action.type, code: "timeout", message: MESSAGES.slow, next: "app", retryAfterSeconds: null };
    }
    return { ok: false, action: action.type, code: "network", message: MESSAGES.network, next: "retry", retryAfterSeconds: null };
  } finally {
    clearTimeout(timer);
  }
}
