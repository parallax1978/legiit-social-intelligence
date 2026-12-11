/**
 * Cache tags of the public creator pages and the rankings, shared by the cached readers, the
 * server actions (`updateTag`) and the report polling endpoint (`revalidateTag`).
 *
 * Pure.
 */

/** Every public creator page. */
export const CREATOR_PAGES_TAG = "creator-pages";
/** The public rankings list. */
export const RANKINGS_TAG = "rankings";

/** One creator's public page (handle in lower case, as `parseHandle` returns it). */
export function creatorPageTag(handle: string): string {
  return `creator-page:${handle.toLowerCase()}`;
}
