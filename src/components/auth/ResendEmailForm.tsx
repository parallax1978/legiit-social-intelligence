"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Field, Input } from "@/components/ui/Field";
import { resendEmailAction } from "@/app/(auth)/actions";
import type { CheckEmailKind } from "@/lib/auth/check-email";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { FormMessage, errorProps } from "./FormMessage";

/** "Send it again" on /check-email: the same email as before, to the address typed here. */
export function ResendEmailForm({ kind, email }: { kind: CheckEmailKind; email: string }) {
  const [state, formAction] = useActionState(resendEmailAction, IDLE_FORM_STATE);
  return (
    <form action={formAction} noValidate className="flex flex-col gap-4">
      <FormMessage state={state} />
      <input type="hidden" name="for" value={kind} />
      <Field label="Email address" htmlFor="resend-email" error={state.fieldErrors?.email}>
        <Input
          id="resend-email"
          name="email"
          type="email"
          autoComplete="email"
          inputMode="email"
          required
          maxLength={254}
          defaultValue={state.values?.email ?? email}
          {...errorProps(state, "email", "resend-email")}
        />
      </Field>
      <SubmitButton variant="secondary" className="w-full">
        Send it again
      </SubmitButton>
    </form>
  );
}
