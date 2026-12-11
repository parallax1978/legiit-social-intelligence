/**
 * The dashboard's first-research progress, as the page and the progress endpoint both describe it.
 * When the endpoint's signature differs from the one the page was rendered with, the page reloads
 * its data. Pure: shared by server and client code.
 */
import type { TopicStatus } from "./wording";

export type TopicProgressView = { id: string; name: string; status: TopicStatus };

export type TodayProgress = {
  topics: TopicProgressView[];
  /** A description the customer gave is still being turned into topics. */
  resolving: boolean;
  signature: string;
};

/** Order-independent fingerprint of what the page shows about progress. */
export function progressSignature(topics: readonly Pick<TopicProgressView, "id" | "status">[], resolving: boolean): string {
  const parts = topics.map((t) => `${t.id}:${t.status}`).sort();
  return `${parts.join(",")}|${resolving ? "resolving" : "settled"}`;
}

/** Whether the page should keep checking: something is still being set up or researched. */
export function needsWatching(topics: readonly Pick<TopicProgressView, "status">[], resolving: boolean): boolean {
  return resolving || topics.some((t) => t.status !== "ready");
}

/** The endpoint that reports progress. */
export const PROGRESS_ENDPOINT = "/api/app/today/progress";
