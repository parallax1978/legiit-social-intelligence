"use server";

import { headers } from "next/headers";
import { z } from "zod";
import type { FormState } from "@/lib/auth/form-state";
import { describeError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { clientIp } from "@/lib/limits/rate";
import { REMOVAL_LIMITS, parseRemovalReference, submitRemovalRequest, type RemovalKind } from "@/lib/removals";
import { isResearchError } from "@/lib/research/errors";

/**
 * The public removal request form. Anyone may ask; the removals layer validates the request,
 * applies the per-network daily limit and stores it. The request id is never shown: it would only
 * tell a visitor whether someone else had already asked for the same thing.
 */

const EmailSchema = z.email();

function text(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value : "";
}

/** Which field an "invalid_input" answer is about, checked in the order the removals layer checks them. */
function invalidField(kind: RemovalKind, reference: string, email: string, now: Date): "reference" | "email" | "reason" {
  if (!parseRemovalReference(kind, reference, now)) return "reference";
  const trimmed = email.trim();
  if (trimmed !== "" && (trimmed.length > REMOVAL_LIMITS.emailMax || !EmailSchema.safeParse(trimmed).success)) return "email";
  return "reason";
}

export async function requestRemovalAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const rawKind = text(formData.get("kind"));
  const kind: RemovalKind | null = rawKind === "post" || rawKind === "creator" ? rawKind : null;
  const reference = text(formData.get("reference"));
  const email = text(formData.get("email"));
  const reason = text(formData.get("reason"));
  // Put the answers back as typed (bounded, so a huge submission is not echoed back).
  const values = {
    kind: kind ?? "",
    reference: reference.slice(0, REMOVAL_LIMITS.referenceMax),
    email: email.slice(0, REMOVAL_LIMITS.emailMax),
    reason: reason.slice(0, REMOVAL_LIMITS.reasonMax + 200),
  };

  if (!kind) {
    return { status: "error", message: "Choose whether this is about a post or an account.", fieldErrors: { kind: "Choose a post or an account." }, values };
  }

  const now = new Date();
  try {
    await submitRemovalRequest({ kind, reference, email: email.trim() === "" ? null : email, reason: reason.trim() === "" ? null : reason }, { ip: clientIp(await headers()), now });
  } catch (err) {
    if (isResearchError(err) && err.code === "invalid_input") {
      const field = invalidField(kind, reference, email, now);
      return { status: "error", message: "Please check the highlighted answer.", fieldErrors: { [field]: err.message }, values };
    }
    if (isResearchError(err) && err.code === "allowance_reached") {
      return { status: "error", message: err.message, code: "rate_limited", values };
    }
    console.error("[public-site] removal request failed", describeError(err));
    await logEvent("error", "public-site", "A removal request could not be stored", { error: describeError(err) }, "removal_request_failed");
    return { status: "error", message: "We could not send your request just now. Please try again in a few minutes.", values };
  }

  return {
    status: "success",
    message:
      kind === "post"
        ? "Thank you. We have your request about this post, and we will review it."
        : "Thank you. We have your request about this account, and we will review it.",
    values: { kind },
  };
}
