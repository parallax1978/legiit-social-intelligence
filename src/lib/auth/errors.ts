/**
 * Errors of the accounts layer that cross an HTTP boundary.
 *
 * Pure: no I/O, safe to import anywhere.
 */

/** Machine-readable codes used by the REST API and the MCP server (docs/INTERFACES.md). */
export type ApiErrorCode =
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "allowance_reached"
  | "not_found"
  | "invalid_request"
  | "conflict"
  | "unavailable"
  | (string & {});

/**
 * A failure that an API route answers with `{ error: { code, message } }` and `status`.
 * `message` is written for the customer: plain English, no internals, never a secret.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  /** Seconds until the caller may try again (sent as `Retry-After`). */
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: ApiErrorCode, message: string, opts: { retryAfterSeconds?: number; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (opts.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = Math.max(1, Math.ceil(opts.retryAfterSeconds));
    }
  }

  /** The response body documented in docs/INTERFACES.md. */
  toBody(): { error: { code: string; message: string } } {
    return { error: { code: this.code, message: this.message } };
  }

  static unauthorized(message = "A valid API key is required. Send it as “Authorization: Bearer <key>”."): ApiError {
    return new ApiError(401, "unauthorized", message);
  }

  static forbidden(message = "This API key is not allowed to do that."): ApiError {
    return new ApiError(403, "forbidden", message);
  }

  static rateLimited(retryAfterSeconds: number, message = "Too many requests. Please slow down and try again shortly."): ApiError {
    return new ApiError(429, "rate_limited", message, { retryAfterSeconds });
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError;
}
