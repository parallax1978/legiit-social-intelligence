import "server-only";
import { z } from "zod";
import { logEvent } from "@/lib/events";
import { svc } from "@/lib/supabase/service";

/**
 * Which optional emails a customer receives. Account emails (confirmation, password, deletion)
 * are always sent and are not listed here.
 *
 * Read and written with the service client for exactly one customer: the one named by a verified
 * unsubscribe token, or the signed-in customer. Callers decide which; nothing here trusts a form
 * for identity.
 */

export const DIGEST_CHOICES = ["off", "daily", "weekly"] as const;
export type DigestChoice = (typeof DIGEST_CHOICES)[number];

export type EmailPreferences = {
  researchComplete: boolean;
  digest: DigestChoice;
  contentAlerts: boolean;
  productUpdates: boolean;
  unsubscribedAll: boolean;
};

/** What a customer who never changed anything receives (the table's defaults). */
export const DEFAULT_EMAIL_PREFERENCES: EmailPreferences = {
  researchComplete: true,
  digest: "off",
  contentAlerts: false,
  productUpdates: false,
  unsubscribedAll: false,
};

const checkbox = z
  .union([z.literal("on"), z.literal("true"), z.literal(""), z.null(), z.undefined()])
  .transform((value) => value === "on" || value === "true");

/** The preferences form: checkboxes are "on" when ticked and absent otherwise. */
export const emailPreferencesFormSchema = z.object({
  researchComplete: checkbox,
  digest: z.enum(DIGEST_CHOICES, { error: "Choose how often to get the summary." }),
  contentAlerts: checkbox,
  productUpdates: checkbox,
  unsubscribedAll: checkbox,
});

function isDigest(value: unknown): value is DigestChoice {
  return typeof value === "string" && (DIGEST_CHOICES as readonly string[]).includes(value);
}

/** The customer's preferences, or the defaults when none were saved. Throws when they cannot be read. */
export async function readEmailPreferences(userId: string): Promise<EmailPreferences> {
  const { data, error } = await svc()
    .from("email_preferences")
    .select("research_complete, digest, content_alerts, product_updates, unsubscribed_all")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`read email preferences: ${error.message}`);
  if (!data) return DEFAULT_EMAIL_PREFERENCES;
  return {
    researchComplete: data.research_complete,
    digest: isDigest(data.digest) ? data.digest : "off",
    contentAlerts: data.content_alerts,
    productUpdates: data.product_updates,
    unsubscribedAll: data.unsubscribed_all,
  };
}

/** "saved", "no_account" (the account no longer exists) or "failed". */
export type SavePreferencesResult = "saved" | "no_account" | "failed";

export async function saveEmailPreferences(userId: string, prefs: EmailPreferences): Promise<SavePreferencesResult> {
  const { error } = await svc()
    .from("email_preferences")
    .upsert(
      {
        user_id: userId,
        research_complete: prefs.researchComplete,
        digest: prefs.digest,
        content_alerts: prefs.contentAlerts,
        product_updates: prefs.productUpdates,
        unsubscribed_all: prefs.unsubscribedAll,
      },
      { onConflict: "user_id" },
    );
  if (!error) return "saved";
  if (error.code === "23503") return "no_account";
  await logEvent("error", "email", "Could not save email preferences", { error: error.message }, "email_preferences_failed");
  return "failed";
}
