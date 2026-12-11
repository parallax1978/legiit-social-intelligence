/**
 * Search angles as the engine runs them: the planner's (or strategist's) proposals made safe in code.
 *
 * A model proposes angles; nothing it writes is trusted as-is. Every angle is validated, its queries
 * and handles are cleaned, its dates are clamped into a window the search tool accepts, it gets a
 * key that is unique within the run, and an angle that repeats a search already made is dropped.
 *
 * Pure: no I/O, no clock (today is passed in).
 */
import type { SearchFingerprintInput } from "@/lib/corpus/searches";
import { canonicalPostUrl, parsePostUrl } from "@/lib/intel/snowflake";
import { AngleIntentSchema, AngleSchema, type Angle, type AngleIntent } from "@/lib/research/types";

/** The search tool cannot look further back than this. */
export const MAX_LOOKBACK_DAYS = 90;
export const MAX_QUERY_CHARS = 160;
export const MAX_QUERIES = 3;
export const MAX_HANDLES = 20;
const MAX_PURPOSE = 160;
const MAX_INSTRUCTIONS = 1200;
const KEY_SLUG_MAX = 32;

const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HANDLE_RE = /^[a-z0-9_]{1,15}$/;

export type SanitizeOptions = {
  /** Today (UTC), YYYY-MM-DD. */
  today: string;
  /** The brief's look-back window; the default date range of an angle that names none. */
  windowDays: number;
  /** How many angles may survive. */
  maxAngles: number;
  /**
   * The customer's own question. An angle may restrict itself to accounts only when the question
   * names them. Null for background research: no account is ever assumed there.
   */
  question: string | null;
  /** Background research: which lens each intent serves (copied into Angle.lens). Null otherwise. */
  lensByIntent: Partial<Record<AngleIntent, string>> | null;
  /** The identity of a search (see fingerprintSearch). Injected so this module stays pure. */
  fingerprint: (angle: Angle) => string;
  /** Keys already used by this run (earlier rounds). */
  takenKeys?: Iterable<string>;
  /** Fingerprints of searches this run already made or planned. */
  takenFingerprints?: Iterable<string>;
};

export type PlannedAngle = { angle: Angle; fingerprint: string };

/** YYYY-MM-DD of a moment (UTC). */
export function dayOf(moment: Date): string {
  return moment.toISOString().slice(0, 10);
}

/** 00:00 UTC of a YYYY-MM-DD day, or null when it is not a real calendar day. */
export function dayStart(day: string): Date | null {
  if (!DAY_RE.test(day)) return null;
  const time = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  return dayOf(date) === day ? date : null;
}

/** The day `days` after `day` (negative = before). `day` must be a valid YYYY-MM-DD. */
export function addDays(day: string, days: number): string {
  const start = dayStart(day);
  if (!start) throw new Error(`Not a calendar day: ${day}`);
  return dayOf(new Date(start.getTime() + Math.round(days) * DAY_MS));
}

/** One line of text: whitespace collapsed, trimmed, cut to `max` characters. */
export function oneLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max).trim() : text;
}

/** Queries as they are sent: one line each, at most 160 characters, no repeats, at most 3. */
export function cleanQueries(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const query = oneLine(value, MAX_QUERY_CHARS);
    if (!query) continue;
    const key = query.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(query);
    if (out.length >= MAX_QUERIES) break;
  }
  return out;
}

/** Handles as the search tool takes them: lower-case, no "@", valid X handles, no repeats, at most 20. */
export function cleanHandles(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const handle = value.trim().replace(/^@+/, "").toLowerCase();
    if (!HANDLE_RE.test(handle) || out.includes(handle)) continue;
    out.push(handle);
    if (out.length >= MAX_HANDLES) break;
  }
  return out;
}

/** The first link to an X post in a text, in canonical form, or null. */
export function findPostUrl(text: string): string | null {
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^[<("'[]+|[>)"'\].,;:!?]+$/g, "");
    if (!token) continue;
    const candidate = /^https?:\/\//i.test(token) ? token : /^(www\.|mobile\.|m\.)?(x|twitter)\.com\//i.test(token) ? `https://${token}` : null;
    if (!candidate) continue;
    const parsed = parsePostUrl(candidate);
    if (parsed) return canonicalPostUrl(parsed.handle, parsed.id);
  }
  return null;
}

/** True when the text names this handle as a whole word (with or without "@", or inside a post link). */
export function namesHandle(text: string, handle: string): boolean {
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9_])@?${escaped}([^a-z0-9_]|$)`, "i").test(text);
}

/**
 * The date range of an angle, clamped into [today − 90 days, today], from ≤ to.
 * Missing or invalid dates fall back to the brief's window ending today.
 */
export function clampDates(fromDate: unknown, toDate: unknown, opts: { today: string; windowDays: number }): { from: string; to: string } {
  const earliest = addDays(opts.today, -MAX_LOOKBACK_DAYS);
  const windowDays = Number.isFinite(opts.windowDays) ? Math.min(Math.max(Math.round(opts.windowDays), 1), MAX_LOOKBACK_DAYS) : MAX_LOOKBACK_DAYS;
  const clamp = (day: string) => (day < earliest ? earliest : day > opts.today ? opts.today : day);
  const valid = (value: unknown): string | null => (typeof value === "string" && dayStart(value) ? value : null);
  let from = clamp(valid(fromDate) ?? addDays(opts.today, -windowDays));
  let to = clamp(valid(toDate) ?? opts.today);
  if (from > to) [from, to] = [to, from];
  return { from, to };
}

/** A key slug from an angle's purpose: lower-case letters, digits and hyphens. */
export function keySlug(purpose: string, fallback: string): string {
  const slug = purpose
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, KEY_SLUG_MAX)
    .replace(/-+$/, "");
  if (slug.length >= 1) return slug;
  return fallback.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "angle";
}

/** What makes two searches "the same search" for the reuse ledger (see fingerprintSearch). */
export function angleSearchSpec(angle: Pick<Angle, "intent" | "queries" | "from_date" | "to_date" | "allow_handles" | "exclude_handles">, topicId: string | null): SearchFingerprintInput {
  return {
    kind: "discovery",
    topicId,
    intent: angle.intent,
    queries: angle.queries,
    fromDate: angle.from_date,
    toDate: angle.to_date,
    // Restrictions and exclusions both change what comes back; exclusions are marked so the two never collide.
    handles: angle.allow_handles.length > 0 ? angle.allow_handles : angle.exclude_handles.map((handle) => `-${handle}`),
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Clean the proposed angles and keep at most `maxAngles` distinct ones, in the order proposed.
 * Dropped: anything that is not an angle, an unknown intent, no purpose or instructions, no usable
 * query, and a search identical to one already kept or already made by the run.
 */
export function sanitizeAngles(proposed: readonly unknown[], opts: SanitizeOptions): PlannedAngle[] {
  const max = Number.isFinite(opts.maxAngles) ? Math.max(Math.floor(opts.maxAngles), 0) : 0;
  const usedKeys = new Set(opts.takenKeys ?? []);
  const usedPrints = new Set(opts.takenFingerprints ?? []);
  const out: PlannedAngle[] = [];
  let position = 0;

  for (const item of proposed) {
    if (out.length >= max) break;
    const raw = record(item);
    if (!raw) continue;
    const intent = AngleIntentSchema.safeParse(raw.intent);
    if (!intent.success) continue;
    const purpose = oneLine(raw.purpose, MAX_PURPOSE);
    const instructions = typeof raw.instructions === "string" ? raw.instructions.trim().slice(0, MAX_INSTRUCTIONS).trim() : "";
    const queries = cleanQueries(raw.queries);
    if (!purpose || !instructions || queries.length === 0) continue;

    const question = opts.question;
    const allow = cleanHandles(raw.allow_handles).filter((handle) => question !== null && namesHandle(question, handle));
    const exclude = allow.length > 0 ? [] : cleanHandles(raw.exclude_handles);
    const dates = clampDates(raw.from_date, raw.to_date, { today: opts.today, windowDays: opts.windowDays });
    const lens = opts.lensByIntent ? (opts.lensByIntent[intent.data] ?? null) : null;

    position += 1;
    const slug = keySlug(purpose, intent.data);
    let key = `${slug}-${position}`;
    for (let n = 2; usedKeys.has(key); n++) key = `${slug}-${position}-${n}`;

    const parsed = AngleSchema.safeParse({
      key,
      purpose,
      intent: intent.data,
      instructions,
      queries,
      from_date: dates.from,
      to_date: dates.to,
      allow_handles: allow,
      exclude_handles: exclude,
      lens,
    });
    if (!parsed.success) continue;
    const fingerprint = opts.fingerprint(parsed.data);
    if (usedPrints.has(fingerprint)) continue;
    usedPrints.add(fingerprint);
    usedKeys.add(key);
    out.push({ angle: parsed.data, fingerprint });
  }
  return out;
}
