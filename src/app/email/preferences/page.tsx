import type { Metadata } from "next";
import { Suspense } from "react";
import { AuthCard, AuthCardSkeleton, AuthLink } from "@/components/auth/AuthFrame";
import { EmailPreferencesForm } from "@/components/auth/EmailPreferencesForm";
import { Notice } from "@/components/ui/Basics";
import { getActor } from "@/lib/auth/actor";
import { EMAIL_PREFERENCES_PATH, loginPath } from "@/lib/auth/redirects";
import { readEmailPreferences, type EmailPreferences } from "@/lib/email/preferences";
import { verifyUnsubscribeToken, type UnsubscribeCategory, type UnsubscribeClaim } from "@/lib/email/unsubscribe";

export const metadata: Metadata = {
  title: "Email preferences",
  robots: { index: false, follow: false },
  // Opened from an email, the address carries the customer's unsubscribe token.
  referrer: "no-referrer",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Choose which optional emails to receive. Opened from the "Unsubscribe" link of an email (with
 * its signed token, no sign-in needed) or by a signed-in customer. Opening the page changes
 * nothing; the customer presses "Save preferences".
 */
export default function EmailPreferencesPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <Preferences searchParams={searchParams} />
    </Suspense>
  );
}

const CATEGORY_NAMES: Record<UnsubscribeCategory, string> = {
  research_complete: "\"Research is ready\" emails",
  digest: "the summary emails",
  content_alerts: "breakout alerts",
  product_updates: "product news",
  all: "all of these emails",
};

/** The form starts with the category from the link already switched off; saving makes it so. */
function withCategoryOff(prefs: EmailPreferences, category: UnsubscribeCategory): EmailPreferences {
  switch (category) {
    case "research_complete":
      return { ...prefs, researchComplete: false };
    case "digest":
      return { ...prefs, digest: "off" };
    case "content_alerts":
      return { ...prefs, contentAlerts: false };
    case "product_updates":
      return { ...prefs, productUpdates: false };
    case "all":
      return { ...prefs, unsubscribedAll: true };
  }
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function readClaim(token: string | undefined): UnsubscribeClaim | null {
  if (!token) return null;
  try {
    return verifyUnsubscribeToken(token);
  } catch {
    return null;
  }
}

const SIGN_IN_HREF = loginPath({ next: EMAIL_PREFERENCES_PATH });

function Busy() {
  return (
    <AuthCard
      title="Email preferences"
      description={<p>We could not load your preferences just now. Please try again in a minute.</p>}
      footer={<AuthLink href={EMAIL_PREFERENCES_PATH}>Try again</AuthLink>}
    />
  );
}

async function Preferences({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const token = first(params.token);
  const claim = readClaim(token);

  if (token !== undefined || first(params.notice) === "invalid_link") {
    if (!claim || !token) {
      return (
        <AuthCard
          title="This link is not valid"
          description={<p>It may have been copied incompletely. Sign in to choose which emails we send you.</p>}
          footer={<AuthLink href={SIGN_IN_HREF}>Sign in</AuthLink>}
        />
      );
    }
    let saved: EmailPreferences;
    try {
      saved = await readEmailPreferences(claim.userId);
    } catch {
      return <Busy />;
    }
    return (
      <AuthCard title="Email preferences" description={<p>Choose which emails we send you.</p>}>
        <Notice tone="caution" className="mb-6">
          To stop {CATEGORY_NAMES[claim.category]}, press &ldquo;Save preferences&rdquo;. Nothing changes until you do.
        </Notice>
        <EmailPreferencesForm initial={withCategoryOff(saved, claim.category)} token={token} />
      </AuthCard>
    );
  }

  const actor = await getActor();
  if (!actor) {
    return (
      <AuthCard
        title="Email preferences"
        description={<p>Sign in to choose which emails we send you. Every email we send also has a link to this page.</p>}
        footer={<AuthLink href={SIGN_IN_HREF}>Sign in</AuthLink>}
      />
    );
  }
  let saved: EmailPreferences;
  try {
    saved = await readEmailPreferences(actor.userId);
  } catch {
    return <Busy />;
  }
  return (
    <AuthCard title="Email preferences" description={<p>Choose which emails we send you.</p>}>
      <EmailPreferencesForm initial={saved} token={null} />
    </AuthCard>
  );
}
