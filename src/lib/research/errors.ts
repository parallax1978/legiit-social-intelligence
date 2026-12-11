/**
 * Errors a customer can cause or needs to hear about when starting or steering research.
 * `message` is always safe to show as written.
 *
 * Pure: no I/O.
 */
export type ResearchErrorCode =
  | "invalid_input" // the question is empty, too long, or the post link is not an X post
  | "not_verified" // the email address has not been confirmed yet
  | "paused" // the operator has paused new research
  | "allowance_reached" // today's allowance is used up
  | "too_many_running" // the customer already has the maximum number of investigations in progress
  | "not_found" // the conversation, investigation or draft does not exist for this customer
  | "not_ready" // the thing asked for is still being prepared
  | "unavailable"; // research cannot run right now (for example the provider is not configured)

const HTTP_STATUS: Record<ResearchErrorCode, number> = {
  invalid_input: 400,
  not_verified: 403,
  paused: 503,
  allowance_reached: 429,
  too_many_running: 429,
  not_found: 404,
  not_ready: 409,
  unavailable: 503,
};

export class ResearchError extends Error {
  readonly code: ResearchErrorCode;
  /** Matching HTTP status for the REST API and MCP. */
  readonly status: number;

  constructor(code: ResearchErrorCode, message: string) {
    super(message);
    this.name = "ResearchError";
    this.code = code;
    this.status = HTTP_STATUS[code];
  }
}

export function isResearchError(err: unknown): err is ResearchError {
  return err instanceof ResearchError;
}
