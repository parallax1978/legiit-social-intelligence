import "server-only";
import { holdFilters, type Holds } from "@/lib/jobs/policy";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";

/**
 * The holds in force, read exactly as the worker reads them before each claim: the policy's pause
 * switches plus every agent that is paused or switched off.
 */
export async function loadHolds(policy: Policy): Promise<Holds> {
  const rows = unwrapRows(await svc().from("agents").select("key").or("paused.eq.true,enabled.eq.false"), "load paused agents");
  return { paid: policy.pauses.allPaidBackground, background: policy.pauses.allBackground, lenses: rows.map((r) => r.key).sort() };
}

export function holdsActive(holds: Holds): boolean {
  return holds.paid || holds.background || holds.lenses.length > 0;
}

/**
 * Jobs that are due to run at `now`. With `holds`, only those the next claim would take (the
 * same filters as intel.claim_jobs); without, every due job.
 */
export async function readyWork(now: Date, holds: Holds | null): Promise<{ count: number; oldest: { id: string; kind: string; createdAt: string; runAt: string } | null }> {
  let counted = svc().from("jobs").select("id", { count: "exact", head: true }).eq("status", "queued").lte("run_at", now.toISOString());
  let oldest = svc().from("jobs").select("id, kind, created_at, run_at").eq("status", "queued").lte("run_at", now.toISOString());
  for (const filter of holds ? holdFilters(holds) : []) {
    counted = counted.or(filter);
    oldest = oldest.or(filter);
  }
  const [countResult, oldestResult] = await Promise.all([counted, oldest.order("run_at", { ascending: true }).limit(1)]);
  unwrap(countResult, "count ready jobs");
  const row = unwrapRows(oldestResult, "find the oldest ready job")[0];
  return { count: countResult.count ?? 0, oldest: row ? { id: row.id, kind: row.kind, createdAt: row.created_at, runAt: row.run_at } : null };
}
