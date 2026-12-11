import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { getPolicy } from "@/lib/settings/store";
import { pausesInForce } from "./controls";
import { spendSummary } from "./costs";
import { assertOperator } from "./guard";
import { healthChecks, recentEvents } from "./health";
import { queueSummary } from "./queue";
import type { OverviewView } from "./types";

/** The Overview page: health, spend, queue, pauses and the newest warnings and errors. */
export async function getOverview(actor: Actor | null, now: Date): Promise<OverviewView> {
  assertOperator(actor);
  const policy = await getPolicy({ fresh: true });
  const [health, spend, queue, pauses, events] = await Promise.all([
    healthChecks(now),
    spendSummary(now),
    queueSummary(now),
    pausesInForce(policy),
    recentEvents(10),
  ]);
  return { generatedAt: now.toISOString(), health, spend, queue, pauses, events, preset: policy.preset };
}
