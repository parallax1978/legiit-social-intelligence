/**
 * Waiting for stored work to finish (`wait_seconds`) by reading its stored state again every couple
 * of seconds. Nothing here blocks a worker or holds a database connection between reads; the work
 * itself runs in the job queue.
 *
 * Pure: the clock and the sleep are injected (tests drive them; the server passes the real ones).
 */

export type Clock = () => number;
export type Sleep = (ms: number) => Promise<void>;

export const realClock: Clock = () => Date.now();
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Time between two reads of the stored state. */
export const POLL_INTERVAL_MS = 2_000;

export type PollOptions = {
  /** Longest the caller is willing to wait, from now. 0 reads once. */
  waitMs: number;
  /** Absolute deadline (clock time) that no wait may pass, shared by a whole HTTP request. */
  deadline?: number;
  intervalMs?: number;
  clock?: Clock;
  sleep?: Sleep;
};

/**
 * Read `read()` until `done(value)` holds or the wait is over, and return the last value read.
 * The first read is immediate. Null (the thing does not exist) ends the wait at once.
 */
export async function pollUntil<T>(read: () => Promise<T | null>, done: (value: T) => boolean, opts: PollOptions): Promise<T | null> {
  const clock = opts.clock ?? realClock;
  const sleep = opts.sleep ?? realSleep;
  const interval = Math.max(50, opts.intervalMs ?? POLL_INTERVAL_MS);
  const start = clock();
  const ownEnd = start + Math.max(0, opts.waitMs);
  const end = opts.deadline === undefined ? ownEnd : Math.min(ownEnd, opts.deadline);

  let value = await read();
  while (value !== null && !done(value)) {
    const left = end - clock();
    if (left <= 0) break;
    await sleep(Math.min(interval, left));
    value = await read();
  }
  return value;
}
