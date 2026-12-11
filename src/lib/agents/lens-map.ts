/**
 * The research lenses: which kinds of searching each one asks a topic sweep to do, and which
 * kinds of findings it writes. One place, so the planner, the sweep and the dashboard agree.
 *
 * Pure: safe to import anywhere.
 */
import type { FindingKind } from "@/lib/feed/types";
import type { AngleIntent } from "@/lib/research/types";
import type { LensKey } from "@/lib/xai/types";

export const LENS_KEYS = ["standouts", "momentum", "voices", "debates", "creators", "patterns", "opportunities"] as const satisfies readonly LensKey[];

export function isLensKey(value: unknown): value is LensKey {
  return typeof value === "string" && (LENS_KEYS as readonly string[]).includes(value);
}

/** Search angles a lens adds to a sweep. Lenses with none only study what the library already holds. */
export const LENS_INTENTS: Record<LensKey, readonly AngleIntent[]> = {
  standouts: ["top_content", "lesser_known"],
  momentum: ["rising_content", "adjacent"],
  voices: ["audience_voice"],
  debates: ["debate"],
  creators: ["creators"],
  patterns: [],
  opportunities: [],
};

export const LENS_FINDING_KINDS: Record<LensKey, readonly FindingKind[]> = {
  standouts: ["standout_post"],
  momentum: ["emerging_topic", "trend"],
  voices: ["audience_voice"],
  debates: ["debate"],
  creators: ["creator_to_watch"],
  patterns: ["pattern"],
  opportunities: ["opportunity"],
};

/**
 * Lenses that build on what the others wrote in the same sweep. They run after every other lens
 * of the sweep has finished.
 */
export const LATE_LENSES: readonly LensKey[] = ["opportunities"];

/** How far back each lens reads the topic's library (days). */
export const LENS_WINDOW_DAYS: Record<LensKey, number> = {
  standouts: 7,
  momentum: 5,
  voices: 14,
  debates: 7,
  creators: 30,
  patterns: 30,
  opportunities: 10,
};

/** Keep only real lens keys, in their canonical order, without repeats. */
export function normaliseLenses(lenses: readonly unknown[]): LensKey[] {
  const wanted = new Set(lenses.filter(isLensKey));
  return LENS_KEYS.filter((key) => wanted.has(key));
}

/**
 * What a sweep for these lenses asks the planner to cover: one search angle per intent, each
 * tagged with the lens it serves (the first lens that asks for an intent owns it).
 */
export function missionIntents(lenses: readonly unknown[]): { intents: AngleIntent[]; lensByIntent: Partial<Record<AngleIntent, LensKey>> } {
  const intents: AngleIntent[] = [];
  const lensByIntent: Partial<Record<AngleIntent, LensKey>> = {};
  for (const lens of normaliseLenses(lenses)) {
    for (const intent of LENS_INTENTS[lens]) {
      if (lensByIntent[intent]) continue;
      lensByIntent[intent] = lens;
      intents.push(intent);
    }
  }
  return { intents, lensByIntent };
}

/** The order in which a sweep's lenses analyse: everything first, the late lenses last. */
export function analysisOrder(lenses: readonly unknown[]): { first: LensKey[]; late: LensKey[] } {
  const all = normaliseLenses(lenses);
  return { first: all.filter((l) => !LATE_LENSES.includes(l)), late: all.filter((l) => LATE_LENSES.includes(l)) };
}
