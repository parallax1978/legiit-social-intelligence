/**
 * Clock reads for the creator pages, kept out of component bodies (react-hooks/purity). Server
 * components call these only after the request's session has been read, so the value belongs to
 * the request (docs/notes/NEXT_CONVENTIONS.md, section 3h).
 */

/** The current time. */
export function currentTime(): Date {
  return new Date();
}

/** When a report finished `hours` ago stops counting as fresh, or null when it never finished. */
export function freshUntil(completedAt: string | null, hours: number): Date | null {
  if (!completedAt) return null;
  const at = Date.parse(completedAt);
  return Number.isFinite(at) ? new Date(at + hours * 3_600_000) : null;
}
