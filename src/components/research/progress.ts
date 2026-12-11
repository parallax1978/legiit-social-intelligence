/**
 * Turns an investigation's progress lines into the timeline the customer reads.
 *
 * The engine upserts lines by stable key (`understand`, `library`, `search:<round>`,
 * `angle:<round>:<angle>`, `read:<round>`, `measure:<round>`, `verify:<round>`, `refine:<round>`,
 * `write`), in whatever order its steps happen to report. Here they are put in the order the work
 * happens, angle lines are gathered under their round, and — while research is live but between
 * reported steps — one line says what is happening now, so the page never looks stalled.
 *
 * Pure: shared by the server render and the polling client.
 */
import type { Step } from "@/components/ui/ProgressSteps";
import type { ProgressStep, RunPhase, RunStatus } from "@/lib/research/types";
import { isLiveStatus } from "./wording";

export type RoundAngles = { round: number; steps: Step[] };

export type Timeline = {
  steps: Step[];
  /** The search angles of each round, shown under the timeline. */
  angles: RoundAngles[];
  /** Whether the searches are happening right now (the angle list starts open). */
  searching: boolean;
};

export type TimelineInput = { status: RunStatus; phase: RunPhase; round: number; progress: readonly ProgressStep[] };

/** Position of each kind of line within its round. */
const ORDER: Record<string, number> = { refine: 0, search: 1, read: 2, measure: 3, verify: 4 };

type Parsed = { kind: string; round: number; angle: string | null };

function parseKey(key: string): Parsed {
  if (key === "understand") return { kind: "understand", round: 0, angle: null };
  if (key === "library") return { kind: "library", round: 0, angle: null };
  if (key === "write") return { kind: "write", round: Number.MAX_SAFE_INTEGER, angle: null };
  const parts = key.split(":");
  const round = Number.parseInt(parts[1] ?? "", 10);
  if (parts[0] === "angle" && Number.isFinite(round)) return { kind: "angle", round, angle: parts.slice(2).join(":") };
  if (parts[0] && parts[0] in ORDER && Number.isFinite(round)) return { kind: parts[0], round, angle: null };
  return { kind: "other", round: Number.MAX_SAFE_INTEGER - 1, angle: null };
}

function rank(p: Parsed): number {
  if (p.kind === "understand") return 0;
  if (p.kind === "library") return 1;
  return ORDER[p.kind] ?? 9;
}

function time(at: string): number {
  const t = Date.parse(at);
  return Number.isFinite(t) ? t : 0;
}

/** What a step that never finished means once the research has stopped. */
function settle(status: Step["status"], runStatus: RunStatus): Step["status"] {
  if (status !== "active") return status;
  if (runStatus === "failed") return "failed";
  if (runStatus === "cancelled") return "skipped";
  if (runStatus === "complete" || runStatus === "partial") return "done";
  return status;
}

/** The line to show while live research is between reported steps, or null. */
function phaseStep(phase: RunPhase, round: number, have: ReadonlySet<string>): Step | null {
  const r = Math.max(round, 1);
  switch (phase) {
    case "planning":
      return have.has("understand") ? null : { key: "understand", label: "Understanding your question", status: "active", detail: null };
    case "searching":
      return have.has(`search:${r}`) ? null : { key: `search:${r}`, label: "Searching X", status: "active", detail: null };
    case "evaluating":
      if (!have.has(`read:${r}`)) return { key: `read:${r}`, label: "Reading the posts we found to check they are on the subject", status: "active", detail: null };
      if (!have.has(`measure:${r}`)) return { key: `measure:${r}`, label: "Measuring performance", status: "active", detail: null };
      return null;
    case "verifying":
      return have.has(`verify:${r}`) ? null : { key: `verify:${r}`, label: "Comparing with each creator's usual results", status: "active", detail: null };
    case "refining":
      return have.has(`refine:${r + 1}`) ? null : { key: `refine:${r + 1}`, label: "Looking again with a different approach", status: "active", detail: null };
    case "writing":
      return have.has("write") ? null : { key: "write", label: "Writing your report", status: "active", detail: null };
    case "done":
      return null;
  }
}

export function buildTimeline(run: TimelineInput): Timeline {
  const live = isLiveStatus(run.status);
  const entries = run.progress.map((step, index) => ({ step, parsed: parseKey(step.key), index }));
  entries.sort((a, b) => a.parsed.round - b.parsed.round || rank(a.parsed) - rank(b.parsed) || time(a.step.at) - time(b.step.at) || a.index - b.index);

  const anglesByRound = new Map<number, Step[]>();
  const steps: Step[] = [];
  for (const { step, parsed } of entries) {
    const line: Step = { key: step.key, label: step.label, status: settle(step.status, run.status), detail: step.detail };
    if (parsed.kind === "angle") {
      const list = anglesByRound.get(parsed.round) ?? [];
      list.push(line);
      anglesByRound.set(parsed.round, list);
    } else {
      steps.push(line);
    }
  }

  // A round's header says how far its searches have got when the engine has not said it yet.
  for (const step of steps) {
    const parsed = parseKey(step.key);
    if (parsed.kind !== "search" || step.detail) continue;
    const angles = anglesByRound.get(parsed.round);
    if (!angles || angles.length === 0) continue;
    const finished = angles.filter((a) => a.status !== "active").length;
    step.detail = `${finished} of ${angles.length} searched`;
  }

  if (live && !steps.some((s) => s.status === "active")) {
    const extra = phaseStep(run.phase, run.round, new Set(steps.map((s) => s.key)));
    if (extra) {
      const parsed = parseKey(extra.key);
      const at = steps.findIndex((s) => {
        const p = parseKey(s.key);
        return p.round > parsed.round || (p.round === parsed.round && rank(p) > rank(parsed));
      });
      if (at === -1) steps.push(extra);
      else steps.splice(at, 0, extra);
    }
  }
  if (live && steps.length === 0) steps.push({ key: "understand", label: "Understanding your question", status: "active", detail: null });

  const angles = [...anglesByRound.entries()].sort((a, b) => a[0] - b[0]).map(([round, list]) => ({ round, steps: list }));
  return { steps, angles, searching: live && run.phase === "searching" };
}
