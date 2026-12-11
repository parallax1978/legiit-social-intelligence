import type { ReactNode } from "react";
import { PublicFrame } from "@/components/creators/PublicFrame";

/** The rankings are a public page: the public header and footer, for visitors and customers alike. */
export default function RankingsLayout({ children }: { children: ReactNode }) {
  return <PublicFrame>{children}</PublicFrame>;
}
