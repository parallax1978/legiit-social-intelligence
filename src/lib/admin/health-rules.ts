/**
 * How each health observation becomes ok / warning / error, with one plain line for the operator.
 *
 * Pure: no I/O. Every rule takes `now`.
 */
import { plural, timeAgo } from "@/lib/format";
import type { CheckState, HealthCheck, Heartbeat } from "./types";

/** The every-minute scheduler is considered missing after this long without a tick. */
export const SCHEDULER_LATE_MS = 10 * 60_000;
/** Even the once-a-day platform cron has not called for this long. */
export const SCHEDULER_STALE_MS = 26 * 3_600_000;
/** Ready work waiting longer than this means no worker is picking it up. */
export const READY_WORK_LATE_MS = 5 * 60_000;
/** A database answer slower than this is reported as slow. */
export const DATABASE_SLOW_MS = 1_500;

function count(summary: Record<string, unknown>, key: string): number {
  const v = summary[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function databaseCheck(result: { ok: true; latencyMs: number } | { ok: false; error: string }): HealthCheck {
  if (!result.ok) return { key: "database", label: "Database", state: "error", detail: `The database did not answer: ${result.error}` };
  const ms = Math.round(result.latencyMs);
  return {
    key: "database",
    label: "Database",
    state: ms > DATABASE_SLOW_MS ? "warn" : "ok",
    detail: ms > DATABASE_SLOW_MS ? `Answering slowly (${ms} ms for a simple read).` : `Answering (${ms} ms for a simple read).`,
  };
}

export function providerCheck(check: { ok: boolean; detail: string; checkedAt: string } | null): HealthCheck {
  if (!check) return { key: "provider", label: "Grok key", state: "warn", detail: "The key has not been checked yet." };
  return { key: "provider", label: "Grok key", state: check.ok ? "ok" : "error", detail: check.detail, observedAt: check.checkedAt };
}

export function emailCheck(input: { transport: "resend" | "mailpit" | "none"; sent24h: number; failed24h: number; production: boolean }): HealthCheck {
  const counts = `${plural(input.sent24h, "email")} sent and ${input.failed24h.toLocaleString("en-US")} failed in the last 24 hours.`;
  if (input.transport === "none") {
    return {
      key: "email",
      label: "Email",
      state: input.production ? "error" : "off",
      detail: "No email transport is configured (RESEND_API_KEY): the application sends no digests, alerts or notifications.",
    };
  }
  if (input.transport === "mailpit") {
    return { key: "email", label: "Email", state: "ok", detail: `Captured locally by Mailpit, nothing reaches real inboxes. ${counts}` };
  }
  let state: CheckState = "ok";
  if (input.failed24h > 0) state = input.sent24h === 0 ? "error" : "warn";
  return { key: "email", label: "Email", state, detail: `Sending through Resend. ${counts}` };
}

export function schedulerCheck(heartbeat: Heartbeat, now: Date): HealthCheck {
  const base = { key: "scheduler" as const, label: "Scheduler" };
  if (!heartbeat) {
    return { ...base, state: "error", detail: "No scheduler tick has been recorded. Background agents do not start until the scheduler calls in." };
  }
  const age = now.getTime() - Date.parse(heartbeat.at);
  const s = heartbeat.summary;
  const held = count(s, "held");
  const failedSteps = count(s, "failedSteps");
  const what =
    `${plural(count(s, "agentTicks"), "agent tick")}, ${plural(count(s, "sweeps"), "sweep")} queued, ${plural(count(s, "recovered"), "run")} recovered` +
    `${held > 0 ? `, ${plural(held, "step")} held by a pause` : ""}${failedSteps > 0 ? `, ${plural(failedSteps, "step")} failed (see events)` : ""}.`;
  if (age <= SCHEDULER_LATE_MS) {
    return { ...base, state: failedSteps > 0 ? "warn" : "ok", detail: `Last tick ${timeAgo(heartbeat.at, now)}: ${what}`, observedAt: heartbeat.at };
  }
  if (age <= SCHEDULER_STALE_MS) {
    return {
      ...base,
      state: "warn",
      detail: `Last tick ${timeAgo(heartbeat.at, now)}. The every-minute scheduler is not calling in, so background work only starts when the daily platform cron runs.`,
      observedAt: heartbeat.at,
    };
  }
  return { ...base, state: "error", detail: `Last tick ${timeAgo(heartbeat.at, now)}: no scheduler is calling in, background agents are not running.`, observedAt: heartbeat.at };
}

export function workerCheck(heartbeat: Heartbeat, now: Date, ready: { count: number; oldestAt: string | null }): HealthCheck {
  const base = { key: "worker" as const, label: "Worker" };
  const waitingMs = ready.oldestAt ? now.getTime() - Date.parse(ready.oldestAt) : 0;
  const stuck = ready.count > 0 && waitingMs > READY_WORK_LATE_MS;
  if (!heartbeat) {
    return {
      ...base,
      state: stuck ? "error" : "warn",
      detail: stuck
        ? `No worker run has been recorded and ${plural(ready.count, "job")} ${ready.count === 1 ? "has" : "have"} been ready since ${timeAgo(ready.oldestAt, now)}.`
        : "No worker run has been recorded yet.",
    };
  }
  const s = heartbeat.summary;
  const last = `Last run ${timeAgo(heartbeat.at, now)}: ${count(s, "claimed")} claimed, ${count(s, "done")} done, ${count(s, "retried")} retried, ${count(s, "failed")} failed.`;
  if (s.error) return { ...base, state: "error", detail: `${last} The invocation itself failed.`, observedAt: heartbeat.at };
  if (stuck) {
    return {
      ...base,
      state: "warn",
      detail: `${last} ${plural(ready.count, "ready job")} waiting, the oldest since ${timeAgo(ready.oldestAt, now)}.`,
      observedAt: heartbeat.at,
    };
  }
  return { ...base, state: "ok", detail: last, observedAt: heartbeat.at };
}

/** The worst state of a list, for a one-word summary. */
export function worstState(states: readonly CheckState[]): CheckState {
  if (states.includes("error")) return "error";
  if (states.includes("warn")) return "warn";
  if (states.length > 0 && states.every((s) => s === "off")) return "off";
  return "ok";
}
