import type { Metadata } from "next";
import { Suspense } from "react";
import { EmailPreferencesForm } from "@/components/auth/EmailPreferencesForm";
import { SettingsLoadProblem, SettingsSection, SettingsSkeleton } from "@/components/settings/Section";
import { requireActor } from "@/lib/auth/actor";
import { readEmailPreferences, type EmailPreferences } from "@/lib/email/preferences";

export const metadata: Metadata = { title: "Notifications · Settings" };

/** Settings → Notifications: which optional emails the customer receives. */
export default function NotificationSettingsPage() {
  return (
    <SettingsSection
      id="notifications"
      title="Emails"
      description="Choose which emails we send you. Emails about your account, such as a link to choose a new password, are always sent."
    >
      <Suspense fallback={<SettingsSkeleton fields={5} />}>
        <Preferences />
      </Suspense>
    </SettingsSection>
  );
}

async function Preferences() {
  const actor = await requireActor();
  let saved: EmailPreferences;
  try {
    saved = await readEmailPreferences(actor.userId);
  } catch {
    return <SettingsLoadProblem title="Your email choices didn't load" />;
  }
  return (
    <div className="flex flex-col gap-6">
      {actor.email ? (
        <p className="text-small text-muted">
          We send them to <span className="break-all font-medium text-fg">{actor.email}</span>. Every email also has a link to change these choices.
        </p>
      ) : null}
      <EmailPreferencesForm initial={saved} token={null} />
    </div>
  );
}
