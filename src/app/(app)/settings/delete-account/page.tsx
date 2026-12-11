import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { DeleteAccountForm } from "@/components/auth/DeleteAccountForm";
import { SettingsLoadProblem, SettingsSection, SettingsSkeleton } from "@/components/settings/Section";
import { requireActor } from "@/lib/auth/actor";
import { accountDeletionPlan, type AccountDeletionPlan } from "@/lib/auth/flows";

export const metadata: Metadata = { title: "Delete your account · Settings" };

/**
 * What deleting goes on to do that the plan from the accounts layer does not spell out
 * (src/lib/auth/flows.ts, purgeCustomerData): shared links are deleted first, referrals in both
 * directions are removed, and the shared library is not part of anyone's account.
 */
const ALSO_HAPPENS = [
  "Public links you shared to your research, reports or drafts stop working.",
  "Your invite link stops working, and the people you invited are no longer linked to you.",
  "Posts and creators in our public library are not part of your account, so they stay.",
];

/** Settings → Security → Delete your account. The password is asked for again. */
export default function DeleteAccountPage() {
  return (
    <SettingsSection id="delete-account" title="Delete your account" description="Read what will happen, then type your password to confirm.">
      <Suspense fallback={<SettingsSkeleton fields={1} />}>
        <DeleteSection />
      </Suspense>
      <p className="text-small text-muted">
        Changed your mind?{" "}
        <Link href="/settings/security" className="font-medium text-accent underline-offset-4 hover:underline">
          Back to security settings
        </Link>
      </p>
    </SettingsSection>
  );
}

async function DeleteSection() {
  const actor = await requireActor();
  let plan: AccountDeletionPlan;
  try {
    plan = await accountDeletionPlan(actor);
  } catch {
    return <SettingsLoadProblem title="This page didn't load">We couldn&rsquo;t prepare this just now. Nothing has been deleted. Please try again in a moment.</SettingsLoadProblem>;
  }
  return (
    <div className="rounded-lg border border-[color-mix(in_srgb,var(--danger)_30%,transparent)] bg-surface px-5 py-6 sm:px-6">
      <DeleteAccountForm plan={{ mode: plan.mode, summary: plan.summary, details: [...plan.details, ...ALSO_HAPPENS] }} />
    </div>
  );
}
