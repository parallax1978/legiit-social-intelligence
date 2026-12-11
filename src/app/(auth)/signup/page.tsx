import type { Metadata } from "next";
import { AuthCard, AuthLink } from "@/components/auth/AuthFrame";
import { SignUpForm } from "@/components/auth/SignUpForm";
import { LOGIN_PATH } from "@/lib/auth/redirects";

export const metadata: Metadata = {
  title: "Create your account",
  description: "Create your Legiit Intelligence account with your email address.",
};

/**
 * Static page. A referral link (`/signup?ref=CODE`) is remembered by the proxy in the "li_ref"
 * cookie before this page renders; the sign-up action reads it from there.
 */
export default function SignUpPage() {
  return (
    <AuthCard
      title="Create your account"
      description="Start with your email address. We will send you a link to confirm it."
      footer={
        <p>
          Already have an account? <AuthLink href={LOGIN_PATH}>Sign in</AuthLink>
        </p>
      }
    >
      <SignUpForm />
    </AuthCard>
  );
}
