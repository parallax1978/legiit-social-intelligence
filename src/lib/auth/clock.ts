/**
 * The one place the account screens read the wall clock. Pages read it once, after `await io()`
 * (docs/notes/NEXT_CONVENTIONS.md, fact 3), and hand it down as `now`.
 *
 * Pure apart from reading the clock.
 */
export function requestTime(): Date {
  return new Date();
}
