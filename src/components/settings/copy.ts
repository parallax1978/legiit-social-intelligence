import type { ApiKeyScope } from "@/lib/auth/api-keys";
import type { AllowanceKind } from "@/lib/limits/usage";
import type { Json } from "@/lib/supabase/database.types";

/**
 * Wording and small pure helpers of the settings and referral pages.
 *
 * Pure: no I/O and no server-only imports (the type imports above are erased), so client
 * components can use it.
 */

/* Developer keys ----------------------------------------------------------------------------- */

/** The permissions a key can carry, in the order they are shown. Same values as the accounts layer. */
export const KEY_SCOPES = ["read", "research", "write"] as const satisfies readonly ApiKeyScope[];
export type KeyScope = (typeof KEY_SCOPES)[number];

/** What the browser extension needs: it saves posts (write), starts research and creator reports (research) and reads the results (read). */
export const EXTENSION_SCOPES: readonly KeyScope[] = KEY_SCOPES;

/** The label a key gets when it is made with the "extension key" shortcut. */
export const EXTENSION_KEY_NAME = "Browser extension";

export const KEY_NAME_MAX = 60;

export const SCOPE_COPY: Record<KeyScope, { label: string; description: string }> = {
  read: {
    label: "Read",
    description: "See your research, reports, drafts, saved items, followed topics and the library of measured posts.",
  },
  research: {
    label: "Research",
    description: "Start research, follow-up questions, creator reports and drafts. These count against your daily allowances.",
  },
  write: {
    label: "Write",
    description: "Save posts and findings, follow or drop topics, manage watchlists and delete research.",
  },
};

export function isKeyScope(value: unknown): value is KeyScope {
  return typeof value === "string" && (KEY_SCOPES as readonly string[]).includes(value);
}

/** The scopes ticked in a form, in display order, without duplicates or unknown values. */
export function scopesFrom(values: readonly unknown[]): KeyScope[] {
  return KEY_SCOPES.filter((scope) => values.includes(scope));
}

/** "Read, research and write". */
export function scopeList(scopes: readonly KeyScope[]): string {
  const words = KEY_SCOPES.filter((scope) => scopes.includes(scope)).map((scope) => SCOPE_COPY[scope].label.toLowerCase());
  if (words.length === 0) return "no permissions";
  if (words.length === 1) return words[0];
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** Where a key stands now. `now` is passed in so the answer is the same on the server and in the browser. */
export function keyStatus(key: { revokedAt: string | null; expiresAt: string | null }, now: Date): "active" | "revoked" | "expired" {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt && Date.parse(key.expiresAt) <= now.getTime()) return "expired";
  return "active";
}

/* Daily allowances --------------------------------------------------------------------------- */

export const ALLOWANCE_COPY: Record<AllowanceKind, { label: string; hint: string }> = {
  research: { label: "Research", hint: "Every new piece of research uses one, whatever its depth." },
  deepResearch: { label: "Deep research", hint: "Deep research uses one of these as well as one research." },
  followUps: { label: "Follow-up questions", hint: "Questions you ask inside research you have already started." },
  grades: { label: "Creator reports", hint: "Reports on the public posts of an X account." },
  drafts: { label: "Drafts", hint: "Original posts and threads written from your research or findings." },
  apiResearch: {
    label: "Research with a developer key",
    hint: "Research started through the API or the MCP server uses one of these as well as one research.",
  },
};

/** Share of an allowance used, 0 to 1, for a meter. Null when there is no daily limit. */
export function usedShare(used: number, limit: number | null): number | null {
  if (limit === null) return null;
  if (limit <= 0) return 1;
  return Math.min(Math.max(used / limit, 0), 1);
}

/* Profile: focus --------------------------------------------------------------------------- */

/** Longest focus summary kept (the onboarding service keeps the same length). */
export const FOCUS_SUMMARY_MAX = 800;

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The one-paragraph summary inside a profile's `focus` object, or "" when there is none. */
export function focusSummaryOf(focus: unknown): string {
  if (!isRecord(focus)) return "";
  const summary = focus.summary;
  return typeof summary === "string" ? summary.trim() : "";
}

export type FocusInput = { ok: true; value: string | null } | { ok: false; message: string };

/** Validate the focus field of the profile form. Empty means "no summary: use the description as written". */
export function cleanFocusSummary(raw: unknown): FocusInput {
  if (raw !== undefined && raw !== null && typeof raw !== "string") return { ok: false, message: "Write your focus as plain text." };
  const text = (raw ?? "").replace(/\r\n?/g, "\n");
  if (CONTROL.test(text)) return { ok: false, message: "Remove the unusual characters and try again." };
  const value = text.replace(/\s+/g, " ").trim();
  if (value.length > FOCUS_SUMMARY_MAX) return { ok: false, message: `Use ${FOCUS_SUMMARY_MAX.toLocaleString("en-US")} characters or fewer.` };
  return { ok: true, value: value === "" ? null : value };
}

/** The stored `focus` object with its summary replaced (or removed for null). Every other field is kept. */
export function withFocusSummary(existing: unknown, summary: string | null): { [key: string]: Json | undefined } {
  const base: { [key: string]: Json | undefined } = {};
  if (isRecord(existing)) {
    for (const [key, value] of Object.entries(existing)) {
      if (key !== "summary" && isJson(value)) base[key] = value;
    }
  }
  if (summary !== null) base.summary = summary;
  return base;
}

function isJson(value: unknown): value is Json {
  if (value === null) return true;
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") return true;
  if (Array.isArray(value)) return value.every(isJson);
  if (isRecord(value)) return Object.values(value).every((inner) => inner === undefined || isJson(inner));
  return false;
}

/**
 * What saving the profile does to the focus summary:
 * - "set": the customer wrote a different summary (or emptied it: value null);
 * - "reset": they changed their description but left the old summary alone; that summary was
 *   written from the old description, so it is removed and the new description is used as written;
 * - "keep": nothing to do.
 */
export function focusChange(input: {
  previousDescription: string | null;
  nextDescription: string | null;
  previousSummary: string;
  submittedSummary: string | null;
}): { action: "keep" } | { action: "set"; value: string | null } | { action: "reset" } {
  const previous = input.previousSummary.trim() === "" ? null : input.previousSummary.trim();
  if (input.submittedSummary !== previous) return { action: "set", value: input.submittedSummary };
  const describedDifferently = (input.previousDescription ?? "").trim() !== (input.nextDescription ?? "").trim();
  if (describedDifferently && previous !== null) return { action: "reset" };
  return { action: "keep" };
}

/* Profile: time zone ----------------------------------------------------------------------- */

export type TimeZoneGroup = { region: string; zones: { value: string; label: string }[] };

const REGION_NAMES: Record<string, string> = {
  Africa: "Africa",
  America: "Americas",
  Antarctica: "Antarctica",
  Arctic: "Arctic",
  Asia: "Asia",
  Atlantic: "Atlantic",
  Australia: "Australia",
  Europe: "Europe",
  Indian: "Indian Ocean",
  Pacific: "Pacific",
};

/** "America/Argentina/Buenos_Aires" → "Argentina – Buenos Aires". */
export function timeZoneLabel(zone: string): string {
  const parts = zone.split("/");
  const place = parts.length > 1 ? parts.slice(1) : parts;
  return place.map((part) => part.replace(/_/g, " ")).join(" – ");
}

/**
 * The time zones offered in the profile form, grouped by region. `available` is the runtime's list
 * (Intl.supportedValuesOf); `current` is kept even when the list does not name it.
 */
export function groupTimeZones(available: readonly string[], current: string | null): TimeZoneGroup[] {
  const zones = new Set(available.filter((zone) => zone !== "UTC" && /^[A-Za-z0-9_+:/-]{1,64}$/.test(zone)));
  if (current && current !== "UTC") zones.add(current);
  const groups = new Map<string, { value: string; label: string }[]>();
  for (const zone of zones) {
    const prefix = zone.includes("/") ? zone.split("/")[0] : "";
    const region = REGION_NAMES[prefix] ?? "Other";
    const list = groups.get(region) ?? [];
    list.push({ value: zone, label: zone.includes("/") ? timeZoneLabel(zone) : zone });
    groups.set(region, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === "Other" ? 1 : b === "Other" ? -1 : a.localeCompare(b)))
    .map(([region, list]) => ({ region, zones: list.sort((x, y) => x.label.localeCompare(y.label)) }));
}
