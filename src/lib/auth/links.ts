import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { DEFAULT_SIGNED_IN_PATH, RESET_PASSWORD_PATH, WELCOME_PATH, safeNextPath } from "./redirects";

/**
 * Signed email links (finding 4 of docs/build/reports/accounts-security-review.md).
 *
 * Every account link this application emails points at `/auth/confirm` and carries the auth
 * server's one-time token together with an HMAC signature (key derived from APP_SECRET) over the
 * token, its type, what the link is for, where it leads and when it expires. `/auth/confirm`
 * checks the signature in code before anything reaches the auth server, so made-up or altered
 * links, and token types this application never issues, cost the auth server nothing.
 */

/** The one-time token types this application issues. Anything else is refused before the auth server sees it. */
export const EMAIL_LINK_TYPES = ["signup", "recovery"] as const;
export type EmailLinkType = (typeof EMAIL_LINK_TYPES)[number];

/**
 * What following the link does:
 * - confirm: prove the address of a new (or never confirmed) account, then choose a password;
 * - reset:   choose a new password for a confirmed account;
 * - reopen:  start using a closed account again.
 */
export const EMAIL_LINK_INTENTS = ["confirm", "reset", "reopen"] as const;
export type EmailLinkIntent = (typeof EMAIL_LINK_INTENTS)[number];

/** Signed links stop working after an hour, whatever the auth server's own token expiry. */
export const EMAIL_LINK_TTL_SECONDS = 3600;
export const CONFIRM_PATH = "/auth/confirm";
/** The query parameters of a signed link, in the order they are written. The confirm form posts them back as-is. */
export const EMAIL_LINK_FIELDS = ["token_hash", "type", "intent", "next", "exp", "sig"] as const;
export type EmailLinkField = (typeof EMAIL_LINK_FIELDS)[number];

/** Only the link's own parameters, each as a single string; anything else in the address is dropped. */
export function emailLinkParams(read: (name: EmailLinkField) => unknown): Partial<Record<EmailLinkField, string>> {
  const params: Partial<Record<EmailLinkField, string>> = {};
  for (const name of EMAIL_LINK_FIELDS) {
    const value = read(name);
    if (typeof value === "string" && value.length <= 4096) params[name] = value;
  }
  return params;
}

export type EmailLink = {
  tokenHash: string;
  type: EmailLinkType;
  intent: EmailLinkIntent;
  /** Where the customer goes once done (a path on this site). */
  next: string;
  /** Unix seconds. */
  expiresAt: number;
};

export type EmailLinkCheck = { ok: true; link: EmailLink } | { ok: false; reason: "invalid" | "expired" };

const TOKEN_HASH = /^[A-Za-z0-9_-]{16,256}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;
const UNIX_SECONDS = /^\d{1,12}$/;

/** Which token type each purpose may carry. */
const ALLOWED: Record<EmailLinkIntent, readonly EmailLinkType[]> = {
  confirm: ["signup", "recovery"],
  reset: ["recovery"],
  reopen: ["recovery"],
};

function defaultNext(intent: EmailLinkIntent): string {
  if (intent === "reopen") return WELCOME_PATH;
  return intent === "reset" ? DEFAULT_SIGNED_IN_PATH : WELCOME_PATH;
}

function signingKey(): Buffer {
  return createHmac("sha256", env.appSecret()).update("li.email-link.v1").digest();
}

function canonical(link: EmailLink): string {
  return ["v1", link.tokenHash, link.type, link.intent, link.next, String(link.expiresAt)].join("\n");
}

function sign(link: EmailLink): Buffer {
  return createHmac("sha256", signingKey()).update(canonical(link)).digest();
}

function isType(value: unknown): value is EmailLinkType {
  return typeof value === "string" && (EMAIL_LINK_TYPES as readonly string[]).includes(value);
}

function isIntent(value: unknown): value is EmailLinkIntent {
  return typeof value === "string" && (EMAIL_LINK_INTENTS as readonly string[]).includes(value);
}

/**
 * The full address of a signed link to `/auth/confirm`. `next` is reduced to a safe path on this
 * site; the reset and confirm flows lead through /reset-password first whatever `next` says.
 * Throws `MissingConfigError` when the site address or APP_SECRET is not usable (production only).
 */
export function signEmailLink(input: { tokenHash: string; type: EmailLinkType; intent: EmailLinkIntent; next?: string | null }, now: Date): string {
  if (!TOKEN_HASH.test(input.tokenHash)) throw new Error("signEmailLink: the one-time token has an unexpected shape");
  if (!ALLOWED[input.intent].includes(input.type)) throw new Error(`signEmailLink: a ${input.intent} link cannot carry a ${input.type} token`);
  const site = env.linkSiteUrl();
  const link: EmailLink = {
    tokenHash: input.tokenHash,
    type: input.type,
    intent: input.intent,
    next: safeNextPath(input.next ?? null, defaultNext(input.intent)),
    expiresAt: Math.floor(now.getTime() / 1000) + EMAIL_LINK_TTL_SECONDS,
  };
  const query = new URLSearchParams({
    token_hash: link.tokenHash,
    type: link.type,
    intent: link.intent,
    next: link.next,
    exp: String(link.expiresAt),
    sig: sign(link).toString("base64url"),
  });
  return `${site}${CONFIRM_PATH}?${query.toString()}`;
}

/**
 * Check a link's parameters as they arrived (strings from the address or the confirm form).
 * "invalid": not one of ours (unsigned, altered, wrong shape, a type we never issue).
 * "expired": ours, but older than an hour. Never calls anything outside this process.
 */
export function verifyEmailLink(params: Record<string, unknown>, now: Date): EmailLinkCheck {
  const { token_hash: tokenHash, type, intent, next, exp, sig } = params;
  if (typeof tokenHash !== "string" || !TOKEN_HASH.test(tokenHash)) return { ok: false, reason: "invalid" };
  if (!isType(type) || !isIntent(intent) || !ALLOWED[intent].includes(type)) return { ok: false, reason: "invalid" };
  if (typeof next !== "string" || next.length > 2048) return { ok: false, reason: "invalid" };
  if (typeof exp !== "string" || !UNIX_SECONDS.test(exp)) return { ok: false, reason: "invalid" };
  if (typeof sig !== "string" || !SIGNATURE.test(sig)) return { ok: false, reason: "invalid" };

  const link: EmailLink = { tokenHash, type, intent, next, expiresAt: Number(exp) };
  const given = Buffer.from(sig, "base64url");
  if (given.toString("base64url") !== sig) return { ok: false, reason: "invalid" };
  const expected = sign(link);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "invalid" };
  // Signed by us, so it was safe when signed; checked again in case the rules have tightened since.
  if (safeNextPath(next, "") !== next) return { ok: false, reason: "invalid" };
  if (link.expiresAt <= Math.floor(now.getTime() / 1000)) return { ok: false, reason: "expired" };
  return { ok: true, link };
}

/** Where a link of this purpose leads after the auth server has accepted it. */
export function landingAfterLink(link: EmailLink): string {
  return link.intent === "reopen" ? link.next : RESET_PASSWORD_PATH;
}
