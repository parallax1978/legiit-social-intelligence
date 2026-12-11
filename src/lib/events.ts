import "server-only";
import { describeError } from "@/lib/errors";
import { svc } from "@/lib/supabase/service";
import type { Json } from "@/lib/supabase/database.types";

/** A JSON value that is not null at the top level (jsonb NOT NULL columns). */
export type JsonObject = NonNullable<Json>;

type Level = "info" | "warn" | "error";

/**
 * Record something the operator should be able to see on the health page.
 * Never throws: observability must not break the work it observes.
 * `detail` must never contain secrets, customer questions or business context.
 */
export async function logEvent(level: Level, source: string, message: string, detail: Record<string, unknown> = {}, code?: string): Promise<void> {
  try {
    const safe = JSON.parse(JSON.stringify(detail, (_k, v) => (v instanceof Error ? describeError(v) : v))) as JsonObject;
    await svc()
      .from("system_events")
      .insert({ level, source, message: message.slice(0, 2000), detail: safe, code: code ?? null });
  } catch (err) {
    console.error(`[events] could not record ${level} from ${source}: ${message}`, describeError(err));
  }
  if (level === "error") console.error(`[${source}] ${message}`);
  else if (level === "warn") console.warn(`[${source}] ${message}`);
}

/** Record an operator or account action in the audit trail. Never throws. */
export async function audit(actorUserId: string | null, action: string, target: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  try {
    await svc()
      .from("audit_log")
      .insert({ actor_user_id: actorUserId, action, target, detail: JSON.parse(JSON.stringify(detail)) as JsonObject });
  } catch (err) {
    console.error(`[audit] could not record ${action}`, describeError(err));
  }
}
