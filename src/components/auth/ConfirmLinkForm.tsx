"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { confirmEmailLinkAction } from "@/app/auth/confirm/actions";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { AuthLink } from "./AuthFrame";
import { FormMessage } from "./FormMessage";

/**
 * The single button of an emailed link. Opening the link changes nothing (mail scanners open
 * links too); pressing the button posts the link's own parameters back, and only then is the
 * link used.
 */
export function ConfirmLinkForm({
  params,
  buttonLabel,
  newLinkHref,
  newLinkLabel,
}: {
  params: Partial<Record<string, string>>;
  buttonLabel: string;
  /** Where to ask for a fresh link when this one turns out to be used or expired. */
  newLinkHref: string;
  newLinkLabel: string;
}) {
  const [state, formAction] = useActionState(confirmEmailLinkAction, IDLE_FORM_STATE);
  const newLink = <AuthLink href={newLinkHref}>{newLinkLabel}</AuthLink>;
  return (
    <form action={formAction} className="flex flex-col gap-5">
      <FormMessage state={state} nextSteps={{ expired: newLink, invalid: newLink }} />
      {Object.entries(params).map(([name, value]) =>
        typeof value === "string" ? <input key={name} type="hidden" name={name} value={value} /> : null,
      )}
      <SubmitButton variant="primary" size="lg" className="w-full">
        {buttonLabel}
      </SubmitButton>
    </form>
  );
}
