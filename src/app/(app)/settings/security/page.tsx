import type { Metadata } from "next";
import { io } from "next/cache";
import { Suspense } from "react";
import { PasswordForm } from "@/components/auth/PasswordForm";
import { SignOutButton } from "@/components/auth/SignOutButton";
import { SettingsLoadProblem, SettingsSection, SettingsSkeleton } from "@/components/settings/Section";
import { Divider, Notice } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { requireActor } from "@/lib/auth/actor";
import { requestTime } from "@/lib/auth/clock";
import { passwordFormMode } from "@/lib/auth/flows";
import { RESET_PASSWORD_PATH } from "@/lib/auth/redirects";

export const metadata: Metadata = { title: "Security · Settings" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Where the password form returns after saving, with what to tell the customer. */
const DONE_CHANGED = "/settings/security?done=password";
const DONE_VIA_LINK = "/settings/security?done=password-link";

/** Settings → Security: change the password, sign out, and the way to delete the account. */
export default function SecuritySettingsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div className="flex flex-col gap-10">
      <SettingsSection id="password" title="Password" description="Enter your current password, then choose a new one. Changing it signs you out on every other browser and device.">
        <Suspense fallback={<SettingsSkeleton fields={3} />}>
          <PasswordSection searchParams={searchParams} />
        </Suspense>
      </SettingsSection>

      <Divider />

      <SettingsSection
        id="sign-out"
        title="Sign out"
        description="Sign out of Legiit Intelligence in this browser. To sign out on every other device too, change your password above."
      >
        <div>
          <SignOutButton variant="secondary">Sign out of this browser</SignOutButton>
        </div>
      </SettingsSection>

      <Divider />

      <SettingsSection
        id="delete-account"
        title="Delete your account"
        description="Permanently delete your research, saved items, drafts, settings and developer keys. You will see exactly what happens before anything is deleted."
      >
        <div>
          <ButtonLink href="/settings/delete-account" variant="danger">
            Delete my account…
          </ButtonLink>
        </div>
      </SettingsSection>
    </div>
  );
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function PasswordSection({ searchParams }: { searchParams: SearchParams }) {
  const done = first((await searchParams).done);
  // Make sure this is a signed-in customer before anything else (sends anyone else to sign in).
  await requireActor();
  await io();
  const view = await passwordFormMode(requestTime());

  if (view.mode === "unavailable" || view.mode === "signed_out") {
    return <SettingsLoadProblem title="We're busy">We couldn&rsquo;t check your sign-in just now. Please try again in a minute.</SettingsLoadProblem>;
  }
  if (view.mode === "choose" || view.mode === "expired") {
    return (
      <Notice tone="caution" title="Choose a password first" action={<ButtonLink href={RESET_PASSWORD_PATH} size="sm">Choose a password</ButtonLink>}>
        Your account doesn&rsquo;t have a password yet.
      </Notice>
    );
  }

  const viaLink = view.mode === "reset";
  return (
    <div className="flex flex-col gap-5">
      {done === "password" ? (
        <Notice tone="positive" title="Password changed">
          You are still signed in here. Every other browser and device has been signed out.
        </Notice>
      ) : null}
      {done === "password-link" ? (
        <Notice tone="positive" title="Password changed">
          Every other browser and device has been signed out, and your developer keys were switched off. You can create new ones under Developer keys.
        </Notice>
      ) : null}
      {viaLink ? (
        <Notice tone="caution">
          You opened a password email in the last hour, so you don&rsquo;t need your current password. Saving a new password also switches off your developer keys.
        </Notice>
      ) : null}
      {/* The shared form stretches its button across the form; in settings it sits at the start, like the other forms. */}
      <div className="[&_form>button:last-child]:self-start">
        <PasswordForm
          mode={viaLink ? "reset" : "change"}
          next={viaLink ? DONE_VIA_LINK : DONE_CHANGED}
          email={view.email}
          submitLabel={viaLink ? "Save new password" : "Change password"}
        />
      </div>
    </div>
  );
}
