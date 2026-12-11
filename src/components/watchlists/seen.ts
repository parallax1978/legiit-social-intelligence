/**
 * "Since your last visit" for watchlists, remembered per browser.
 *
 * There is no stored "last visit" per customer, so each browser keeps, in one small cookie, when it
 * looked at each of the customer's watchlists. Per list it keeps two times: the start of the
 * current visit and the visit before it. Looking again within half an hour continues the same
 * visit, so whatever was marked "New" stays marked while the customer works on the list (adding or
 * removing items reloads the page).
 *
 * Format: `<list id>:<previous visit or 0>:<current visit>` entries (unix seconds) joined by ".".
 * The cookie holds only list ids and times — never names or anything the customer typed — and the
 * server treats it as untrusted input: anything malformed is ignored.
 *
 * Pure: shared by the page (reading) and the client component that writes it.
 */

export const SEEN_COOKIE = "li_wl_seen";
/** The cookie is only sent to the watchlist pages. */
export const SEEN_COOKIE_PATH = "/watchlists";
/** About six months. */
export const SEEN_COOKIE_MAX_AGE = 180 * 24 * 60 * 60;
/** Looking again within this long is the same visit. */
export const VISIT_GAP_SECONDS = 30 * 60;
/** One entry per list; customers have at most 10 lists, plus a few for deleted ones. */
const MAX_ENTRIES = 12;
const MAX_LENGTH = 1500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Earliest time accepted (2024-01-01), so a mangled value cannot make everything look new. */
const EARLIEST = 1_704_067_200;

type Visits = { previous: number | null; current: number };

function seconds(value: string | undefined): number | null {
  if (!value || !/^\d{10}$/.test(value)) return null;
  const n = Number(value);
  return n >= EARLIEST ? n : null;
}

/** List id → its visits, from the cookie's value. Malformed entries are skipped. */
export function parseSeen(value: string | null | undefined): Map<string, Visits> {
  const seen = new Map<string, Visits>();
  if (typeof value !== "string" || value === "" || value.length > MAX_LENGTH) return seen;
  for (const entry of value.split(".")) {
    const [id, prev, cur] = entry.split(":");
    if (!id || !UUID.test(id)) continue;
    const current = seconds(cur);
    if (current === null) continue;
    const previous = prev === "0" ? null : seconds(prev);
    seen.set(id, { previous: previous !== null && previous <= current ? previous : null, current });
    if (seen.size >= MAX_ENTRIES) break;
  }
  return seen;
}

/**
 * The visit "new" is measured from: the previous visit while the current one is still going on,
 * otherwise the last one. Null on a first visit, or when the times make no sense (a wrong clock).
 */
export function lastVisit(value: string | null | undefined, listId: string, now: Date): Date | null {
  const visits = parseSeen(value).get(listId.toLowerCase());
  if (!visits) return null;
  const nowSecs = Math.floor(now.getTime() / 1000);
  if (visits.current > nowSecs + 60) return null;
  const since = nowSecs - visits.current < VISIT_GAP_SECONDS ? visits.previous : visits.current;
  return since === null ? null : new Date(since * 1000);
}

/** The cookie's new value after looking at `listId` at `at`. Newest lists kept, oldest dropped. */
export function recordVisit(value: string | null | undefined, listId: string, at: Date): string {
  const id = listId.toLowerCase();
  const seen = parseSeen(value);
  const before = seen.get(id);
  const atSecs = Math.floor(at.getTime() / 1000);
  const sameVisit = before !== undefined && atSecs - before.current < VISIT_GAP_SECONDS && atSecs >= before.current - 60;
  const visits: Visits = sameVisit ? { previous: before.previous, current: Math.max(atSecs, before.current) } : { previous: before?.current ?? null, current: atSecs };
  seen.delete(id);
  const entries: [string, Visits][] = [[id, visits], ...seen.entries()];
  entries.sort((a, b) => b[1].current - a[1].current);
  return entries
    .slice(0, MAX_ENTRIES)
    .map(([key, v]) => `${key}:${v.previous ?? 0}:${v.current}`)
    .join(".");
}
