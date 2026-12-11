"use client";

import { useActionState } from "react";
import { saveEmailPreferencesAction } from "@/app/email/preferences/actions";
import { Field, Select, Switch } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Divider } from "@/components/ui/Basics";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import type { EmailPreferences } from "@/lib/email/preferences";
import { LOGIN_PATH, EMAIL_PREFERENCES_PATH, loginPath } from "@/lib/auth/redirects";
import { AuthLink } from "./AuthFrame";
import { FormMessage } from "./FormMessage";

type Digest = EmailPreferences["digest"];

function fromValues(values: Record<string, string>, fallback: EmailPreferences): EmailPreferences {
  const digest = values.digest;
  return {
    researchComplete: values.researchComplete === "on",
    digest: digest === "daily" || digest === "weekly" || digest === "off" ? digest : fallback.digest,
    contentAlerts: values.contentAlerts === "on",
    productUpdates: values.productUpdates === "on",
    unsubscribedAll: values.unsubscribedAll === "on",
  };
}

/**
 * The optional emails, each on or off. `token` is the signed token of an unsubscribe link when the
 * page was opened from an email; without it the signed-in customer's preferences are saved.
 */
export function EmailPreferencesForm({ initial, token }: { initial: EmailPreferences; token: string | null }) {
  const [state, formAction] = useActionState(saveEmailPreferencesAction, IDLE_FORM_STATE);
  // After saving, React resets the form to its defaults: the defaults follow what was saved.
  const current = state.values ? fromValues(state.values, initial) : initial;
  const signIn = <AuthLink href={loginPath({ next: EMAIL_PREFERENCES_PATH })}>Sign in</AuthLink>;
  return (
    <form action={formAction} className="flex flex-col gap-6">
      {token ? <input type="hidden" name="token" value={token} /> : null}
      <Switch
        id="pref-research"
        name="researchComplete"
        label="Research is ready"
        hint="When research you started has finished."
        defaultChecked={current.researchComplete}
      />
      <Switch
        id="pref-alerts"
        name="contentAlerts"
        label="Breakout alerts"
        hint="When something in the topics you follow starts to break out."
        defaultChecked={current.contentAlerts}
      />
      <Field label="Summary of your topics" htmlFor="pref-digest" hint="The most important changes in the topics you follow.">
        <Select id="pref-digest" name="digest" defaultValue={current.digest satisfies Digest}>
          <option value="off">Never</option>
          <option value="daily">Every day</option>
          <option value="weekly">Every week</option>
        </Select>
      </Field>
      <Switch
        id="pref-product"
        name="productUpdates"
        label="Product news"
        hint="Occasional news about Legiit Intelligence."
        defaultChecked={current.productUpdates}
      />
      <Divider />
      <Switch
        id="pref-none"
        name="unsubscribedAll"
        label="Stop all of these emails"
        hint="We will still email you about your account, for example when you ask for a new password."
        defaultChecked={current.unsubscribedAll}
      />
      <FormMessage state={state} nextSteps={{ invalid_link: signIn, not_signed_in: <AuthLink href={LOGIN_PATH}>Sign in</AuthLink> }} />
      <SubmitButton variant="primary" className="self-start">
        Save preferences
      </SubmitButton>
    </form>
  );
}
