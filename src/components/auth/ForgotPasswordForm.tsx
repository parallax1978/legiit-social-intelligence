"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Field, Input } from "@/components/ui/Field";
import { forgotPasswordAction } from "@/app/(auth)/actions";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { FormMessage, errorProps } from "./FormMessage";

export function ForgotPasswordForm() {
  const [state, formAction] = useActionState(forgotPasswordAction, IDLE_FORM_STATE);
  return (
    <form action={formAction} noValidate className="flex flex-col gap-5">
      <FormMessage state={state} />
      <Field label="Email address" htmlFor="forgot-email" error={state.fieldErrors?.email}>
        <Input
          id="forgot-email"
          name="email"
          type="email"
          autoComplete="email"
          inputMode="email"
          required
          maxLength={254}
          defaultValue={state.values?.email ?? ""}
          {...errorProps(state, "email", "forgot-email")}
        />
      </Field>
      <SubmitButton variant="primary" size="lg" className="w-full">
        Email me a link
      </SubmitButton>
    </form>
  );
}
