/**
 * When a public page has enough behind it to exist. No thin pages: a topic or creator page is
 * shown publicly only when these rules say there is real substance.
 *
 * Pure: safe to import anywhere.
 */

export const PUBLIC_TOPIC_MIN_QUALIFIED_POSTS = 20;
export const PUBLIC_TOPIC_MIN_FINDINGS = 4;
export const PUBLIC_CREATOR_MIN_MEASURED_POSTS = 8;

export function topicIsSubstantial(input: { status: string; qualifiedPosts: number; activeFindings: number }): boolean {
  return input.status === "active" && input.qualifiedPosts >= PUBLIC_TOPIC_MIN_QUALIFIED_POSTS && input.activeFindings >= PUBLIC_TOPIC_MIN_FINDINGS;
}

/**
 * A creator page needs a completed report, a usable account baseline and enough measured posts.
 * A creator who asked to be removed is never public, whatever else is true.
 */
export function creatorIsSubstantial(input: { status: string; hasCompletedReport: boolean; baselineReliability: "reliable" | "limited" | "insufficient" | null; measuredPosts: number }): boolean {
  return (
    input.status === "active" &&
    input.hasCompletedReport &&
    input.baselineReliability !== null &&
    input.baselineReliability !== "insufficient" &&
    input.measuredPosts >= PUBLIC_CREATOR_MIN_MEASURED_POSTS
  );
}

/** A standout is good enough for the public homepage only when it is a proven example from a public-safe post. */
export function standoutIsHomepageWorthy(input: { classification: string; views: number | null; evidenceLevel: "signal" | "demonstrated"; textLength: number }): boolean {
  if (input.classification !== "verified_outlier" && input.classification !== "high_performer") return false;
  if (input.views === null || input.views < 10_000) return false;
  return input.textLength >= 40;
}
