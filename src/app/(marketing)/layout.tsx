import type { ReactNode } from "react";
import { MarketingShell } from "@/components/marketing/MarketingShell";

/** Public pages: the marketing header and footer around each page. */
export default function MarketingLayout({ children }: { children: ReactNode }) {
  return <MarketingShell>{children}</MarketingShell>;
}
