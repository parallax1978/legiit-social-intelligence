"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Field } from "@/components/ui/Field";
import { resetPasswordAction } from "@/app/(auth)/actions";
import { IDLE_FORM_STATE, PASSWORD_HINT } from "@/lib/auth/form-state";
import { FORGOT_PASSWORD_PATH } from "@/lib/auth/redirects";
import { AuthLink } from "./AuthFrame";
import { FormMessage, errorProps } from "./FormMessage";
import { PasswordInput } from "./PasswordInput";

/**
 * Choose a password: the first one after confirming the address, a new one after a password
 * email ("choose" / "reset"), or a change while signed in ("change", which also asks for the
 * current password). The server decides again which applies; this only shows the right fields.
 */
export function PasswordForm({
  mode,
  next,
  email,
  submitLabel,
}: {
  mode: "choose" | "reset" | "change";
  next?: string | null;
  /** The account's address, for password managers only. */
  email?: string | null;
  submitLabel?: string;
}) {
  const [state, formAction] = useActionState(resetPasswordAction, IDLE_FORM_STATE);
  const label = submitLabel ?? (mode === "choose" ? "Save password and continue" : mode === "reset" ? "Save new password" : "Change password");
  return (
    <form action={formAction} noValidate className="flex flex-col gap-5">
      <FormMessage
        state={state}
        nextSteps={{ recovery_required: <AuthLink href={FORGOT_PASSWORD_PATH}>Ask for a new email</AuthLink> }}
      />
      {next ? <input type="hidden" name="next" value={next} /> : null}
      {email ? <input type="email" name="username" autoComplete="username" value={email} readOnly hidden /> : null}
      {mode === "change" ? (
        <Field label="Current password" htmlFor="password-current" error={state.fieldErrors?.currentPassword}>
          <PasswordInput id="password-current" name="currentPassword" autoComplete="current-password" required {...errorProps(state, "currentPassword", "password-current")} />
        </Field>
      ) : null}
      <Field label={mode === "change" ? "New password" : "Password"} htmlFor="password-new" hint={PASSWORD_HINT} error={state.fieldErrors?.password}>
        <PasswordInput id="password-new" name="password" autoComplete="new-password" required {...errorProps(state, "password", "password-new")} />
      </Field>
      <Field label="Type it again" htmlFor="password-repeat" error={state.fieldErrors?.confirmPassword}>
        <PasswordInput id="password-repeat" name="confirmPassword" autoComplete="new-password" required {...errorProps(state, "confirmPassword", "password-repeat")} />
      </Field>
      <SubmitButton variant={mode === "change" ? "secondary" : "primary"} size={mode === "change" ? "md" : "lg"} className={mode === "change" ? "self-start" : "w-full"}>
        {label}
      </SubmitButton>
    </form>
  );
}
