/**
 * The one rule every operator-console function starts with: only an operator gets through, and
 * everyone else is told that the thing they asked for does not exist.
 *
 * Pure (a type import only), so it can be unit-tested and used anywhere on the server.
 */
import type { Actor } from "@/lib/auth/actor";
import { AppError } from "@/lib/errors";

/** Raised for anyone who is not an operator. Deliberately indistinguishable from "not found". */
export class AdminNotFoundError extends AppError {
  constructor() {
    super("Not found", { code: "not_found", retryable: false });
    this.name = "AdminNotFoundError";
  }
}

/** True for a signed-in operator whose email address is confirmed. */
export function isOperator(actor: Actor | null | undefined): actor is Actor {
  return Boolean(actor && actor.isAdmin && actor.emailVerified && actor.via === "session");
}

/**
 * Throws `AdminNotFoundError` unless `actor` is an operator. Operator access is never granted
 * through an API key, only through a browser session.
 */
export function assertOperator(actor: Actor | null | undefined): asserts actor is Actor {
  if (!isOperator(actor)) throw new AdminNotFoundError();
}

export function isAdminNotFound(err: unknown): err is AdminNotFoundError {
  return err instanceof AdminNotFoundError;
}
