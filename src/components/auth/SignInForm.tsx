"use client";

import Link from "next/link";
import { useActionState } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Field, Input } from "@/components/ui/Field";
import { signInAction } from "@/app/(auth)/actions";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { FORGOT_PASSWORD_PATH, SIGNUP_PATH } from "@/lib/auth/redirects";
import { AuthLink } from "./AuthFrame";
import { FormMessage, errorProps } from "./FormMessage";
import { PasswordInput } from "./PasswordInput";

/** Email and password. `next` is where to go afterwards; the server accepts only paths on this site. */
export function SignInForm({ next }: { next: string | null }) {
  const [state, formAction] = useActionState(signInAction, IDLE_FORM_STATE);
  return (
    <form action={formAction} noValidate className="flex flex-col gap-5">
      <FormMessage
        state={state}
        nextSteps={{
          invalid_credentials: (
            <>
              Forgot it? <AuthLink href={FORGOT_PASSWORD_PATH}>Choose a new password</AuthLink>.
            </>
          ),
          account_closed: <AuthLink href={SIGNUP_PATH}>Sign up again</AuthLink>,
        }}
      />
      {next ? <input type="hidden" name="next" value={next} /> : null}
      <Field label="Email address" htmlFor="signin-email" error={state.fieldErrors?.email}>
        <Input
          id="signin-email"
          name="email"
          type="email"
          autoComplete="username"
          inputMode="email"
          required
          maxLength={254}
          defaultValue={state.values?.email ?? ""}
          {...errorProps(state, "email", "signin-email")}
        />
      </Field>
      <div className="flex flex-col gap-1.5">
        <Field label="Password" htmlFor="signin-password" error={state.fieldErrors?.password}>
          <PasswordInput id="signin-password" name="password" autoComplete="current-password" required {...errorProps(state, "password", "signin-password")} />
        </Field>
        <Link href={FORGOT_PASSWORD_PATH} className="self-end text-small font-medium text-accent underline-offset-4 hover:underline">
          Forgot password?
        </Link>
      </div>
      <SubmitButton variant="primary" size="lg" className="w-full">
        Sign in
      </SubmitButton>
    </form>
  );
}
