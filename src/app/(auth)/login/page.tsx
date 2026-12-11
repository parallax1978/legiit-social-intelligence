import type { Metadata } from "next";
import { Suspense } from "react";
import { AuthCard, AuthCardSkeleton, AuthLink } from "@/components/auth/AuthFrame";
import { SignInForm } from "@/components/auth/SignInForm";
import { Notice } from "@/components/ui/Basics";
import { FORGOT_PASSWORD_PATH, SIGNUP_PATH, readLoginNotice, safeNextPath, type LoginNotice } from "@/lib/auth/redirects";

export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in to Legiit Intelligence.",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default function LoginPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <SignIn searchParams={searchParams} />
    </Suspense>
  );
}

const NOTICES: Record<LoginNotice, { tone: "neutral" | "positive" | "caution"; text: string; next?: { href: string; label: string } }> = {
  link_expired: {
    tone: "caution",
    text: "That link has expired or was already used. Ask for a new email and use the newest link.",
    next: { href: FORGOT_PASSWORD_PATH, label: "Ask for a new email" },
  },
  confirm_email: {
    tone: "caution",
    text: "Please confirm your email address first. Open the email we sent you and press the button in it.",
  },
  signed_out: { tone: "neutral", text: "You have signed out." },
  password_updated: { tone: "positive", text: "Your password has been changed. Sign in with your new password." },
  account_deleted: { tone: "neutral", text: "Your account has been deleted." },
  account_closed: {
    tone: "neutral",
    text: "Your Legiit Intelligence account is closed and your data here has been deleted. Your email address and password still work for the other Legiit service.",
  },
  choose_password: {
    tone: "caution",
    text: "To finish setting up your account, open the newest email from us and press the button to choose your password.",
    next: { href: FORGOT_PASSWORD_PATH, label: "Send me a new email" },
  },
};

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function SignIn({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const notice = readLoginNotice(first(params.notice));
  // Only paths on this site; anything else is dropped here and refused again by the server.
  const next = safeNextPath(first(params.next), "") || null;
  const shown = notice ? NOTICES[notice] : null;

  return (
    <AuthCard
      title="Sign in"
      description="Welcome back. Sign in with your email address and password."
      footer={
        <p>
          New here? <AuthLink href={SIGNUP_PATH}>Create an account</AuthLink>
        </p>
      }
    >
      {shown ? (
        <Notice tone={shown.tone} className="mb-6">
          <p>{shown.text}</p>
          {shown.next ? (
            <p className="mt-1.5">
              <AuthLink href={shown.next.href}>{shown.next.label}</AuthLink>
            </p>
          ) : null}
        </Notice>
      ) : null}
      <SignInForm next={next} />
    </AuthCard>
  );
}
