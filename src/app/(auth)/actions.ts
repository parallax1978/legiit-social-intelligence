"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { PENDING_EMAIL_COOKIE, PENDING_EMAIL_MAX_AGE_SECONDS, checkEmailPath, type CheckEmailKind } from "@/lib/auth/check-email";
import {
  deleteAccount,
  deleteAccountSchema,
  emailOnlySchema,
  fieldErrorsOf,
  newPasswordSchema,
  requestPasswordReset,
  resendConfirmation,
  signIn,
  signInSchema,
  signOut,
  signUp,
  signUpSchema,
  updatePassword,
  type FlowFailure,
} from "@/lib/auth/flows";
import type { FormState } from "@/lib/auth/form-state";
import { CHECK_EMAIL_PATH, loginPath } from "@/lib/auth/redirects";
import { currentRequestMeta as requestMeta } from "@/lib/auth/request-meta";
import { env } from "@/lib/env";
import { clearSessionCookies } from "@/lib/supabase/server";

/**
 * Server actions of the account forms. Each one is `(previousState, formData) => Promise<FormState>`
 * for `useActionState`, so the forms also work without JavaScript: it validates the form with zod,
 * calls the flow in `src/lib/auth/flows.ts`, and returns errors as state. Successful steps end in a
 * server-side redirect (303), so a refresh never sends a form twice.
 *
 * Nothing here trusts the form for identity: who is signed in always comes from the session, which
 * the flows check with the auth server. The only hidden field read is `next`, and it only ever
 * passes through `safeNextPath`.
 *
 * Essential emails (confirmation, password) are sent by the flows inside the request and awaited:
 * when sending fails, the form says so and the visitor can simply press the button again.
 */

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function invalidState(fieldErrors: Record<string, string>, values: Record<string, string>): FormState {
  return { status: "error", message: "Please check the highlighted fields.", code: "invalid", fieldErrors, values };
}

/** Passwords are never echoed back; `values` only carries what is safe to put back into the form. */
function failedState(failure: FlowFailure, values: Record<string, string>): FormState {
  return { status: "error", message: failure.message, code: failure.code, fieldErrors: failure.fieldErrors, values };
}

/** When the form has a "repeat password" field, it must match. */
function confirmProblem(formData: FormData, password: string): string | null {
  if (!formData.has("confirmPassword")) return null;
  return field(formData, "confirmPassword") === password ? null : "The two passwords do not match.";
}

/** Remember the typed address for the "Send it again" form of /check-email (that page only, 15 minutes). */
async function rememberPendingEmail(email: string): Promise<void> {
  const store = await cookies();
  store.set(PENDING_EMAIL_COOKIE, email, {
    httpOnly: true,
    sameSite: "lax",
    secure: env.secureCookies(),
    path: CHECK_EMAIL_PATH,
    maxAge: PENDING_EMAIL_MAX_AGE_SECONDS,
  });
}

/** Sign-up asks for the email address and, optionally, a first name. Never a password. */
export async function signUpAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const values = { email: field(formData, "email").trim(), firstName: field(formData, "firstName").trim() };
  const parsed = signUpSchema.safeParse(values);
  if (!parsed.success) return invalidState(fieldErrorsOf(parsed.error), values);

  const result = await signUp(parsed.data, await requestMeta());
  if (!result.ok) return failedState(result, values);
  await rememberPendingEmail(parsed.data.email);
  redirect(checkEmailPath("signup"));
}

export async function signInAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const values = { email: field(formData, "email").trim() };
  const parsed = signInSchema.safeParse({ email: values.email, password: field(formData, "password"), next: field(formData, "next") });
  if (!parsed.success) return invalidState(fieldErrorsOf(parsed.error), values);

  const result = await signIn(parsed.data, await requestMeta());
  if (!result.ok) return failedState(result, values);
  // /today, /welcome while onboarding is unfinished, or the page the visitor came for (same-site paths only).
  redirect(result.redirectTo);
}

/**
 * Signs this browser out and goes to the sign-in page. Always redirects, so it works both with
 * `useActionState` and directly as `<form action={signOutAction}>`.
 */
export async function signOutAction(_previous?: unknown, _formData?: unknown): Promise<never> {
  void _previous;
  void _formData;
  await signOut();
  // Also when the auth service could not be reached: this browser must end up signed out.
  await clearSessionCookies();
  redirect(loginPath({ notice: "signed_out" }));
}

export async function forgotPasswordAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const values = { email: field(formData, "email").trim() };
  const parsed = emailOnlySchema.safeParse(values);
  if (!parsed.success) return invalidState(fieldErrorsOf(parsed.error), values);

  const result = await requestPasswordReset(parsed.data, await requestMeta());
  if (!result.ok) return failedState(result, values);
  await rememberPendingEmail(parsed.data.email);
  redirect(checkEmailPath("reset"));
}

/**
 * "Send it again" on /check-email. The hidden field `for` says which email: the confirmation
 * (sign-up) or the password email. The answer is the same whether or not the address has an account.
 */
export async function resendEmailAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const kind: CheckEmailKind = field(formData, "for") === "reset" ? "reset" : "signup";
  const values = { email: field(formData, "email").trim() };
  const parsed = emailOnlySchema.safeParse(values);
  if (!parsed.success) return invalidState(fieldErrorsOf(parsed.error), values);

  const meta = await requestMeta();
  const result = kind === "reset" ? await requestPasswordReset(parsed.data, meta) : await resendConfirmation(parsed.data, meta);
  if (!result.ok) return failedState(result, values);
  await rememberPendingEmail(parsed.data.email);
  return { status: "success", message: "We have sent it again. Use the link in the newest email.", values };
}

/**
 * Sets the password of the signed-in account: the first one after confirming, a new one after a
 * password email, or a change from the settings page (then `currentPassword` is required). The
 * flow decides which applies from the session itself, never from the form.
 */
export async function resetPasswordAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const password = field(formData, "password");
  const currentPassword = formData.has("currentPassword") ? field(formData, "currentPassword") : undefined;
  const parsed = newPasswordSchema.safeParse({ password, currentPassword, next: field(formData, "next") });
  const fieldErrors: Record<string, string> = parsed.success ? {} : fieldErrorsOf(parsed.error);
  const mismatch = confirmProblem(formData, password);
  if (mismatch && !fieldErrors.password) fieldErrors.confirmPassword = mismatch;
  if (!parsed.success || Object.keys(fieldErrors).length > 0) return invalidState(fieldErrors, {});

  const result = await updatePassword(parsed.data, await requestMeta());
  if (!result.ok) return failedState(result, {});
  redirect(result.redirectTo);
}

/** Deletes (or, for an account shared with another Legiit service, closes) the signed-in account. */
export async function deleteAccountAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const parsed = deleteAccountSchema.safeParse({ password: field(formData, "password") });
  if (!parsed.success) return invalidState(fieldErrorsOf(parsed.error), {});

  const result = await deleteAccount(parsed.data, await requestMeta());
  if (!result.ok) return failedState(result, {});
  await clearSessionCookies();
  redirect(result.redirectTo);
}
