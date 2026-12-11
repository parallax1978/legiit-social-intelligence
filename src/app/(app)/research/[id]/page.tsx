import type { Metadata } from "next";
import { Suspense } from "react";
import { SessionScreen, SessionSkeleton } from "@/components/research/SessionScreen";

export const metadata: Metadata = { title: "Research" };

/** One research conversation: the question, live progress, the report, follow-ups and drafts. */
export default function ResearchSessionPage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<SessionSkeleton />}>
      <SessionScreen params={params} />
    </Suspense>
  );
}
