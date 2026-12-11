import type { CreatorReportStatus, GradeLetter } from "@/lib/creators/types";

/**
 * Customer-facing words for creator reports. Pure: safe in server and client components.
 */

export const REPORT_STATUS_LABEL: Record<CreatorReportStatus, string> = {
  queued: "Being prepared",
  running: "Being prepared",
  complete: "Ready",
  failed: "Couldn't finish",
};

export const REPORT_STATUS_TONE: Record<CreatorReportStatus, "neutral" | "accent" | "positive" | "danger"> = {
  queued: "accent",
  running: "accent",
  complete: "neutral",
  failed: "danger",
};

/** One short phrase per grade, so the letter is never the only thing that carries meaning. */
export const GRADE_WORDS: Record<GradeLetter, string> = {
  A: "Strong results for its size",
  B: "Good results, with room to grow",
  C: "Mixed results",
  D: "Ordinary results so far",
};

/** The steps a report goes through, in order, with the wording the data layer reports for each. */
export const REPORT_STAGES: readonly { key: string; label: string }[] = [
  { key: "queued", label: "Waiting to start" },
  { key: "collecting", label: "Reading the account's recent posts" },
  { key: "measuring", label: "Measuring how the posts performed" },
  { key: "writing", label: "Writing the assessment" },
];

/** "1 post", "3 posts". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** Posts per week with one decimal ("2.5"), or "—" when not measured. */
export function perWeek(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
}

/** A signed whole-number difference: "+1,204", "−36", "0". */
export function signed(value: number, format: (n: number) => string = (n) => Math.round(n).toLocaleString("en-US")): string {
  if (value === 0) return "0";
  return `${value > 0 ? "+" : "−"}${format(Math.abs(value))}`;
}
