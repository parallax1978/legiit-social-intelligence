/**
 * The one place the console reads the wall clock. Pages and actions take the time once, here,
 * and hand it down as `now`; nothing deeper reads the clock itself.
 *
 * Pure apart from reading the clock.
 */
export function currentTime(): Date {
  return new Date();
}
