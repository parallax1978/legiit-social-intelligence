import "server-only";
import { describeError } from "@/lib/errors";
import { logEvent, type JsonObject } from "@/lib/events";
import { svc } from "@/lib/supabase/service";
import { UNSUBSCRIBE_URL_PLACEHOLDER, cleanLine, escapeHtml } from "./layout";
import { deliver } from "./transport";
import { unsubscribeUrl, type UnsubscribeCategory } from "./unsubscribe";

/**
 * The single way the application sends email.
 *
 * - Essential email (confirmation, password, account deletion) is always sent.
 * - Everything else is sent only when the customer's preferences allow it, and always carries a
 *   signed one-click unsubscribe link plus the List-Unsubscribe headers mail providers expect.
 * - Every attempt is recorded in intel.email_log (never the body).
 */

export type SendEmailInput = {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** What this email is, for the log: "confirm_email", "reset_password", "digest", … */
  kind: string;
  /** The account this email belongs to, when there is one. */
  userId?: string | null;
  /** True for email about the account itself. False for digests, alerts, research-complete and product updates. */
  essential: boolean;
  /** A stable key for "this exact email": a second send with the same key is skipped. */
  dedupeKey?: string;
  /** Required when `essential` is false: whose preferences apply, and which kind of email this is. */
  unsubscribe?: { userId: string; category: UnsubscribeCategory };
  /** Keep the recipient's address out of the log (used after an account is deleted). */
  redactRecipient?: boolean;
};

export type SendEmailResult =
  | { status: "sent"; messageId: string | null }
  | { status: "skipped"; reason: "preferences" | "duplicate" | "no_transport" | "invalid" }
  | { status: "failed"; error: string };

const EMAIL_SHAPE = /^[^\s@<>,;:"']+@[^\s@<>,;:"']+\.[^\s@<>,;:"']+$/;

type PreferenceRow = { research_complete: boolean; digest: string; content_alerts: boolean; product_updates: boolean; unsubscribed_all: boolean };

/** What applies before the customer has saved any preference (the column defaults). */
const DEFAULT_PREFERENCES: PreferenceRow = { research_complete: true, digest: "off", content_alerts: false, product_updates: false, unsubscribed_all: false };

function allows(preferences: PreferenceRow, category: UnsubscribeCategory): boolean {
  if (preferences.unsubscribed_all) return false;
  switch (category) {
    case "research_complete":
      return preferences.research_complete;
    case "digest":
      return preferences.digest !== "off";
    case "content_alerts":
      return preferences.content_alerts;
    case "product_updates":
      return preferences.product_updates;
    case "all":
      return true;
  }
}

async function record(
  input: SendEmailInput,
  to: string,
  subject: string,
  outcome: { status: "sent" | "failed" | "skipped"; messageId?: string | null; error?: string | null; meta: Record<string, string | boolean | null> },
): Promise<void> {
  try {
    const row = {
      user_id: input.userId ?? input.unsubscribe?.userId ?? null,
      to_email: input.redactRecipient ? "(removed)" : to,
      kind: cleanLine(input.kind, 60) || "email",
      subject,
      provider_message_id: outcome.messageId ?? null,
      status: outcome.status,
      error: outcome.error ? outcome.error.slice(0, 500) : null,
      meta: outcome.meta satisfies JsonObject,
    };
    const { error } = await svc().from("email_log").insert(row);
    // The account was deleted in the meantime: keep the record, but neither the link to the
    // account nor the address may outlive it.
    if (error?.code === "23503") await svc().from("email_log").insert({ ...row, user_id: null, to_email: "(removed)" });
    else if (error) console.error(`[email] could not record a ${outcome.status} email of kind ${row.kind}: ${error.message}`);
  } catch (err) {
    console.error("[email] could not record an email", describeError(err));
  }
}

async function alreadySent(input: SendEmailInput, kind: string, dedupeKey: string): Promise<boolean> {
  let query = svc().from("email_log").select("id").eq("kind", kind).eq("status", "sent").eq("meta->>dedupe_key", dedupeKey).limit(1);
  const userId = input.userId ?? input.unsubscribe?.userId ?? null;
  if (userId) query = query.eq("user_id", userId);
  const { data, error } = await query;
  if (error) return false;
  return (data ?? []).length > 0;
}

export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const to = String(input.to ?? "").trim();
  const subject = cleanLine(input.subject, 200);
  const kind = cleanLine(input.kind, 60) || "email";
  const meta: Record<string, string | boolean | null> = { essential: input.essential };
  if (input.dedupeKey) meta.dedupe_key = input.dedupeKey.slice(0, 200);
  if (input.unsubscribe) meta.category = input.unsubscribe.category;

  try {
    const hasPlaceholder = input.html.includes(UNSUBSCRIBE_URL_PLACEHOLDER) || input.text.includes(UNSUBSCRIBE_URL_PLACEHOLDER);
    if (to.length > 254 || !EMAIL_SHAPE.test(to) || subject === "" || (!input.essential && !input.unsubscribe) || (hasPlaceholder && !input.unsubscribe)) {
      const reason = !input.essential && !input.unsubscribe ? "A non-essential email was sent without unsubscribe details" : "The email was not valid";
      await logEvent("error", "email", `Refused to send an email of kind ${kind}`, { reason }, "email_invalid");
      await record(input, to.slice(0, 254), subject, { status: "skipped", error: reason, meta });
      return { status: "skipped", reason: "invalid" };
    }

    if (!input.essential && input.unsubscribe) {
      const { data, error } = await svc()
        .from("email_preferences")
        .select("research_complete, digest, content_alerts, product_updates, unsubscribed_all")
        .eq("user_id", input.unsubscribe.userId)
        .maybeSingle();
      if (error) {
        // Without the preferences we cannot know that this email is wanted, so it is not sent.
        await record(input, to, subject, { status: "failed", error: "Could not read email preferences", meta });
        return { status: "failed", error: "Could not read email preferences" };
      }
      if (!allows(data ?? DEFAULT_PREFERENCES, input.unsubscribe.category)) {
        await record(input, to, subject, { status: "skipped", error: "Turned off in email preferences", meta });
        return { status: "skipped", reason: "preferences" };
      }
    }

    if (input.dedupeKey && (await alreadySent(input, kind, input.dedupeKey.slice(0, 200)))) {
      return { status: "skipped", reason: "duplicate" };
    }

    let html = input.html;
    let text = input.text;
    let headers: Record<string, string> | undefined;
    if (input.unsubscribe) {
      const url = unsubscribeUrl(input.unsubscribe.userId, input.unsubscribe.category);
      if (!html.includes(UNSUBSCRIBE_URL_PLACEHOLDER)) {
        const line = `<p style="font-family:sans-serif;font-size:12px;color:#475467;text-align:center;"><a href="${UNSUBSCRIBE_URL_PLACEHOLDER}" style="color:#475467;">Unsubscribe</a></p>`;
        html = html.includes("</body>") ? html.replace("</body>", `${line}</body>`) : `${html}${line}`;
      }
      if (!text.includes(UNSUBSCRIBE_URL_PLACEHOLDER)) text = `${text.trimEnd()}\n\nUnsubscribe: ${UNSUBSCRIBE_URL_PLACEHOLDER}\n`;
      html = html.split(UNSUBSCRIBE_URL_PLACEHOLDER).join(escapeHtml(url));
      text = text.split(UNSUBSCRIBE_URL_PLACEHOLDER).join(url);
      headers = { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
    }

    const delivery = await deliver({ to, subject, html, text, headers, dedupeKey: input.dedupeKey });
    meta.transport = delivery.transport;

    if (delivery.status === "sent") {
      await record(input, to, subject, { status: "sent", messageId: delivery.messageId, meta });
      return { status: "sent", messageId: delivery.messageId };
    }
    if (delivery.status === "skipped") {
      console.warn(`[email] not sent (${kind}): ${delivery.reason}`);
      await record(input, to, subject, { status: "skipped", error: delivery.reason, meta });
      return { status: "skipped", reason: "no_transport" };
    }
    await logEvent("error", "email", `An email of kind ${kind} could not be sent`, { error: delivery.error, transport: delivery.transport }, "email_failed");
    await record(input, to, subject, { status: "failed", error: delivery.error, meta });
    return { status: "failed", error: delivery.error };
  } catch (err) {
    const error = describeError(err).slice(0, 300);
    await logEvent("error", "email", `An email of kind ${kind} could not be sent`, { error }, "email_failed");
    await record(input, to.slice(0, 254), subject, { status: "failed", error, meta });
    return { status: "failed", error };
  }
}
