"use server";

import { headers } from "next/headers";
import { getActor } from "@/lib/auth/actor";
import type { FormState } from "@/lib/auth/form-state";
import { emailPreferencesFormSchema, saveEmailPreferences } from "@/lib/email/preferences";
import { verifyUnsubscribeToken } from "@/lib/email/unsubscribe";
import { AUTH_LIMITS, buckets, clientIp, takeLimit } from "@/lib/limits/rate";

/**
 * Saves the email preferences form. Whose preferences change comes from the signed unsubscribe
 * token in the form (the link in an email) or, without one, from the signed-in session; never from
 * anything else in the form. Requests with a token that is not valid count against the visitor's
 * address, like the one-click unsubscribe endpoint.
 */

const NOT_VALID = "This link is not valid any more. Sign in to manage your emails.";

function readToken(value: FormDataEntryValue | null): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

async function ownerFromToken(token: string): Promise<{ userId: string } | { error: FormState }> {
  let claim: ReturnType<typeof verifyUnsubscribeToken> = null;
  try {
    claim = verifyUnsubscribeToken(token);
  } catch {
    claim = null;
  }
  if (claim) return { userId: claim.userId };
  try {
    const limit = await takeLimit(buckets.unsubscribeInvalidIp(clientIp(await headers())), AUTH_LIMITS.unsubscribeInvalidPerIp);
    if (!limit.allowed) return { error: { status: "error", code: "rate_limited", message: "Too many attempts. Please try again in a few minutes." } };
  } catch {
    return { error: { status: "error", code: "busy", message: "We're busy, please try again in a minute." } };
  }
  return { error: { status: "error", code: "invalid_link", message: NOT_VALID } };
}

const FIELDS = ["researchComplete", "digest", "contentAlerts", "productUpdates", "unsubscribedAll"] as const;

/** What was submitted, so the form keeps showing it after saving (React resets forms to their defaults). */
function submittedValues(formData: FormData): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of FIELDS) {
    const value = formData.get(name);
    values[name] = typeof value === "string" ? value.slice(0, 16) : "";
  }
  return values;
}

export async function saveEmailPreferencesAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const values = submittedValues(formData);
  const token = readToken(formData.get("token"));
  let userId: string;
  if (token) {
    const owner = await ownerFromToken(token);
    if ("error" in owner) return { ...owner.error, values };
    userId = owner.userId;
  } else {
    const actor = await getActor();
    if (!actor) return { status: "error", code: "not_signed_in", message: "Please sign in to manage your emails.", values };
    userId = actor.userId;
  }

  const parsed = emailPreferencesFormSchema.safeParse(values);
  if (!parsed.success) return { status: "error", code: "invalid", message: "Please choose from the options shown.", values };

  const saved = await saveEmailPreferences(userId, parsed.data);
  if (saved === "no_account") return { status: "error", code: "no_account", message: "There is no account for this link any more, so we will not email it.", values };
  if (saved === "failed") return { status: "error", code: "unavailable", message: "We could not save that just now. Please try again in a moment.", values };
  const message = parsed.data.unsubscribedAll ? "Saved. We will only send emails about your account, such as password emails." : "Saved.";
  return { status: "success", message, values };
}
