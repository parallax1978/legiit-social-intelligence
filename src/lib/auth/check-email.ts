/**
 * The "Check your email" step between a form and the emailed link.
 *
 * After sign-up or "Forgot password" the browser goes to `/check-email?for=signup|reset`. The
 * address the visitor typed is remembered for a few minutes in an httpOnly cookie scoped to that
 * page only, so the "Send it again" form can be filled in for them; it never appears in a URL.
 * The page says the same thing whether or not the address has an account.
 *
 * Pure: no server code, safe to import anywhere.
 */
import { CHECK_EMAIL_PATH } from "./redirects";

export const CHECK_EMAIL_KINDS = ["signup", "reset"] as const;
export type CheckEmailKind = (typeof CHECK_EMAIL_KINDS)[number];

export const PENDING_EMAIL_COOKIE = "li_pending_email";
export const PENDING_EMAIL_MAX_AGE_SECONDS = 15 * 60;

const SIMPLE_EMAIL = /^[^\s@<>"]{1,128}@[^\s@<>"]{1,125}$/;

export function readCheckEmailKind(value: unknown): CheckEmailKind {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === "reset" ? "reset" : "signup";
}

export function checkEmailPath(kind: CheckEmailKind): string {
  return `${CHECK_EMAIL_PATH}?for=${kind}`;
}

/** The remembered address, or "" when the cookie is missing or holds anything but a plain address. */
export function readPendingEmail(value: unknown): string {
  if (typeof value !== "string" || value.length > 254) return "";
  const email = value.trim().toLowerCase();
  return SIMPLE_EMAIL.test(email) ? email : "";
}
