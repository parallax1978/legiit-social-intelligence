import type { ReactNode } from "react";
import { AuthFrame } from "@/components/auth/AuthFrame";

/** Sign up, sign in, check your email, forgot and choose password: one centred card under the logo. */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return <AuthFrame>{children}</AuthFrame>;
}
