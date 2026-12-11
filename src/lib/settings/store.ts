import "server-only";
import { AppError } from "@/lib/errors";
import { audit } from "@/lib/events";
import { svc, unwrap } from "@/lib/supabase/service";
import type { Json } from "@/lib/supabase/database.types";
import { PRESET_AGENT_INTERVALS, PRESETS, applyPolicyPatch, resolvePolicy, type Policy } from "./policy";

const POLICY_KEY = "policy";
const CACHE_MS = 15_000;

let cache: { policy: Policy; at: number } | null = null;

/**
 * The operator policy currently in force: the stored document completed with code defaults.
 * Cached briefly per server instance; pass `fresh` right after a change.
 */
export async function getPolicy(opts: { fresh?: boolean } = {}): Promise<Policy> {
  if (!opts.fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.policy;
  const { data, error } = await svc().from("settings").select("value").eq("key", POLICY_KEY).maybeSingle();
  if (error) {
    // The policy must always be available; fall back to the last known or default policy.
    if (cache) return cache.policy;
    return resolvePolicy(null);
  }
  const policy = resolvePolicy(data?.value ?? null);
  cache = { policy, at: Date.now() };
  return policy;
}

/**
 * Read the stored policy for a change. Unlike getPolicy(), a failed read throws: an edit must
 * never be applied on top of the code defaults (or a stale cache), which would silently reset
 * every other setting — and the pause switches — to their defaults.
 */
async function readForUpdate(): Promise<Policy> {
  const { data, error } = await svc().from("settings").select("value").eq("key", POLICY_KEY).maybeSingle();
  if (error) throw new AppError("Could not read the current policy, so nothing was changed.", { code: "policy_read_failed", retryable: true, cause: error });
  return resolvePolicy(data?.value ?? null);
}

async function store(policy: Policy, actorUserId: string | null): Promise<Policy> {
  unwrap(
    await svc()
      .from("settings")
      .upsert({ key: POLICY_KEY, value: policy as unknown as NonNullable<Json>, updated_by: actorUserId, updated_at: new Date().toISOString() }),
    "save policy",
  );
  cache = { policy, at: Date.now() };
  return policy;
}

type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

/** Apply an operator edit. Throws a ZodError when the result would be invalid. */
export async function patchPolicy(patch: DeepPartial<Policy>, actorUserId: string | null): Promise<Policy> {
  const current = await readForUpdate();
  const next = applyPolicyPatch(current, { ...patch, preset: patch.preset ?? "custom" } as DeepPartial<Policy>);
  await store(next, actorUserId);
  await audit(actorUserId, "policy.update", "policy", { sections: Object.keys(patch) });
  return next;
}

/** Switch to a named preset. Pauses are kept as they are; agent schedules follow the preset. */
export async function applyPreset(name: keyof typeof PRESETS, actorUserId: string | null): Promise<Policy> {
  const current = await readForUpdate();
  const next: Policy = { ...PRESETS[name], pauses: current.pauses };
  await store(next, actorUserId);
  const intervals = PRESET_AGENT_INTERVALS[name];
  const db = svc();
  const results = await Promise.all(
    Object.entries(intervals).map(([key, minutes]) =>
      db.from("agents").update({ interval_minutes: minutes, updated_at: new Date().toISOString() }).eq("key", key),
    ),
  );
  // The settings are already saved; a failed interval update must not pass silently.
  for (const result of results) if (result.error) throw new Error(`Preset saved, but an agent interval could not be updated: ${result.error.message}`);
  await audit(actorUserId, "policy.preset", "policy", { preset: name });
  return next;
}

/** Test hook: forget the cached policy. */
export function clearPolicyCache(): void {
  cache = null;
}
