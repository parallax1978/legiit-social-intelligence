import "server-only";
import { cacheLife, cacheTag } from "next/cache";
import type { Actor } from "@/lib/auth/actor";
import { describeError } from "@/lib/errors";
import { getPublicCreator, listPublicCreators } from "@/lib/creators/public";
import { listRankings } from "@/lib/creators/rankings";
import { listCreatorReports } from "@/lib/creators/report";
import type { CreatorReportSummary, PublicCreatorView, RankingList } from "@/lib/creators/types";
import { CREATOR_PAGES_TAG, RANKINGS_TAG, creatorPageTag } from "./tags";

/**
 * Reads behind the creator pages and the rankings. Public data is cached for a few minutes and
 * tagged, so a finished report or a change in the rankings can expire it; anything private is read
 * per request for the signed-in customer, through the creators data layer.
 */

/** A creator's public page data, or null when the account has no public page. Cached and tagged. */
export async function loadPublicCreator(handle: string): Promise<PublicCreatorView | null> {
  "use cache";
  cacheLife("minutes");
  cacheTag(CREATOR_PAGES_TAG, creatorPageTag(handle));
  return getPublicCreator(handle);
}

/** Most creators the rankings page lists. */
export const RANKINGS_SHOWN = 100;

/**
 * The listed creators, best score first (at most 100), or null when the library cannot be read
 * right now (for example while building without a database). Cached and tagged; a failure is
 * cached for seconds only, so the page recovers on its own.
 */
export async function loadRankings(): Promise<RankingList | null> {
  "use cache";
  cacheTag(RANKINGS_TAG);
  try {
    const list = await listRankings({ limit: RANKINGS_SHOWN });
    cacheLife("minutes");
    return list;
  } catch (err) {
    console.warn("[creators] rankings could not be read", describeError(err));
    cacheLife("seconds");
    return null;
  }
}

/**
 * Handles whose public page is built ahead of time. Never throws: when the library cannot be read
 * (for example while building without a database) there is simply nothing to build ahead.
 */
export async function prebuiltCreatorHandles(limit = 50): Promise<string[]> {
  try {
    const list = await listPublicCreators({ limit });
    return list.items.map((item) => item.handle.toLowerCase());
  } catch {
    return [];
  }
}

/** Pages of the customer's own reports looked through to find the ones on one handle. */
const REPORT_SCAN_PAGES = 5;
const REPORT_PAGE = 100;

/**
 * The customer's own reports on one handle, newest first. Reports are private to the customer who
 * asked for them; the data layer filters by the customer, this only narrows to the handle.
 */
export async function ownReportsFor(actor: Actor, handle: string): Promise<CreatorReportSummary[]> {
  const wanted = handle.toLowerCase();
  const found: CreatorReportSummary[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < REPORT_SCAN_PAGES; page++) {
    const list = await listCreatorReports(actor, { limit: REPORT_PAGE, cursor });
    for (const item of list.items) if (item.handle.toLowerCase() === wanted) found.push(item);
    if (!list.nextCursor) break;
    cursor = list.nextCursor;
  }
  return found;
}
