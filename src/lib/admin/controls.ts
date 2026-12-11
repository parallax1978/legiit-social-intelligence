import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { audit } from "@/lib/events";
import { PRESET_AGENT_INTERVALS, PRESET_INFO, PRESETS, type Policy } from "@/lib/settings/policy";
import { applyPreset, getPolicy, patchPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { CONSOLE_AUDIT_ACTIONS, describeAudit, dropShadowedRows } from "./audit-text";
import { accountEmails } from "./costs";
import { assertOperator } from "./guard";
import { isPolicySectionKey, parseSectionForm, policyChanges, policySections, validatePatch, type PolicyPatch } from "./policy-fields";
import type { AgentControl, AuditEntryView, ControlsView, PauseInForce, PresetView } from "./types";

export type PresetKey = keyof typeof PRESETS;
export const PRESET_KEYS = Object.keys(PRESETS) as PresetKey[];

export function isPresetKey(value: unknown): value is PresetKey {
  return typeof value === "string" && (PRESET_KEYS as string[]).includes(value);
}

export const PAUSE_KEYS = ["allPaidBackground", "allBackground", "userResearch"] as const;
export type PauseKey = (typeof PAUSE_KEYS)[number];

export function isPauseKey(value: unknown): value is PauseKey {
  return typeof value === "string" && (PAUSE_KEYS as readonly string[]).includes(value);
}

export const PAUSE_TEXT: Record<PauseKey, { label: string; detail: string }> = {
  allPaidBackground: {
    label: "Pause paid background work",
    detail: "Holds every background job that calls Grok. Customer research keeps working; free upkeep (digests, housekeeping) continues.",
  },
  allBackground: {
    label: "Pause all background work",
    detail: "Holds every background job, paid or not, and the scheduler queues nothing new. Customer research keeps working.",
  },
  userResearch: {
    label: "Pause new customer research",
    detail: "Customers cannot start new research (maintenance). Research already running finishes.",
  },
};

const AUDIT_LIMIT = 80;

type AgentRow = { key: string; name: string; category: string; paid: boolean; enabled: boolean; paused: boolean; interval_minutes: number; updated_at: string };

async function loadAgentRows(): Promise<AgentRow[]> {
  return unwrapRows(
    await svc().from("agents").select("key, name, category, paid, enabled, paused, interval_minutes, updated_at").order("sort", { ascending: true }).order("key", { ascending: true }),
    "load agents",
  );
}

type AuditRow = { id: number; action: string; actor_user_id: string | null; target: string | null; detail: unknown; created_at: string };

async function loadAudit(limit: number, actions: readonly string[]): Promise<AuditRow[]> {
  return unwrapRows(
    await svc()
      .from("audit_log")
      .select("id, action, actor_user_id, target, detail, created_at")
      .in("action", [...actions])
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit),
    "load the audit trail",
  );
}

/**
 * Pauses in force now: the three policy switches and every paused or switched-off agent, each with
 * who set it and when when the audit trail says so.
 */
export async function pausesInForce(policy: Policy, agents?: readonly AgentRow[]): Promise<PauseInForce[]> {
  const agentRows = agents ?? (await loadAgentRows());
  const rows = await loadAudit(300, ["admin.pause.set", "admin.agent.pause", "admin.agent.disable"]);
  const emails = await accountEmails(rows.map((r) => r.actor_user_id).filter((id): id is string => id !== null));
  const latest = (match: (r: AuditRow) => boolean) => {
    const row = rows.find(match);
    return row ? { since: row.created_at, by: row.actor_user_id ? (emails.get(row.actor_user_id) ?? "an operator") : "System" } : { since: null, by: null };
  };
  const detailOf = (r: AuditRow) => (typeof r.detail === "object" && r.detail !== null && !Array.isArray(r.detail) ? (r.detail as Record<string, unknown>) : {});

  const out: PauseInForce[] = [];
  for (const key of PAUSE_KEYS) {
    if (!policy.pauses[key]) continue;
    out.push({ key, label: PAUSE_TEXT[key].label, detail: PAUSE_TEXT[key].detail, ...latest((r) => r.action === "admin.pause.set" && detailOf(r).pause === key && detailOf(r).value === true) });
  }
  for (const a of agentRows) {
    if (a.enabled && !a.paused) continue;
    const off = !a.enabled;
    const found = latest((r) => r.action === (off ? "admin.agent.disable" : "admin.agent.pause") && (r.target === a.key || detailOf(r).agent === a.key));
    out.push({
      key: `agent:${a.key}`,
      label: off ? `${a.name} is switched off` : `${a.name} is paused`,
      detail: a.category === "lens" ? "Its part of topic sweeps is held." : "Its scheduled runs are held.",
      since: found.since ?? a.updated_at,
      by: found.by,
    });
  }
  return out;
}

/** The operator's change history (console actions and policy changes). */
export async function auditHistory(limit: number, agentNames: ReadonlyMap<string, string>): Promise<AuditEntryView[]> {
  const rows = dropShadowedRows(await loadAudit(limit, CONSOLE_AUDIT_ACTIONS));
  const emails = await accountEmails(rows.map((r) => r.actor_user_id).filter((id): id is string => id !== null));
  return rows.map((r) => ({
    id: r.id,
    at: r.created_at,
    who: r.actor_user_id ? (emails.get(r.actor_user_id) ?? `account ${r.actor_user_id.slice(0, 8)}`) : "System",
    action: r.action,
    what: describeAudit(r.action, r.target, r.detail, agentNames),
  }));
}

function presetView(key: PresetKey, policy: Policy, agents: readonly AgentRow[]): PresetView {
  const next: Policy = { ...PRESETS[key], pauses: policy.pauses };
  const intervals = PRESET_AGENT_INTERVALS[key];
  return {
    key,
    name: PRESET_INFO[key].name,
    summary: PRESET_INFO[key].summary,
    current: policy.preset === key,
    changes: policyChanges(policy, next, ["preset", "pauses"]),
    intervalChanges: agents
      .filter((a) => intervals[a.key] !== undefined && intervals[a.key] !== a.interval_minutes)
      .map((a) => ({ key: a.key, name: a.name, from: a.interval_minutes, to: intervals[a.key] })),
  };
}

/** Everything the Controls page shows. */
export async function getControls(actor: Actor | null, now: Date): Promise<ControlsView> {
  assertOperator(actor);
  const [policy, agents] = await Promise.all([getPolicy({ fresh: true }), loadAgentRows()]);
  const agentNames = new Map(agents.map((a) => [a.key, a.name]));
  const presetIntervals = isPresetKey(policy.preset) ? PRESET_AGENT_INTERVALS[policy.preset] : null;
  const [pauses, history] = await Promise.all([pausesInForce(policy, agents), auditHistory(AUDIT_LIMIT, agentNames)]);
  const agentControls: AgentControl[] = agents.map((a) => ({
    key: a.key,
    name: a.name,
    category: a.category === "system" ? "system" : "lens",
    paid: a.paid,
    enabled: a.enabled,
    paused: a.paused,
    intervalMinutes: a.interval_minutes,
    presetIntervalMinutes: presetIntervals?.[a.key] ?? null,
  }));
  return {
    generatedAt: now.toISOString(),
    policy,
    presets: PRESET_KEYS.map((k) => presetView(k, policy, agents)),
    agents: agentControls,
    pauses,
    audit: history,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Actions
 * ---------------------------------------------------------------------------------------------- */

export type ControlResult = { ok: boolean; message: string; fieldErrors?: Record<string, string> };

/**
 * Operator action: switch to a preset. Pauses stay as they are; agent schedules follow the preset.
 * The store does not check its schedule updates, so they are checked here and set again where one
 * did not take: an operator is never told a preset is in force while agents keep the old schedule.
 */
export async function applyPresetAsOperator(actor: Actor | null, preset: string, now: Date): Promise<ControlResult> {
  assertOperator(actor);
  if (!isPresetKey(preset)) return { ok: false, message: "Choose one of the three presets." };
  // The store records "policy.preset" with this operator as the actor.
  await applyPreset(preset, actor.userId);
  const intervals = PRESET_AGENT_INTERVALS[preset];
  const scheduled = unwrapRows(await svc().from("agents").select("key, interval_minutes").in("key", Object.keys(intervals)), "check agent schedules");
  for (const agent of scheduled) {
    const minutes = intervals[agent.key];
    if (minutes === undefined || agent.interval_minutes === minutes) continue;
    unwrap(await svc().from("agents").update({ interval_minutes: minutes, updated_at: now.toISOString() }).eq("key", agent.key), "set an agent schedule");
  }
  return { ok: true, message: `The ${PRESET_INFO[preset].name} preset is in force. Pauses were kept as they were.` };
}

/** Operator action: turn one of the three pause switches on or off. Keeps the preset label. */
export async function setPause(actor: Actor | null, pause: string, value: boolean): Promise<ControlResult> {
  assertOperator(actor);
  if (!isPauseKey(pause)) return { ok: false, message: "Unknown pause switch." };
  const current = await getPolicy({ fresh: true });
  if (current.pauses[pause] === value) return { ok: true, message: value ? "That pause was already on." : "That pause was already off." };
  await patchPolicy({ pauses: { [pause]: value }, preset: current.preset } as PolicyPatch, actor.userId);
  await audit(actor.userId, "admin.pause.set", "policy", { pause, value });
  return { ok: true, message: value ? `${PAUSE_TEXT[pause].label}: on.` : `${PAUSE_TEXT[pause].label}: lifted.` };
}

/**
 * Operator action: save one section of the policy from its form. Every field is checked against
 * its allowed range, then the whole policy against the schema. Saving makes the preset "Custom".
 */
export async function savePolicySection(actor: Actor | null, section: string, get: (name: string) => string | null): Promise<ControlResult> {
  assertOperator(actor);
  if (!isPolicySectionKey(section)) return { ok: false, message: "Unknown settings section." };
  const def = policySections().find((s) => s.key === section);
  if (!def) return { ok: false, message: "Unknown settings section." };

  const parsed = parseSectionForm(def, get);
  if (Object.keys(parsed.errors).length > 0) return { ok: false, message: "Some values are outside their allowed range.", fieldErrors: parsed.errors };

  const current = await getPolicy({ fresh: true });
  const checked = validatePatch(current, parsed.patch);
  if (!checked.ok) return { ok: false, message: "Some values are not allowed.", fieldErrors: checked.errors };
  const changes = policyChanges(current, checked.policy, ["preset", "pauses"]);
  if (changes.length === 0) return { ok: true, message: "Nothing changed." };

  try {
    await patchPolicy(parsed.patch, actor.userId);
  } catch (err) {
    if (err instanceof z.ZodError) return { ok: false, message: "Some values are not allowed." };
    throw err;
  }
  await audit(actor.userId, "admin.policy.update", "policy", { section, title: def.title, changes });
  return { ok: true, message: `Saved ${changes.length} change${changes.length === 1 ? "" : "s"}. The preset is now Custom.` };
}
