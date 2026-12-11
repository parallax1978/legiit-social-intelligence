import type { ReactNode } from "react";
import { AuthFrame } from "@/components/auth/AuthFrame";

export default function EmailLayout({ children }: { children: ReactNode }) {
  return <AuthFrame wide>{children}</AuthFrame>;
}
