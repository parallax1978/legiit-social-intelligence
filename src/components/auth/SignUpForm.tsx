"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Field, Input } from "@/components/ui/Field";
import { signUpAction } from "@/app/(auth)/actions";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { FormMessage, errorProps } from "./FormMessage";

/**
 * Sign-up asks for the email address and, if they like, a first name. The password is chosen
 * after the address is confirmed, from the link in the email.
 */
export function SignUpForm() {
  const [state, formAction] = useActionState(signUpAction, IDLE_FORM_STATE);
  return (
    <form action={formAction} noValidate className="flex flex-col gap-5">
      <FormMessage state={state} />
      <Field label="Email address" htmlFor="signup-email" error={state.fieldErrors?.email}>
        <Input
          id="signup-email"
          name="email"
          type="email"
          autoComplete="email"
          inputMode="email"
          required
          maxLength={254}
          defaultValue={state.values?.email ?? ""}
          {...errorProps(state, "email", "signup-email")}
        />
      </Field>
      <Field label="First name" htmlFor="signup-first-name" optional hint="So we know what to call you." error={state.fieldErrors?.firstName}>
        <Input
          id="signup-first-name"
          name="firstName"
          type="text"
          autoComplete="given-name"
          maxLength={40}
          defaultValue={state.values?.firstName ?? ""}
          {...errorProps(state, "firstName", "signup-first-name")}
        />
      </Field>
      <SubmitButton variant="primary" size="lg" className="w-full">
        Create account
      </SubmitButton>
      <p className="text-small text-subtle">
        We will email you a link to confirm your address. You choose your password right after.
      </p>
    </form>
  );
}
