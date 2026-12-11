import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { AllowanceList } from "@/components/settings/AllowanceList";
import { SettingsLoadProblem, SettingsSection, SettingsSkeleton } from "@/components/settings/Section";
import { Notice } from "@/components/ui/Basics";
import { requireActor } from "@/lib/auth/actor";
import { listAllowances, type Allowance } from "@/lib/limits";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";

export const metadata: Metadata = { title: "Usage · Settings" };

const LINK = "font-medium text-accent underline-offset-4 hover:underline";

/** Settings → Usage: what the customer has used and has left today. Reading it uses nothing. */
export default function UsageSettingsPage() {
  return (
    <SettingsSection
      id="usage"
      title="Today's allowances"
      description="Your free account includes a daily allowance of research, reports and drafts. Every allowance starts again at midnight UTC."
    >
      <Suspense fallback={<SettingsSkeleton fields={4} />}>
        <Usage />
      </Suspense>
    </SettingsSection>
  );
}

async function Usage() {
  const actor = await requireActor();
  let allowances: Allowance[];
  let policy: Policy;
  try {
    [allowances, policy] = await Promise.all([listAllowances(actor), getPolicy()]);
  } catch {
    return <SettingsLoadProblem title="Your allowances didn't load" />;
  }

  const research = allowances.find((a) => a.kind === "research");
  const bonus = research && research.limit !== null ? Math.max(research.limit - policy.usage.researchPerDay, 0) : 0;
  const perInvite = policy.usage.referralBonusResearch;
  let researchNote: ReactNode = null;
  if (bonus > 0) {
    researchNote = (
      <>
        Includes {bonus.toLocaleString("en-US")} extra a day for people you invited.{" "}
        <Link href="/referrals" className={LINK}>
          See your invites
        </Link>
      </>
    );
  } else if (research && research.limit !== null && perInvite > 0) {
    researchNote = (
      <>
        Get {perInvite.toLocaleString("en-US")} more a day for each friend who joins.{" "}
        <Link href="/referrals" className={LINK}>
          Invite friends
        </Link>
      </>
    );
  }
  const unlimited = allowances.every((a) => a.limit === null);

  return (
    <div className="flex flex-col gap-6">
      {unlimited ? <Notice tone="accent">Your account has no daily limits.</Notice> : null}
      <AllowanceList allowances={allowances} notes={{ research: researchNote }} />
      <div className="flex flex-col gap-2 text-small text-muted">
        <p>Checking this page, or reading research and reports you already have, never uses any of it.</p>
        <p>
          Developer keys can make up to {policy.usage.apiRequestsPerMinute.toLocaleString("en-US")} requests a minute in total, and research they start comes out of the
          same allowances.{" "}
          <Link href="/settings/developer-keys" className={LINK}>
            Manage developer keys
          </Link>
        </p>
      </div>
    </div>
  );
}
