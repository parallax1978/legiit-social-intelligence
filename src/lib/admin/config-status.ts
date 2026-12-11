/**
 * The deployment's configuration in plain terms: what is missing and what that switches off.
 * Works from `env.status()` (which reports presence only, never values) and copes with keys it
 * does not know, so new settings appear on the Health page without a code change here.
 *
 * Pure: no I/O.
 */
import type { ConfigItem } from "./types";

type Known = { label: string; whenMissing: string; whenPresent: string; required: boolean };

const KNOWN: Record<string, Known> = {
  site_url: {
    label: "Public address (NEXT_PUBLIC_SITE_URL)",
    whenMissing: "Links in emails and the worker wake-up fall back to the Vercel address: the production domain on the production deployment, the deployment's own address on a preview.",
    whenPresent: "Used for links in emails and for waking the worker.",
    required: true,
  },
  supabase_url: {
    label: "Database address (NEXT_PUBLIC_SUPABASE_URL)",
    whenMissing: "Nothing works: the application cannot reach its database.",
    whenPresent: "The application can reach its database.",
    required: true,
  },
  supabase_anon_key: {
    label: "Database public key (NEXT_PUBLIC_SUPABASE_ANON_KEY)",
    whenMissing: "Nobody can sign in.",
    whenPresent: "Sign-in and customer sessions work.",
    required: true,
  },
  supabase_service_key: {
    label: "Database service key (SUPABASE_SERVICE_ROLE_KEY)",
    whenMissing: "Nothing works: research, the queue and this console all need it.",
    whenPresent: "Research, the queue and this console can read and write the database.",
    required: true,
  },
  xai_api_key: {
    label: "Grok key (XAI_API_KEY)",
    whenMissing: "No research can run: customer research fails and background agents stop collecting.",
    whenPresent: "Research and background agents can call Grok.",
    required: true,
  },
  resend_api_key: {
    label: "Email key (RESEND_API_KEY)",
    whenMissing: "The application sends no email of its own: no digests, alerts or notifications.",
    whenPresent: "Digests, alerts and notifications are sent through Resend.",
    required: true,
  },
  email_from: {
    label: "Sender address (EMAIL_FROM)",
    whenMissing: "Emails go out from Resend's shared test sender, which only reaches the Resend account owner.",
    whenPresent: "Emails go out from your own sending address.",
    required: true,
  },
  cron_secret: {
    label: "Scheduler secret (CRON_SECRET)",
    whenMissing: "The scheduler and the worker refuse every call: no background work runs and customer research is never picked up.",
    whenPresent: "The scheduler and the worker accept calls that carry it.",
    required: true,
  },
  admin_emails: {
    label: "Operator emails (ADMIN_EMAILS)",
    whenMissing: "Nobody new can become an operator; existing operators keep access.",
    whenPresent: "Listed, confirmed accounts can open this console.",
    required: true,
  },
  app_secret: {
    label: "Signing secret (APP_SECRET)",
    whenMissing: "On the production deployment, sign-up, sign-in, password emails and unsubscribe links are switched off until it is set.",
    whenPresent: "Sign-in links, password emails and unsubscribe links are signed with their own secret.",
    required: true,
  },
};

function humanise(key: string): string {
  const words = key.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Turn the presence map into rows for the Health page. Unknown keys are listed with a generic
 * explanation; non-boolean values are ignored (the map must never carry values).
 */
export function describeConfig(status: Record<string, unknown>): ConfigItem[] {
  const items: ConfigItem[] = [];
  for (const [key, value] of Object.entries(status)) {
    if (typeof value !== "boolean") continue;
    const known = KNOWN[key];
    if (known) {
      items.push({ key, label: known.label, present: value, effect: value ? known.whenPresent : known.whenMissing, required: known.required });
    } else {
      items.push({
        key,
        label: humanise(key),
        present: value,
        effect: value ? "Configured." : "Not configured: the feature that needs it is switched off.",
        required: false,
      });
    }
  }
  // Missing required settings first, then missing optional ones, then the rest in their original order.
  const rank = (i: ConfigItem) => (i.present ? 2 : i.required ? 0 : 1);
  return items.map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map((x) => x.item);
}

/** Notes about the mode the deployment runs in (fake provider, local email capture). */
export function modeNotes(mode: { fakeProvider: boolean; emailTransport: "resend" | "mailpit" | "none"; production: boolean }): string[] {
  const notes: string[] = [];
  if (mode.fakeProvider) notes.push("The offline demo provider is on: no real searches run and nothing is billed. It can never be on in production.");
  if (mode.emailTransport === "mailpit") notes.push("Email is captured locally (Mailpit): nothing reaches real inboxes.");
  if (mode.emailTransport === "none") notes.push("No email transport is configured: the application sends no email of its own.");
  if (!mode.production) notes.push("This is not the production deployment.");
  return notes;
}
