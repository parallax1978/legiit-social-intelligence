import "server-only";
import { enqueue } from "@/lib/jobs/queue";
import { PRIORITY } from "@/lib/jobs/types";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { normaliseLenses } from "./lens-map";

/**
 * Asking for background research on a topic outside the regular schedule: when a new customer
 * says what they care about, or when the operator asks for it. The regular schedule lives in
 * `sweep.ts` (`planSweeps`); both enqueue the same `sweep.start` job with the same dedupe key, so
 * a topic is never swept twice at once.
 */

export function sweepJobKey(topicId: string): string {
  return `sweep:${topicId}`;
}

/** Lens agents that are switched on (enabled and not paused), in canonical order. */
export async function activeLensKeys(): Promise<string[]> {
  const rows = unwrapRows(await svc().from("agents").select("key").eq("category", "lens").eq("enabled", true).eq("paused", false), "load lens agents");
  return normaliseLenses(rows.map((r) => r.key));
}

export type SweepRequestResult = {
  queued: boolean;
  /** Why nothing was queued. */
  reason?: "fresh" | "no_lenses" | "paused";
  jobId?: string;
};

/**
 * Queue a sweep of one topic.
 *  - "onboarding": skipped when the topic was covered within the library freshness window
 *    (the customer's dashboard already has something to show).
 *  - "manual": always queued (operator request).
 */
export async function requestSweep(topicId: string, reason: "onboarding" | "manual", opts: { now?: Date } = {}): Promise<SweepRequestResult> {
  const policy = await getPolicy();
  if (policy.pauses.allBackground) return { queued: false, reason: "paused" };
  const lenses = await activeLensKeys();
  if (lenses.length === 0) return { queued: false, reason: "no_lenses" };

  if (reason === "onboarding") {
    const now = opts.now ?? new Date();
    const freshSince = new Date(now.getTime() - policy.cache.libraryFreshHours * 3_600_000).toISOString();
    const fresh = unwrapRows(
      await svc().from("topic_lens_state").select("lens").eq("topic_id", topicId).gte("last_run_at", freshSince).limit(1),
      "check topic freshness",
    );
    if (fresh.length > 0) return { queued: false, reason: "fresh" };
  }

  const jobId = await enqueue(
    "sweep.start",
    { topicId, lenses, reason },
    {
      dedupeKey: sweepJobKey(topicId),
      priority: reason === "onboarding" ? PRIORITY.onboarding : PRIORITY.background,
      background: true,
      paid: true,
      maxAttempts: 2,
    },
  );
  return { queued: true, jobId };
}
