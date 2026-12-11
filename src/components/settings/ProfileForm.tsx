"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { saveProfileAction } from "@/app/(app)/settings/actions";
import { FormMessage, errorProps } from "@/components/auth/FormMessage";
import { Field, Input, Select, Textarea } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { FOCUS_SUMMARY_MAX, timeZoneLabel, type TimeZoneGroup } from "./copy";

export type ProfileValues = {
  display_name: string;
  business_context: string;
  focus_summary: string;
  timezone: string;
};

const FIELDS: readonly (keyof ProfileValues)[] = ["display_name", "business_context", "focus_summary", "timezone"];

/** The values to show: what was last submitted or saved, otherwise what the page loaded. */
function merged(initial: ProfileValues, values: Record<string, string> | undefined): ProfileValues {
  const out = { ...initial };
  if (!values) return out;
  for (const field of FIELDS) {
    const value = values[field];
    if (typeof value === "string") out[field] = value;
  }
  return out;
}

function deviceTimeZone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && /^[A-Za-z0-9_+:/-]{1,64}$/.test(zone) ? zone : null;
  } catch {
    return null;
  }
}

/**
 * The customer's profile: name, what they create and for whom, the focus summary we tailor
 * results to, and their time zone. Works without JavaScript (a plain form post); the
 * "use this device's time zone" button needs it.
 */
export function ProfileForm({ initial, email, zones }: { initial: ProfileValues; email: string | null; zones: TimeZoneGroup[] }) {
  const [state, formAction] = useActionState(saveProfileAction, IDLE_FORM_STATE);
  const current = merged(initial, state.values);
  const [zone, setZone] = useState(current.timezone);
  const [zoneNote, setZoneNote] = useState<string | null>(null);
  const listed = zone === "" || zone === "UTC" || zones.some((group) => group.zones.some((z) => z.value === zone));

  return (
    <form action={formAction} noValidate className="flex flex-col gap-6">
      <FormMessage state={state} nextSteps={{ not_signed_in: <Link href="/login?next=%2Fsettings" className="font-medium text-accent underline-offset-4 hover:underline">Sign in again</Link> }} />

      <Field label="Name" htmlFor="profile-name" optional hint="What we call you in the app and in emails." error={state.fieldErrors?.display_name}>
        <Input
          id="profile-name"
          name="display_name"
          autoComplete="name"
          maxLength={80}
          defaultValue={current.display_name}
          {...errorProps(state, "display_name", "profile-name")}
        />
      </Field>

      <div className="flex flex-col gap-1.5">
        <p className="text-small font-medium text-fg">Email address</p>
        <p className="break-all text-[0.9375rem] text-fg">{email ?? "Not available"}</p>
        <p className="text-small text-subtle">You sign in with this address. We never show it to anyone else.</p>
      </div>

      <Field
        label="What you create, and for whom"
        htmlFor="profile-description"
        optional
        hint="For example: “Short tips on home workouts for busy parents.” Private: we only use it to tailor your results."
        error={state.fieldErrors?.business_context}
      >
        <Textarea
          id="profile-description"
          name="business_context"
          rows={4}
          maxLength={2000}
          defaultValue={current.business_context}
          {...errorProps(state, "business_context", "profile-description")}
        />
      </Field>

      <Field
        label="Your focus"
        htmlFor="profile-focus"
        optional
        hint={`One or two sentences we tailor your research, daily briefing and drafts to. Change it if it isn't right, or leave it empty to use your description as written. Up to ${FOCUS_SUMMARY_MAX} characters.`}
        error={state.fieldErrors?.focus_summary}
      >
        <Textarea
          id="profile-focus"
          name="focus_summary"
          rows={3}
          maxLength={FOCUS_SUMMARY_MAX}
          defaultValue={current.focus_summary}
          placeholder="Nothing yet: we use your description as written."
          {...errorProps(state, "focus_summary", "profile-focus")}
        />
      </Field>

      <div className="flex flex-col gap-2">
        <Field
          label="Time zone"
          htmlFor="profile-timezone"
          optional
          hint={zoneNote ?? "Where you are. Times in the app are shown in UTC for now."}
          error={state.fieldErrors?.timezone}
        >
          <Select
            id="profile-timezone"
            name="timezone"
            value={zone}
            onChange={(event) => {
              setZone(event.target.value);
              setZoneNote(null);
            }}
            {...errorProps(state, "timezone", "profile-timezone")}
          >
            <option value="">Not set</option>
            <option value="UTC">UTC</option>
            {!listed ? <option value={zone}>{timeZoneLabel(zone)}</option> : null}
            {zones.map((group) => (
              <optgroup key={group.region} label={group.region}>
                {group.zones.map((z) => (
                  <option key={z.value} value={z.value}>
                    {z.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        </Field>
        <button
          type="button"
          className="self-start rounded-sm text-small font-medium text-accent underline-offset-4 hover:underline"
          onClick={() => {
            const found = deviceTimeZone();
            if (!found) {
              setZoneNote("We couldn't read this device's time zone. Choose it from the list.");
              return;
            }
            setZone(found);
            setZoneNote(`Set to ${timeZoneLabel(found)} (${found}). Save your profile to keep it.`);
          }}
        >
          Use this device&rsquo;s time zone
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 pt-1">
        <SubmitButton variant="primary">Save profile</SubmitButton>
        <p className="text-small text-muted">
          To change the subjects you follow, use{" "}
          <Link href="/today" className="font-medium text-accent underline-offset-4 hover:underline">
            your topics on Today
          </Link>
          .
        </p>
      </div>
    </form>
  );
}
