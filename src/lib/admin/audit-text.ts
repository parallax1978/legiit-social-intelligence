/**
 * Plain descriptions of audit-trail entries for the Controls page ("who changed what when").
 *
 * Pure: no I/O.
 */
import { PRESET_INFO } from "@/lib/settings/policy";
import { displayValue, labelFor } from "./policy-fields";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const short = (id: string | null): string => (id ? id.slice(0, 8) : "?");

const PAUSE_LABELS: Record<string, string> = {
  allPaidBackground: "pause of paid background work",
  allBackground: "pause of all background work",
  userResearch: "pause of new customer research",
};

/** Audit actions the console writes (plus the policy store's own). */
export const CONSOLE_AUDIT_ACTIONS = [
  "policy.preset",
  "policy.update",
  "admin.policy.update",
  "admin.pause.set",
  "admin.agent.pause",
  "admin.agent.resume",
  "admin.agent.enable",
  "admin.agent.disable",
  "admin.agent.interval",
  "admin.agent.run",
  "admin.job.retry",
  "admin.run.stop",
  "admin.allowance.grant",
  "admin.topic.activate",
  "admin.topic.deactivate",
  "admin.post.release",
  "admin.provider.recheck",
  "removal.resolve",
] as const;

function changeList(changes: unknown): string {
  if (!Array.isArray(changes) || changes.length === 0) return "no values changed";
  const parts = changes.filter(isRecord).map((c) => {
    const path = str(c.path) ?? "?";
    const label = str(c.label) ?? labelFor(path);
    return `${label} ${displayValue(c.from)} → ${displayValue(c.to)}`;
  });
  const shown = parts.slice(0, 6).join("; ");
  return parts.length > 6 ? `${shown}; and ${parts.length - 6} more` : shown;
}

/** One sentence describing an audit entry. `agentNames` maps agent keys to display names. */
export function describeAudit(action: string, target: string | null, detail: unknown, agentNames: ReadonlyMap<string, string> = new Map()): string {
  const d = isRecord(detail) ? detail : {};
  const agent = (key: unknown) => {
    const k = str(key) ?? target ?? "?";
    return agentNames.get(k) ?? k;
  };
  switch (action) {
    case "policy.preset": {
      const preset = str(d.preset);
      const name = preset && preset in PRESET_INFO ? PRESET_INFO[preset as keyof typeof PRESET_INFO].name : (preset ?? "a");
      return `Applied the ${name} preset (agent schedules follow it; pauses kept).`;
    }
    case "policy.update": {
      const sections = Array.isArray(d.sections) ? d.sections.filter((s): s is string => typeof s === "string" && s !== "preset") : [];
      return sections.length > 0 ? `Changed settings in: ${sections.join(", ")}.` : "Changed settings.";
    }
    case "admin.policy.update":
      return `${str(d.title) ?? str(d.section) ?? "Settings"}: ${changeList(d.changes)}.`;
    case "admin.pause.set": {
      const label = PAUSE_LABELS[str(d.pause) ?? ""] ?? "a pause";
      return d.value === true ? `Turned on the ${label}.` : `Lifted the ${label}.`;
    }
    case "admin.agent.pause":
      return `Paused ${agent(d.agent)}.`;
    case "admin.agent.resume":
      return `Resumed ${agent(d.agent)}.`;
    case "admin.agent.enable":
      return `Switched on ${agent(d.agent)}.`;
    case "admin.agent.disable":
      return `Switched off ${agent(d.agent)}.`;
    case "admin.agent.interval":
      return `${agent(d.agent)} runs every ${displayValue(d.to)} minutes (was ${displayValue(d.from)}).`;
    case "admin.agent.run":
      return typeof d.topics === "number" ? `Ran ${agent(d.agent)} now on ${d.topics} topic${d.topics === 1 ? "" : "s"}.` : `Ran ${agent(d.agent)} now.`;
    case "admin.job.retry":
      return `Retried job ${short(target)}.`;
    case "admin.run.stop":
      return `Stopped research run ${short(target)}${typeof d.cancelledJobs === "number" ? ` (${d.cancelledJobs} waiting jobs cancelled)` : ""}.`;
    case "admin.allowance.grant":
      return `Granted ${displayValue(d.amount)} extra ${str(d.kind) ?? "allowance"} for ${str(d.day) ?? "today"} to account ${short(target)}.`;
    case "admin.topic.activate":
      return `Activated topic ${short(target)}.`;
    case "admin.topic.deactivate":
      return `Paused topic ${short(target)}.`;
    case "admin.post.release":
      return `Released quarantined post ${short(target)}.`;
    case "admin.provider.recheck":
      return "Checked the Grok key again.";
    case "removal.resolve": {
      const what = str(d.kind) === "creator" ? "creator" : "post";
      return d.decision === "remove" ? `Removed a ${what} on request ${short(target)}.` : `Rejected removal request ${short(target)} (${what}).`;
    }
    default:
      return `${action}${target ? ` (${short(target)})` : ""}.`;
  }
}

type AuditRow = { id: number; action: string; actor_user_id: string | null; created_at: string };

/**
 * The policy store writes its own short row ("policy.update") next to the console's detailed one
 * ("admin.policy.update" / "admin.pause.set") for the same change. Keep only the detailed one.
 */
export function dropShadowedRows<T extends AuditRow>(rows: readonly T[]): T[] {
  const detailed = rows.filter((r) => r.action === "admin.policy.update" || r.action === "admin.pause.set");
  return rows.filter((r) => {
    if (r.action !== "policy.update") return true;
    const at = Date.parse(r.created_at);
    return !detailed.some((d) => d.actor_user_id === r.actor_user_id && Math.abs(Date.parse(d.created_at) - at) <= 10_000);
  });
}
