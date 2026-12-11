import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Suspense } from "react";
import { AuthCard, AuthCardSkeleton, AuthLink } from "@/components/auth/AuthFrame";
import { ResendEmailForm } from "@/components/auth/ResendEmailForm";
import { Divider } from "@/components/ui/Basics";
import { PENDING_EMAIL_COOKIE, readCheckEmailKind, readPendingEmail, type CheckEmailKind } from "@/lib/auth/check-email";
import { FORGOT_PASSWORD_PATH, LOGIN_PATH, SIGNUP_PATH } from "@/lib/auth/redirects";

export const metadata: Metadata = {
  title: "Check your email",
  robots: { index: false, follow: false },
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * After sign-up or "Forgot password". It reads the same whether or not the address has an
 * account: the email we sent says what applies.
 */
export default function CheckEmailPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <CheckEmail searchParams={searchParams} />
    </Suspense>
  );
}

const TEXT: Record<CheckEmailKind, { title: string; body: string; again: string }> = {
  signup: {
    title: "Check your email",
    body: "We have sent you an email. Open it and press the button to confirm your address; then you will choose your password. The link works for one hour.",
    again: "Use a different email address",
  },
  reset: {
    title: "Check your email",
    body: "If there is an account for the address you entered, we have sent it a link to choose a new password. The link works for one hour.",
    again: "Try a different email address",
  },
};

async function CheckEmail({ searchParams }: { searchParams: SearchParams }) {
  const kind = readCheckEmailKind((await searchParams).for);
  const email = readPendingEmail((await cookies()).get(PENDING_EMAIL_COOKIE)?.value);
  const text = TEXT[kind];

  return (
    <AuthCard
      title={text.title}
      description={<p>{text.body}</p>}
      footer={
        <>
          <AuthLink href={kind === "reset" ? FORGOT_PASSWORD_PATH : SIGNUP_PATH}>{text.again}</AuthLink>
          <AuthLink href={LOGIN_PATH}>Back to sign in</AuthLink>
        </>
      }
    >
      <ul className="flex list-disc flex-col gap-1.5 pl-5 text-muted">
        <li>It can take a minute or two to arrive.</li>
        <li>Look in your spam or promotions folder.</li>
        <li>Only the newest link works if you asked more than once.</li>
      </ul>
      <Divider className="my-6" />
      <p className="mb-4 font-medium text-fg">Nothing arrived?</p>
      <ResendEmailForm kind={kind} email={email} />
    </AuthCard>
  );
}
