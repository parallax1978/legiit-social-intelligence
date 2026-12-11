import type { ReactNode } from "react";
import { PublicFrame } from "@/components/creators/PublicFrame";

/** Creator pages are public pages: the public header and footer, for visitors and customers alike. */
export default function CreatorLayout({ children }: { children: ReactNode }) {
  return <PublicFrame>{children}</PublicFrame>;
}
