/**
 * Error vocabulary shared by every server module.
 *
 * The job worker decides whether to retry from `retryable`:
 *   - RetryableError / retryable ProviderError → retried with backoff, up to the job's max attempts
 *   - FatalError / fatal ProviderError         → failed immediately, never retried
 *   - anything else (a bug, a dropped connection) → treated as retryable
 *
 * Pure: no I/O, safe to import anywhere.
 */

export class AppError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(message: string, opts: { code?: string; retryable?: boolean; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "AppError";
    this.code = opts.code ?? "error";
    this.retryable = opts.retryable ?? false;
  }
}

/** Worth trying again later (rate limit, overload, timeout, lost connection). */
export class RetryableError extends AppError {
  /** Suggested wait before the next attempt. */
  readonly delaySeconds: number | null;

  constructor(message: string, opts: { code?: string; delaySeconds?: number; cause?: unknown } = {}) {
    super(message, { code: opts.code ?? "retryable", retryable: true, cause: opts.cause });
    this.name = "RetryableError";
    this.delaySeconds = opts.delaySeconds ?? null;
  }
}

/** Will never succeed by repeating it (invalid request, missing record, rejected key, exhausted credits). */
export class FatalError extends AppError {
  constructor(message: string, opts: { code?: string; cause?: unknown } = {}) {
    super(message, { code: opts.code ?? "fatal", retryable: false, cause: opts.cause });
    this.name = "FatalError";
  }
}

export type ProviderErrorKind =
  | "not_configured" // no API key on this deployment
  | "auth" // key rejected
  | "billing" // credits exhausted / spending limit reached
  | "invalid_request" // the provider rejected the request itself
  | "model_unavailable"
  | "rate_limited"
  | "overloaded"
  | "server"
  | "timeout"
  | "network"
  | "incomplete" // the response ended early or was cut off
  | "parse" // the response could not be read as the requested structure
  | "aborted"; // cancelled by us (job deadline)

const RETRYABLE_PROVIDER_KINDS: ReadonlySet<ProviderErrorKind> = new Set([
  "rate_limited",
  "overloaded",
  "server",
  "timeout",
  "network",
  "incomplete",
  "parse",
  "aborted",
]);

/** A failed call to the AI provider. */
export class ProviderError extends AppError {
  readonly kind: ProviderErrorKind;
  readonly status: number | null;
  /** provider_calls.id of the ledger row that recorded this failure, when one was written. */
  callId: string | null;
  readonly retryAfterSeconds: number | null;

  constructor(
    kind: ProviderErrorKind,
    message: string,
    opts: { status?: number | null; callId?: string | null; retryAfterSeconds?: number | null; cause?: unknown } = {},
  ) {
    super(message, { code: `provider_${kind}`, retryable: RETRYABLE_PROVIDER_KINDS.has(kind), cause: opts.cause });
    this.name = "ProviderError";
    this.kind = kind;
    this.status = opts.status ?? null;
    this.callId = opts.callId ?? null;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
  }

  /** The provider account is out of credit or over its spending limit. Paid background work must pause. */
  get isBilling(): boolean {
    return this.kind === "billing";
  }
}

export function isRetryable(err: unknown): boolean {
  if (err instanceof AppError) return err.retryable;
  return true;
}

/** A short, log-safe description of any thrown value. */
export function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`.slice(0, 2000);
  try {
    return String(err).slice(0, 2000);
  } catch {
    return "Unknown error";
  }
}
