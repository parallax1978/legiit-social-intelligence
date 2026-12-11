"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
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
  type FlowDeps,
  type FlowFailure,
  type RequestMeta,
} from "@/lib/auth/flows";
import type { FormState } from "@/lib/auth/form-state";
import { loginPath } from "@/lib/auth/redirects";
import { clientIp } from "@/lib/limits/rate";
import { REFERRAL_COOKIE, normalizeReferralCode } from "@/lib/referrals/record";
import { clearSessionCookies } from "@/lib/supabase/server";

/**
 * Server actions of the account forms. Each one is `(previousState, formData) => Promise<FormState>`
 * for `useActionState`: it validates the form with zod, calls the flow in `src/lib/auth/flows.ts`,
 * and returns errors as state. A successful sign-in, password change, sign-out or deletion ends in
 * a server-side redirect instead.
 *
 * Nothing here trusts the form for identity: who is signed in always comes from the session, which
 * the flows check with the auth server. The only hidden field read is `next`, and it only ever
 * passes through `safeNextPath`.
 */

/** Emails are sent after the response, so how long sending takes says nothing about the address. */
const DEPS: Partial<FlowDeps> = {
  defer: (task) => {
    after(task);
  },
};

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

async function requestMeta(): Promise<RequestMeta> {
  const headerList = await headers();
  const store = await cookies();
  return {
    ip: clientIp(headerList),
    userAgent: headerList.get("user-agent"),
    referralCode: normalizeReferralCode(store.get(REFERRAL_COOKIE)?.value),
  };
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

export async function signUpAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const values = { email: field(formData, "email").trim() };
  const password = field(formData, "password");
  const parsed = signUpSchema.safeParse({ email: values.email, password });
  const fieldErrors: Record<string, string> = parsed.success ? {} : fieldErrorsOf(parsed.error);
  const mismatch = confirmProblem(formData, password);
  if (mismatch && !fieldErrors.password) fieldErrors.confirmPassword = mismatch;
  if (!parsed.success || Object.keys(fieldErrors).length > 0) return invalidState(fieldErrors, values);

  const result = await signUp(parsed.data, await requestMeta(), DEPS);
  if (!result.ok) return failedState(result, values);
  return { status: "success", message: result.message, values };
}

export async function signInAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const values = { email: field(formData, "email").trim() };
  const parsed = signInSchema.safeParse({ email: values.email, password: field(formData, "password"), next: field(formData, "next") });
  if (!parsed.success) return invalidState(fieldErrorsOf(parsed.error), values);

  const result = await signIn(parsed.data, await requestMeta(), DEPS);
  if (!result.ok) return failedState(result, values);
  // /today, /welcome for a brand-new account, or the page the visitor came for (same-site paths only).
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

  const result = await requestPasswordReset(parsed.data, await requestMeta(), DEPS);
  if (!result.ok) return failedState(result, values);
  return { status: "success", message: result.message, values };
}

/**
 * Sets a new password for the signed-in customer. The flow accepts it only in a session opened
 * from an emailed link within the last hour, or together with the current password
 * (form field `currentPassword`).
 */
export async function resetPasswordAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const password = field(formData, "password");
  const currentPassword = formData.has("currentPassword") ? field(formData, "currentPassword") : undefined;
  const parsed = newPasswordSchema.safeParse({ password, currentPassword });
  const fieldErrors: Record<string, string> = parsed.success ? {} : fieldErrorsOf(parsed.error);
  const mismatch = confirmProblem(formData, password);
  if (mismatch && !fieldErrors.password) fieldErrors.confirmPassword = mismatch;
  if (!parsed.success || Object.keys(fieldErrors).length > 0) return invalidState(fieldErrors, {});

  const result = await updatePassword(parsed.data, await requestMeta(), DEPS);
  if (!result.ok) return failedState(result, {});
  redirect(result.redirectTo);
}

export async function resendConfirmationAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const values = { email: field(formData, "email").trim() };
  const parsed = emailOnlySchema.safeParse(values);
  if (!parsed.success) return invalidState(fieldErrorsOf(parsed.error), values);

  const result = await resendConfirmation(parsed.data, await requestMeta(), DEPS);
  if (!result.ok) return failedState(result, values);
  return { status: "success", message: result.message, values };
}

/** Deletes the signed-in customer's account. The password must be typed again (form field `password`). */
export async function deleteAccountAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const parsed = deleteAccountSchema.safeParse({ password: field(formData, "password") });
  if (!parsed.success) return invalidState(fieldErrorsOf(parsed.error), {});

  const result = await deleteAccount(parsed.data, await requestMeta(), DEPS);
  if (!result.ok) return failedState(result, {});
  await clearSessionCookies();
  redirect(result.redirectTo);
}
