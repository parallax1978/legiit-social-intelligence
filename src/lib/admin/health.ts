import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { env } from "@/lib/env";
import { describeError } from "@/lib/errors";
import { audit } from "@/lib/events";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { checkProviderKey } from "@/lib/xai";
import { describeConfig, modeNotes } from "./config-status";
import { assertOperator } from "./guard";
import { databaseCheck, emailCheck, providerCheck, schedulerCheck, workerCheck } from "./health-rules";
import { OPS_KEYS, readHeartbeats, readOps, writeOps } from "./heartbeat";
import { loadHolds, readyWork } from "./holds";
import type { HealthCheck, HealthView, SystemEventView } from "./types";

/* ------------------------------------------------------------------------------------------------
 * Grok key check: at most once per 10 minutes, never on every page view
 * ---------------------------------------------------------------------------------------------- */

export const PROVIDER_CHECK_TTL_MS = 10 * 60_000;
/** A forced re-check closer than this to the previous one returns the previous result. */
const PROVIDER_FORCE_MIN_GAP_MS = 30_000;

export type ProviderKeyCheck = { ok: boolean; detail: string; checkedAt: string };

let keyCache: ProviderKeyCheck | null = null;

function ageMs(check: ProviderKeyCheck, now: Date): number {
  return now.getTime() - Date.parse(check.checkedAt);
}

function isCheck(value: Record<string, unknown> | undefined): value is ProviderKeyCheck {
  return !!value && typeof value.ok === "boolean" && typeof value.detail === "string" && typeof value.checkedAt === "string" && !Number.isNaN(Date.parse(value.checkedAt));
}

/**
 * The Grok key's state. Uses this server's last result for 10 minutes, then the last result any
 * server stored (also for 10 minutes), and only then asks xAI. `force` asks again at once (the
 * Health page's "Check now"), but never twice within 30 seconds.
 */
export async function providerKeyStatus(now: Date, opts: { force?: boolean } = {}): Promise<ProviderKeyCheck> {
  if (keyCache) {
    const age = ageMs(keyCache, now);
    if (age >= 0 && age < (opts.force ? PROVIDER_FORCE_MIN_GAP_MS : PROVIDER_CHECK_TTL_MS)) return keyCache;
  }
  if (!opts.force) {
    try {
      const stored = (await readOps([OPS_KEYS.providerKey]))[OPS_KEYS.providerKey];
      if (isCheck(stored)) {
        const age = ageMs(stored, now);
        if (age >= 0 && age < PROVIDER_CHECK_TTL_MS) {
          keyCache = { ok: stored.ok, detail: stored.detail, checkedAt: stored.checkedAt };
          return keyCache;
        }
      }
    } catch {
      // The stored result is only a shortcut: fall through and check the key itself.
    }
  }
  const result = await checkProviderKey();
  keyCache = { ok: result.ok, detail: result.detail, checkedAt: now.toISOString() };
  await writeOps(OPS_KEYS.providerKey, keyCache, now);
  return keyCache;
}

/** Test hook: forget this server's cached key check. */
export function clearProviderKeyCache(): void {
  keyCache = null;
}

/* ------------------------------------------------------------------------------------------------
 * The individual checks
 * ---------------------------------------------------------------------------------------------- */

async function pingDatabase(): Promise<HealthCheck> {
  const started = performance.now();
  try {
    const { error } = await svc().from("settings").select("key").limit(1).abortSignal(AbortSignal.timeout(5_000));
    if (error) return databaseCheck({ ok: false, error: error.message });
    return databaseCheck({ ok: true, latencyMs: performance.now() - started });
  } catch (err) {
    return databaseCheck({ ok: false, error: describeError(err) });
  }
}

async function emailHealth(now: Date): Promise<HealthCheck> {
  const since = new Date(now.getTime() - 86_400_000).toISOString();
  const [sent, failed] = await Promise.all([
    svc().from("email_log").select("id", { count: "exact", head: true }).eq("status", "sent").gte("created_at", since),
    svc().from("email_log").select("id", { count: "exact", head: true }).eq("status", "failed").gte("created_at", since),
  ]);
  unwrap(sent, "count sent emails");
  unwrap(failed, "count failed emails");
  return emailCheck({ transport: env.emailTransport(), sent24h: sent.count ?? 0, failed24h: failed.count ?? 0, production: env.isProduction() });
}

async function guarded(key: HealthCheck["key"], label: string, work: () => Promise<HealthCheck>): Promise<HealthCheck> {
  try {
    return await work();
  } catch (err) {
    return { key, label, state: "error", detail: `Could not be checked: ${describeError(err)}` };
  }
}

/** The five live checks shown on the Overview and Health pages. */
export async function healthChecks(now: Date, opts: { forceProviderCheck?: boolean } = {}): Promise<HealthCheck[]> {
  const heartbeats = readHeartbeats();
  const ready = getPolicy()
    .then(loadHolds)
    .then((holds) => readyWork(now, holds));
  return Promise.all([
    pingDatabase(),
    guarded("provider", "Grok key", async () => providerCheck(await providerKeyStatus(now, { force: opts.forceProviderCheck }))),
    guarded("email", "Email", () => emailHealth(now)),
    guarded("scheduler", "Scheduler", async () => schedulerCheck((await heartbeats).scheduler, now)),
    guarded("worker", "Worker", async () => {
      const [hb, work] = await Promise.all([heartbeats, ready]);
      return workerCheck(hb.worker, now, { count: work.count, oldestAt: work.oldest?.runAt ?? null });
    }),
  ]);
}

/* ------------------------------------------------------------------------------------------------
 * System events
 * ---------------------------------------------------------------------------------------------- */

function detailText(detail: unknown): string | null {
  if (detail === null || detail === undefined) return null;
  if (typeof detail === "object" && !Array.isArray(detail) && Object.keys(detail).length === 0) return null;
  const text = JSON.stringify(detail);
  return text.length > 400 ? `${text.slice(0, 399)}…` : text;
}

/** Newest warnings and errors (and, with `includeInfo`, information events). */
export async function recentEvents(limit: number, opts: { includeInfo?: boolean } = {}): Promise<SystemEventView[]> {
  let query = svc().from("system_events").select("id, level, source, code, message, detail, created_at");
  if (!opts.includeInfo) query = query.in("level", ["warn", "error"]);
  const rows = unwrapRows(await query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit), "load system events");
  return rows.map((r) => ({
    id: r.id,
    level: r.level === "error" || r.level === "warn" ? r.level : "info",
    source: r.source,
    code: r.code,
    message: r.message,
    detail: detailText(r.detail),
    at: r.created_at,
  }));
}

/* ------------------------------------------------------------------------------------------------
 * The Health page
 * ---------------------------------------------------------------------------------------------- */

export async function getHealth(actor: Actor | null, now: Date, opts: { forceProviderCheck?: boolean; includeInfo?: boolean } = {}): Promise<HealthView> {
  assertOperator(actor);
  const [checks, events] = await Promise.all([healthChecks(now, opts), recentEvents(60, { includeInfo: opts.includeInfo })]);
  return {
    checks,
    config: describeConfig(env.status()),
    configNotes: [
      ...env.configProblems().map((p) => `${p.problem} ${p.disables}`),
      ...modeNotes({ fakeProvider: env.fakeProvider(), emailTransport: env.emailTransport(), production: env.isProduction() }),
    ],
    events,
  };
}

/** Operator action: check the Grok key again now. */
export async function recheckProviderKey(actor: Actor | null, now: Date): Promise<ProviderKeyCheck> {
  assertOperator(actor);
  const check = await providerKeyStatus(now, { force: true });
  await audit(actor.userId, "admin.provider.recheck", "provider", { ok: check.ok });
  return check;
}
