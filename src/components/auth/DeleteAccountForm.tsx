"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Field } from "@/components/ui/Field";
import { deleteAccountAction } from "@/app/(auth)/actions";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { FORGOT_PASSWORD_PATH } from "@/lib/auth/redirects";
import { AuthLink } from "./AuthFrame";
import { FormMessage, errorProps } from "./FormMessage";
import { PasswordInput } from "./PasswordInput";

/**
 * Delete the signed-in account. Pass the plan from `accountDeletionPlan(actor)`: it says exactly
 * what will happen to this account (deleted, or closed here while another Legiit service keeps
 * using the same sign-in). The password must be typed again.
 */
export function DeleteAccountForm({ plan }: { plan: { mode: "delete" | "close"; summary: string; details: string[] } }) {
  const [state, formAction] = useActionState(deleteAccountAction, IDLE_FORM_STATE);
  return (
    <form action={formAction} noValidate className="flex flex-col gap-5">
      <div>
        <p className="font-medium text-fg">{plan.summary}</p>
        <ul className="mt-3 flex list-disc flex-col gap-1.5 pl-5 text-muted">
          {plan.details.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
      <FormMessage
        state={state}
        nextSteps={{ wrong_password: <AuthLink href={FORGOT_PASSWORD_PATH}>Forgot your password?</AuthLink> }}
      />
      <Field label="Type your password to confirm" htmlFor="delete-password" error={state.fieldErrors?.password}>
        <PasswordInput id="delete-password" name="password" autoComplete="current-password" required {...errorProps(state, "password", "delete-password")} />
      </Field>
      <SubmitButton variant="danger">{plan.mode === "delete" ? "Delete my account" : "Delete my data and close my account"}</SubmitButton>
    </form>
  );
}
