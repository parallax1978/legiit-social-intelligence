import type { Metadata } from "next";
import { Suspense } from "react";
import { Page } from "@/components/shell/Frames";
import { ResearchHome, ResearchHomeSkeleton } from "@/components/research/ResearchHome";

export const metadata: Metadata = { title: "Research" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** The Research workspace: ask a question, investigate a post, and return to past research. */
export default function ResearchPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Page title="Research" description="Ask a question about what's working on X. We search, measure every post against its creator's usual results, and show you the evidence behind each answer.">
      <Suspense fallback={<ResearchHomeSkeleton />}>
        <ResearchHome searchParams={searchParams} />
      </Suspense>
    </Page>
  );
}
