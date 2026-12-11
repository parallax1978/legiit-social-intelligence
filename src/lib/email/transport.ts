import "server-only";
import { env } from "@/lib/env";

/**
 * Hands one email to whichever transport this deployment uses:
 * Resend in production, Mailpit for local development and tests, or nothing at all.
 * Never throws and never puts a secret into a result.
 */

export type OutboundEmail = {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Extra message headers, for example List-Unsubscribe. */
  headers?: Record<string, string>;
  /** Makes a repeated attempt for the same email a no-op at the provider. */
  dedupeKey?: string;
};

export type DeliveryResult =
  | { status: "sent"; transport: "resend" | "mailpit"; messageId: string | null }
  | { status: "skipped"; transport: "none"; reason: string }
  | { status: "failed"; transport: "resend" | "mailpit"; error: string };

const TIMEOUT_MS = 15_000;

/** Split `Name <address@example.com>` (or a bare address) into its parts. */
export function parseAddress(value: string): { name: string; email: string } {
  const match = /^\s*(.*?)\s*<\s*([^<>\s]+)\s*>\s*$/.exec(value);
  if (match?.[2]) return { name: (match[1] ?? "").replace(/^"|"$/g, "").trim(), email: match[2] };
  return { name: "", email: value.trim() };
}

function describeFailure(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "The email service did not answer in time";
    return `${err.name}: ${err.message}`.slice(0, 300);
  }
  return "Unknown error";
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function viaResend(email: OutboundEmail, apiKey: string): Promise<DeliveryResult> {
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };
    if (email.dedupeKey) headers["Idempotency-Key"] = email.dedupeKey.slice(0, 256);
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: env.emailFrom(),
        to: [email.to],
        subject: email.subject,
        html: email.html,
        text: email.text,
        ...(email.headers && Object.keys(email.headers).length > 0 ? { headers: email.headers } : {}),
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await readJson(response);
    if (!response.ok) {
      const reason = typeof body.message === "string" ? body.message : "request refused";
      return { status: "failed", transport: "resend", error: `Resend answered ${response.status}: ${reason}`.slice(0, 300) };
    }
    return { status: "sent", transport: "resend", messageId: typeof body.id === "string" ? body.id : null };
  } catch (err) {
    return { status: "failed", transport: "resend", error: describeFailure(err) };
  }
}

async function viaMailpit(email: OutboundEmail): Promise<DeliveryResult> {
  try {
    const from = parseAddress(env.emailFrom());
    const response = await fetch(`${env.mailpitUrl()}/api/v1/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        From: { Email: from.email, Name: from.name },
        To: [{ Email: email.to }],
        Subject: email.subject,
        HTML: email.html,
        Text: email.text,
        ...(email.headers && Object.keys(email.headers).length > 0 ? { Headers: email.headers } : {}),
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await readJson(response);
    if (!response.ok) {
      const reason = typeof body.Error === "string" ? body.Error : "request refused";
      return { status: "failed", transport: "mailpit", error: `Mailpit answered ${response.status}: ${reason}`.slice(0, 300) };
    }
    return { status: "sent", transport: "mailpit", messageId: typeof body.ID === "string" ? body.ID : null };
  } catch (err) {
    return { status: "failed", transport: "mailpit", error: describeFailure(err) };
  }
}

export async function deliver(email: OutboundEmail): Promise<DeliveryResult> {
  const transport = env.emailTransport();
  if (transport === "mailpit") return viaMailpit(email);
  if (transport === "resend") {
    const apiKey = env.resendApiKey();
    if (apiKey) return viaResend(email, apiKey);
  }
  return { status: "skipped", transport: "none", reason: "Email sending is not set up on this deployment" };
}
