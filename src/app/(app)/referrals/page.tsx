import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { InviteLink } from "@/components/settings/InviteLink";
import { SettingsLoadProblem, SettingsSection, SettingsSkeleton } from "@/components/settings/Section";
import { Page } from "@/components/shell/Frames";
import { Divider, EmptyState, Notice, Stat } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { requireActor } from "@/lib/auth/actor";
import { ensureProfile } from "@/lib/auth/profile";
import { REFERRAL_COOKIE_MAX_AGE_SECONDS } from "@/lib/auth/proxy-helpers";
import { dateUTC, plural } from "@/lib/format";
import { REFERRAL_STATUS_LABEL, getReferralStats, listReferrals, type ReferralList, type ReferralStats } from "@/lib/referrals/stats";
import { isResearchError } from "@/lib/research/errors";

export const metadata: Metadata = { title: "Invite friends" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const PAGE_SIZE = 25;
const LINK_DAYS = Math.round(REFERRAL_COOKIE_MAX_AGE_SECONDS / 86_400);
const LINK = "font-medium text-accent underline-offset-4 hover:underline";

/**
 * Invite friends: the customer's invite link, how many people opened it, joined and confirmed
 * their email, and the extra research that earns. Counts and dates only: never who joined.
 */
export default function ReferralsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Page title="Invite friends" description="Share your invite link and see how many people joined through it." width="reading">
      <Suspense fallback={<SettingsSkeleton fields={2} />}>
        <Referrals searchParams={searchParams} />
      </Suspense>
    </Page>
  );
}

function one(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.length > 0 && first.length <= 300 ? first : null;
}

async function Referrals({ searchParams }: { searchParams: SearchParams }) {
  const [actor, params] = await Promise.all([requireActor(), searchParams]);
  const cursor = one(params.cursor);
  const load = () => Promise.all([getReferralStats(actor), listReferrals(actor, { limit: PAGE_SIZE, cursor })]);
  let stats: ReferralStats;
  let joined: ReferralList;
  try {
    try {
      [stats, joined] = await load();
    } catch (err) {
      // A brand-new account whose profile (and with it the invite code) has not been made yet.
      if (!(isResearchError(err) && err.code === "not_found")) throw err;
      await ensureProfile(actor);
      [stats, joined] = await load();
    }
  } catch (err) {
    if (isResearchError(err) && err.code === "not_found") {
      return <SettingsLoadProblem title="Your invite link isn't ready yet">Please reload the page in a moment.</SettingsLoadProblem>;
    }
    return <SettingsLoadProblem title="Your invites didn't load" />;
  }

  const counted = Math.min(stats.verified, stats.cap);
  const maxBonus = stats.bonusPerReferral * stats.cap;
  const earning = stats.bonusPerReferral > 0;

  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-col gap-6 rounded-lg border border-line bg-surface px-4 py-5 shadow-xs sm:px-6">
        <InviteLink link={stats.link} />
        <dl className="grid grid-cols-2 gap-x-6 gap-y-5 border-t border-line pt-5 sm:grid-cols-4">
          <Stat label="Visits" value={stats.visits.toLocaleString("en-US")} hint="Times your link was opened" />
          <Stat label="Sign-ups" value={stats.signups.toLocaleString("en-US")} hint="Accounts created" />
          <Stat label="Confirmed" value={stats.verified.toLocaleString("en-US")} hint="Email confirmed" />
          <Stat
            label="Extra research"
            value={earning ? `+${stats.bonusResearchPerDay.toLocaleString("en-US")} a day` : "None"}
            hint={earning ? `Up to +${maxBonus.toLocaleString("en-US")} a day` : "Not offered right now"}
          />
        </dl>
        <BonusProgress stats={stats} counted={counted} maxBonus={maxBonus} />
      </div>

      <SettingsSection id="how-it-works" title="How it works">
        <ol className="flex list-decimal flex-col gap-3 pl-5 text-[0.9375rem] text-muted marker:text-subtle">
          <li>
            <span className="text-fg">A friend opens your link.</span> We count the visit. Lots of visits from the same place within an hour are only partly
            counted, so the number is a guide rather than an exact count.
          </li>
          <li>
            <span className="text-fg">They create a free account</span> in the same browser within {LINK_DAYS} days of opening your link. It then counts as a
            sign-up.
          </li>
          <li>
            <span className="text-fg">They confirm their email address.</span>{" "}
            {earning ? (
              <>
                From then on you get {stats.bonusPerReferral.toLocaleString("en-US")} more research a day, for up to {stats.cap.toLocaleString("en-US")} friends
                (+{maxBonus.toLocaleString("en-US")} a day in all). It is added to your{" "}
                <Link href="/settings/usage" className={LINK}>
                  daily allowance
                </Link>{" "}
                automatically.
              </>
            ) : (
              <>It then counts as confirmed. Invites don&rsquo;t add extra research at the moment; anything you have already earned still shows above.</>
            )}
          </li>
        </ol>
        <p className="text-small text-subtle">
          Each person counts once, and only through one link. Your own account can&rsquo;t use your link. If a friend deletes their account, they no longer count.
          We never show you who joined, only when and whether their email is confirmed.
        </p>
      </SettingsSection>

      <Divider />

      <SettingsSection id="joined" title="People who joined" description={stats.signups > 0 ? plural(stats.signups, "person", "people") + " so far, newest first." : undefined}>
        <JoinedList joined={joined} cursor={cursor} />
      </SettingsSection>
    </div>
  );
}

function BonusProgress({ stats, counted, maxBonus }: { stats: ReferralStats; counted: number; maxBonus: number }) {
  if (stats.bonusPerReferral <= 0) return null;
  if (stats.verified >= stats.cap) {
    return (
      <Notice tone="positive" title="You've earned the full bonus">
        {plural(stats.cap, "friend")} with a confirmed email give you +{maxBonus.toLocaleString("en-US")} research a day, the most invites can earn. You can keep
        sharing your link; more friends won&rsquo;t add more.
      </Notice>
    );
  }
  const share = Math.round((counted / stats.cap) * 100);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-small">
        <p className="text-fg">
          {counted === 0
            ? `Each friend who joins and confirms their email gives you ${stats.bonusPerReferral.toLocaleString("en-US")} more research a day.`
            : `${plural(counted, "friend")} counted so far, of ${stats.cap.toLocaleString("en-US")}.`}
        </p>
        <p className="text-muted nums">
          {counted.toLocaleString("en-US")} of {stats.cap.toLocaleString("en-US")}
        </p>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--text)_8%,transparent)]" aria-hidden="true">
        <div className="h-full rounded-full bg-brand-gradient" style={{ width: `${share}%` }} />
      </div>
    </div>
  );
}

function JoinedList({ joined, cursor }: { joined: ReferralList; cursor: string | null }) {
  if (joined.items.length === 0) {
    return cursor ? (
      <EmptyState title="Nobody else to show" action={<ButtonLink href="/referrals">Back to the newest</ButtonLink>}>
        You have reached the end of the list.
      </EmptyState>
    ) : (
      <EmptyState title="Nobody has joined through your link yet">
        Copy your link above and share it with people who create content. They appear here, with the day they joined, as soon as they sign up.
      </EmptyState>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <ul className="divide-y divide-line border-y border-line" aria-label="People who joined through your link">
        {joined.items.map((item, index) => (
          <li key={`${item.joinedAt}-${index}`} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-3" data-testid="referral-row">
            <span className="text-fg nums">Joined {dateUTC(`${item.joinedAt}T00:00:00Z`)}</span>
            <span className={item.status === "signed_up" ? "text-small text-muted" : "text-small font-medium text-positive"}>
              {REFERRAL_STATUS_LABEL[item.status]}
            </span>
          </li>
        ))}
      </ul>
      {joined.nextCursor || cursor ? (
        <nav aria-label="More people who joined" className="flex flex-wrap gap-3">
          {cursor ? (
            <ButtonLink href="/referrals" variant="ghost" size="sm">
              Back to the newest
            </ButtonLink>
          ) : null}
          {joined.nextCursor ? (
            <ButtonLink href={`/referrals?cursor=${encodeURIComponent(joined.nextCursor)}`} variant="secondary" size="sm">
              Show older
            </ButtonLink>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}
