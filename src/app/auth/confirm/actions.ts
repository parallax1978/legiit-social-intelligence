"use server";

import { redirect } from "next/navigation";
import { confirmEmailLink } from "@/lib/auth/flows";
import type { FormState } from "@/lib/auth/form-state";
import { emailLinkParams } from "@/lib/auth/links";
import { currentRequestMeta } from "@/lib/auth/request-meta";

/**
 * The button on /auth/confirm. Only here, on a POST, is an emailed link used: its signature and
 * age are checked in code first, then the one-time token goes to the auth server (which signs the
 * customer in). Next comes "Choose your password", or, for a reopened account, the product.
 */
export async function confirmEmailLinkAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const params = emailLinkParams((name) => formData.get(name));
  const result = await confirmEmailLink(params, await currentRequestMeta());
  if (!result.ok) return { status: "error", message: result.message, code: result.code };
  redirect(result.redirectTo);
}
