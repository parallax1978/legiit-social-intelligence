import "server-only";
import type { FormState } from "@/lib/auth/form-state";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { isResearchError } from "@/lib/research/errors";

/**
 * Small helpers shared by the server actions of the creator, rankings, saved and watchlist pages.
 * Every action resolves the Actor itself and lets the data layer enforce ownership; these helpers
 * only read form fields and turn failures into a sentence the customer can act on.
 */

/** A text field of a submitted form, trimmed ("" when missing or not text). */
export function field(formData: FormData, name: string, max = 2000): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Shown when something unexpected failed: no internal detail, one next step. */
export const UNEXPECTED_FAILURE = "That didn't work just now. Please try again in a minute.";

/**
 * The form state for a failed action. Errors the data layer raised for the customer are shown as
 * written; anything else is recorded for the operator and replaced by a plain sentence.
 */
export async function failure(err: unknown, area: string, what: string, values?: Record<string, string>): Promise<FormState> {
  if (isResearchError(err)) return { status: "error", message: err.message, code: err.code, values };
  await logEvent("error", area, `A customer action failed: ${what}`, { error: describeError(err) }, "page_action_failed");
  return { status: "error", message: UNEXPECTED_FAILURE, values };
}
