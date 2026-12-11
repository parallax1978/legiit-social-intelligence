import type { ReactNode } from "react";
import { AuthFrame } from "@/components/auth/AuthFrame";

export default function EmailLinkLayout({ children }: { children: ReactNode }) {
  return <AuthFrame>{children}</AuthFrame>;
}
