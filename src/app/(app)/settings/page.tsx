import type { Metadata } from "next";
import { Suspense } from "react";
import { focusSummaryOf, groupTimeZones } from "@/components/settings/copy";
import { ProfileForm } from "@/components/settings/ProfileForm";
import { SettingsLoadProblem, SettingsSection, SettingsSkeleton } from "@/components/settings/Section";
import { requireActor } from "@/lib/auth/actor";
import { ensureProfile, getProfile, type Profile } from "@/lib/auth/profile";

export const metadata: Metadata = { title: "Profile · Settings" };

/** Settings → Profile. The heading is static; the form streams in after the session check. */
export default function ProfileSettingsPage() {
  return (
    <SettingsSection
      id="profile"
      title="Profile"
      description="Tell us what you create and for whom. We use it to tailor your research, your daily briefing and your drafts. Only you can see it."
    >
      <Suspense fallback={<SettingsSkeleton fields={4} />}>
        <ProfileSection />
      </Suspense>
    </SettingsSection>
  );
}

function availableTimeZones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return [];
  }
}

async function ProfileSection() {
  const actor = await requireActor();
  let profile: Profile;
  try {
    profile = (await getProfile(actor)) ?? (await ensureProfile(actor));
  } catch {
    return <SettingsLoadProblem title="Your profile didn't load" />;
  }
  return (
    <ProfileForm
      initial={{
        display_name: profile.display_name ?? "",
        business_context: profile.business_context ?? "",
        focus_summary: focusSummaryOf(profile.focus),
        timezone: profile.timezone ?? "",
      }}
      email={actor.email}
      zones={groupTimeZones(availableTimeZones(), profile.timezone)}
    />
  );
}
