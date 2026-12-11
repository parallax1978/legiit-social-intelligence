import type { Metadata } from "next";
import { Suspense } from "react";
import { DraftContent, DraftSkeleton } from "./DraftContent";

export const metadata: Metadata = { title: "Your draft" };

/** A draft started from the dashboard ("Draft this"). */
export default function DraftPage({ params }: PageProps<"/today/drafts/[id]">) {
  return (
    <Suspense fallback={<DraftSkeleton />}>
      <DraftContent params={params} />
    </Suspense>
  );
}
