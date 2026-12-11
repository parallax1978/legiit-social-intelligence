import type { Metadata } from "next";
import { io } from "next/cache";
import { Suspense } from "react";
import { AuthCard, AuthCardSkeleton, AuthLink } from "@/components/auth/AuthFrame";
import { PasswordForm } from "@/components/auth/PasswordForm";
import { requestTime } from "@/lib/auth/clock";
import { passwordFormMode, type PasswordFormMode } from "@/lib/auth/flows";
import { FORGOT_PASSWORD_PATH, LOGIN_PATH, RESET_PASSWORD_PATH, safeNextPath } from "@/lib/auth/redirects";

export const metadata: Metadata = {
  title: "Choose your password",
  robots: { index: false, follow: false },
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * "Choose your password": the step after confirming an address (new accounts) or opening a
 * password email, and the place to change a password while signed in. Which form appears depends
 * on the session; the server checks again when the form is sent.
 */
export default function ResetPasswordPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <ChoosePassword searchParams={searchParams} />
    </Suspense>
  );
}

const TEXT: Record<PasswordFormMode, { title: string; description: string }> = {
  choose: {
    title: "Choose your password",
    description: "Your email address is confirmed. Choose a password to finish setting up your account.",
  },
  reset: {
    title: "Choose a new password",
    description:
      "For your security, saving a new password also signs you out on your other devices and switches off your API keys. You can create new keys in Settings.",
  },
  change: {
    title: "Change your password",
    description: "Enter your current password, then choose a new one. You will be signed out on your other devices.",
  },
  expired: {
    title: "This link has expired",
    description: "Links in our emails work for one hour. Ask for a new email and use the newest link to choose your password.",
  },
  signed_out: {
    title: "Choose a new password",
    description: "To choose a new password, ask for a password email and press the button in it. The link works for one hour.",
  },
  unavailable: {
    title: "We're busy",
    description: "We're busy, please try again in a minute.",
  },
};

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function ChoosePassword({ searchParams }: { searchParams: SearchParams }) {
  const next = safeNextPath(first((await searchParams).next), "") || null;
  await io();
  const view = await passwordFormMode(requestTime());
  const text = TEXT[view.mode];

  if (view.mode === "choose" || view.mode === "reset" || view.mode === "change") {
    return (
      <AuthCard title={text.title} description={<p>{text.description}</p>}>
        <PasswordForm mode={view.mode} next={next} email={view.email} />
      </AuthCard>
    );
  }

  const retry = next ? `${RESET_PASSWORD_PATH}?next=${encodeURIComponent(next)}` : RESET_PASSWORD_PATH;
  return (
    <AuthCard
      title={text.title}
      description={<p>{text.description}</p>}
      footer={
        view.mode === "unavailable" ? (
          <AuthLink href={retry}>Try again</AuthLink>
        ) : (
          <>
            <AuthLink href={FORGOT_PASSWORD_PATH}>Ask for a new email</AuthLink>
            <AuthLink href={LOGIN_PATH}>Go to sign in</AuthLink>
          </>
        )
      }
    />
  );
}
