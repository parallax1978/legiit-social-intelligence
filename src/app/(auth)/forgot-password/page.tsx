import type { Metadata } from "next";
import { AuthCard, AuthLink } from "@/components/auth/AuthFrame";
import { ForgotPasswordForm } from "@/components/auth/ForgotPasswordForm";
import { LOGIN_PATH, SIGNUP_PATH } from "@/lib/auth/redirects";

export const metadata: Metadata = {
  title: "Forgot password",
  robots: { index: false, follow: true },
};

export default function ForgotPasswordPage() {
  return (
    <AuthCard
      title="Forgot your password?"
      description="Enter the email address of your account. We will email you a link to choose a new password."
      footer={
        <>
          <p>
            Remembered it? <AuthLink href={LOGIN_PATH}>Sign in</AuthLink>
          </p>
          <p>
            New here? <AuthLink href={SIGNUP_PATH}>Create an account</AuthLink>
          </p>
        </>
      }
    >
      <ForgotPasswordForm />
    </AuthCard>
  );
}
