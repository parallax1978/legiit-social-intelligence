/**
 * A short fingerprint of what a conversation shows, apart from live progress lines. The page is
 * rendered with one; the polling endpoint returns the current one; when they differ (a report is
 * ready, an answer arrived, a draft finished) the page fetches a fresh render. Progress lines are
 * left out on purpose: they update in place on the client without a new render.
 *
 * Pure: the server page and the polling endpoint must compute it the same way.
 */
import type { DraftView, SessionView } from "@/lib/research/views";
import { isLiveStatus } from "./wording";

export function sessionSignature(view: Pick<SessionView, "messages" | "runs" | "busy">, drafts: readonly Pick<DraftView, "id" | "status">[]): string {
  const parts: string[] = [view.busy ? "busy" : "idle"];
  for (const m of view.messages) parts.push(`m${m.id.slice(0, 8)}${m.status[0]}${m.draft ? m.draft.status[0] : ""}`);
  for (const r of view.runs) parts.push(`r${r.id.slice(0, 8)}${isLiveStatus(r.status) ? "live" : r.status}`);
  for (const d of drafts) parts.push(`d${d.id.slice(0, 8)}${d.status[0]}`);
  return hash(parts.join("|"));
}

/** Whether the page has anything still being worked on, so it should keep checking. */
export function sessionActive(view: Pick<SessionView, "busy" | "runs">, drafts: readonly Pick<DraftView, "status">[]): boolean {
  return view.busy !== null || view.runs.some((r) => isLiveStatus(r.status)) || drafts.some((d) => d.status === "pending");
}

/** FNV-1a, 32 bits, as hex: short and stable. Not a security measure. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}-${text.length}`;
}
