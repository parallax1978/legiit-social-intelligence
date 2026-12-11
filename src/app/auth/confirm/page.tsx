import type { Metadata } from "next";
import { io } from "next/cache";
import { Suspense } from "react";
import { AuthCard, AuthCardSkeleton, AuthLink } from "@/components/auth/AuthFrame";
import { ConfirmLinkForm } from "@/components/auth/ConfirmLinkForm";
import { checkEmailPath } from "@/lib/auth/check-email";
import { requestTime } from "@/lib/auth/clock";
import { emailLinkParams, verifyEmailLink, type EmailLinkIntent } from "@/lib/auth/links";
import { FORGOT_PASSWORD_PATH, LOGIN_PATH } from "@/lib/auth/redirects";

/**
 * Where every emailed account link lands. Opening the page changes nothing: mail scanners and
 * link previews open links too. It checks the link's signature and age in code (no outside call)
 * only to choose what to show, and offers one button; the link is used when the button is pressed
 * (`./actions.ts`).
 */

export const metadata: Metadata = {
  title: "Confirm",
  robots: { index: false, follow: false },
  // The address carries a one-time token: never send it to another site.
  referrer: "no-referrer",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default function ConfirmPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <ConfirmLink searchParams={searchParams} />
    </Suspense>
  );
}

const STEPS: Record<EmailLinkIntent, { title: string; description: string; button: string }> = {
  confirm: {
    title: "Confirm your email",
    description: "Press the button to confirm that this is your email address. Next, you will choose your password.",
    button: "Confirm my email",
  },
  reset: {
    title: "Choose a new password",
    description: "Press the button to continue. Next, you will choose a new password for your account.",
    button: "Continue",
  },
  reopen: {
    title: "Reopen your account",
    description: "Press the button to confirm your email address and start using Legiit Intelligence again. You will start fresh.",
    button: "Reopen my account",
  },
};

/** Where to ask for a fresh link of the same kind. The intent is only used to pick wording here. */
function newLinkFor(intent: unknown): { href: string; label: string } {
  return intent === "reset"
    ? { href: FORGOT_PASSWORD_PATH, label: "Ask for a new password email" }
    : { href: checkEmailPath("signup"), label: "Ask for a new confirmation email" };
}

async function ConfirmLink({ searchParams }: { searchParams: SearchParams }) {
  const raw = await searchParams;
  const params = emailLinkParams((name) => raw[name]);
  await io();
  const newLink = newLinkFor(params.intent);

  let check: ReturnType<typeof verifyEmailLink> | null;
  try {
    check = verifyEmailLink(params, requestTime());
  } catch {
    check = null;
  }

  if (check === null) {
    return (
      <AuthCard title="We could not open this link" description="Something went wrong on our side. Please try the link again in a few minutes." footer={<AuthLink href={LOGIN_PATH}>Go to sign in</AuthLink>} />
    );
  }
  if (!check.ok) {
    const expired = check.reason === "expired";
    return (
      <AuthCard
        title={expired ? "This link has expired" : "This link is not valid"}
        description={
          expired
            ? "Links in our emails work for one hour. Ask for a new email and use the newest link."
            : "It may have been copied incompletely or is from an older email. Ask for a new email and use the newest link."
        }
        footer={
          <>
            <AuthLink href={newLink.href}>{newLink.label}</AuthLink>
            <AuthLink href={LOGIN_PATH}>Go to sign in</AuthLink>
          </>
        }
      />
    );
  }

  const step = STEPS[check.link.intent];
  return (
    <AuthCard title={step.title} description={step.description} footer={<p>Did not ask for this? You can close this page; nothing changes.</p>}>
      <ConfirmLinkForm params={params} buttonLabel={step.button} newLinkHref={newLink.href} newLinkLabel={newLink.label} />
    </AuthCard>
  );
}
