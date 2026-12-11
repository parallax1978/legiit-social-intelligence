import "server-only";
import { uniqueIds } from "@/lib/corpus";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { requestBrief } from "../briefing";
import type { AgentTickContext, AgentTickResult } from "./index";

/**
 * Daily Briefing Writer (tick): finds customers seen in the last seven days who follow at least
 * one topic and have no brief for today, and requests their brief. The writing happens in the
 * `brief.generate` jobs; this tick only reads ids and dates.
 */

const ACTIVE_WITHIN_DAYS = 7;
/** Most briefs requested by one tick. */
export const MAX_BRIEFS_PER_TICK = 100;
/** Most recently active customers looked at by one tick. */
const MAX_CUSTOMERS = 1000;

/** Tests: restrict the tick to these customers, and lower the per-tick limit. */
export type BriefingsScope = { userIds?: readonly string[]; maxQueued?: number };

/** Recently active customers who follow a topic and have no ready brief for `date`, most recent first. */
export async function customersDueForBrief(now: Date, scope: BriefingsScope = {}): Promise<string[]> {
  const since = new Date(now.getTime() - ACTIVE_WITHIN_DAYS * 86_400_000).toISOString();
  const date = now.toISOString().slice(0, 10);
  const db = svc();
  let query = db.from("profiles").select("user_id").gte("last_seen_at", since);
  if (scope.userIds) query = query.in("user_id", uniqueIds(scope.userIds));
  const seen = unwrapRows(await query.order("last_seen_at", { ascending: false }).order("user_id", { ascending: true }).limit(MAX_CUSTOMERS), "load recently active customers").map((r) => r.user_id);
  if (seen.length === 0) return [];

  const following = new Set<string>();
  const briefed = new Set<string>();
  for (let i = 0; i < seen.length; i += 100) {
    const part = seen.slice(i, i + 100);
    const [follows, briefs] = await Promise.all([
      db.from("user_topics").select("user_id").in("user_id", part).limit(10_000),
      db.from("daily_briefs").select("user_id").in("user_id", part).eq("brief_date", date).eq("status", "ready"),
    ]);
    for (const row of unwrapRows(follows, "load customers with topics")) following.add(row.user_id);
    for (const row of unwrapRows(briefs, "load today's briefs")) briefed.add(row.user_id);
  }
  return seen.filter((id) => following.has(id) && !briefed.has(id));
}

/**
 * Request briefs for the customers who are due, until MAX_BRIEFS_PER_TICK are queued. Customers
 * whose request is refused (too few findings, already attempted today) do not use up the limit,
 * so they can never keep everyone after them from being briefed. Stops early, keeping what was
 * queued, when the job is told to stop.
 */
export async function tick(ctx: AgentTickContext, scope: BriefingsScope = {}): Promise<AgentTickResult> {
  const due = await customersDueForBrief(ctx.now, scope);
  const limit = Math.max(0, Math.min(MAX_BRIEFS_PER_TICK, Math.floor(scope.maxQueued ?? MAX_BRIEFS_PER_TICK)));
  const summary: Record<string, number> = { customers: due.length, queued: 0, checked: 0 };
  for (const userId of due) {
    if (summary.queued >= limit || ctx.signal.aborted) break;
    summary.checked++;
    const request = await requestBrief(userId, ctx.now);
    if (request.queued) summary.queued++;
    else {
      const key = `not_queued_${request.reason ?? "other"}`;
      summary[key] = (summary[key] ?? 0) + 1;
    }
  }
  return { status: summary.queued > 0 ? "ok" : "empty", summary };
}
