import "server-only";
import { describeError } from "@/lib/errors";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrapRows } from "@/lib/supabase/service";
import type { Heartbeat } from "./types";

/**
 * Small operational records kept in intel.settings next to the policy, under `ops:` keys:
 * when the scheduler last ticked, when a worker last ran, and the last Grok key check.
 * They only ever hold counters and plain status text, never customer data.
 */

export const OPS_KEYS = {
  scheduler: "ops:scheduler",
  worker: "ops:worker",
  providerKey: "ops:provider_key",
} as const;

export type OpsKey = (typeof OPS_KEYS)[keyof typeof OPS_KEYS];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Store one record. Never throws: a lost heartbeat must not break the work it describes. */
export async function writeOps(key: OpsKey, value: Record<string, unknown>, now: Date): Promise<void> {
  try {
    const { error } = await svc()
      .from("settings")
      .upsert({ key, value: JSON.parse(JSON.stringify(value)) as NonNullable<Json>, updated_at: now.toISOString(), updated_by: null });
    if (error) console.error(`[ops] could not record ${key}: ${error.message}`);
  } catch (err) {
    console.error(`[ops] could not record ${key}`, describeError(err));
  }
}

/** Read several records at once; missing or unreadable ones come back as null. Throws when the database cannot be read. */
export async function readOps(keys: readonly OpsKey[]): Promise<Partial<Record<OpsKey, Record<string, unknown>>>> {
  const rows = unwrapRows(await svc().from("settings").select("key, value").in("key", [...keys]), "read operational records");
  const out: Partial<Record<OpsKey, Record<string, unknown>>> = {};
  for (const row of rows) {
    if (isRecord(row.value)) out[row.key as OpsKey] = row.value;
  }
  return out;
}

/** Record that the scheduler or a worker ran, with its small summary. */
export async function recordHeartbeat(kind: "scheduler" | "worker", now: Date, summary: Record<string, unknown>): Promise<void> {
  await writeOps(OPS_KEYS[kind], { at: now.toISOString(), summary }, now);
}

export function toHeartbeat(value: Record<string, unknown> | undefined): Heartbeat {
  if (!value || typeof value.at !== "string" || Number.isNaN(Date.parse(value.at))) return null;
  return { at: value.at, summary: isRecord(value.summary) ? value.summary : {} };
}

export async function readHeartbeats(): Promise<{ scheduler: Heartbeat; worker: Heartbeat }> {
  const ops = await readOps([OPS_KEYS.scheduler, OPS_KEYS.worker]);
  return { scheduler: toHeartbeat(ops[OPS_KEYS.scheduler]), worker: toHeartbeat(ops[OPS_KEYS.worker]) };
}
