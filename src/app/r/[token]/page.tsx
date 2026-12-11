import type { Metadata } from "next";
import { io } from "next/cache";
import { Suspense } from "react";
import { CallToAction } from "@/components/marketing/CallToAction";
import { MarketingShell } from "@/components/marketing/MarketingShell";
import { SharedCreatorReport, SharedDraftView, SharedResearch, SharedUnavailable } from "@/components/marketing/Shared";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { ErrorState, Skeleton, SkeletonText } from "@/components/ui/Basics";
import { describeError } from "@/lib/errors";
import { getSharedSnapshot, isShareToken, type SharedView } from "@/lib/share";

/**
 * A shared snapshot: research, a creator report or a draft, frozen when it was shared. Shared links
 * are private by intent, so they are never indexed or followed, and the page renders on every
 * request (the owner can switch a link off at any time).
 */

const NOINDEX: Metadata["robots"] = { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } };

export async function generateMetadata({ params }: PageProps<"/r/[token]">): Promise<Metadata> {
  const { token } = await params;
  await io();
  let view: SharedView | null = null;
  if (isShareToken(token)) {
    try {
      view = await getSharedSnapshot(token, { countView: false });
    } catch {
      view = null;
    }
  }
  return {
    title: view ? view.title : "Shared link",
    description: "Shared from Legiit Intelligence: research on what is genuinely working on social media, with the posts behind every claim.",
    robots: NOINDEX,
    referrer: "no-referrer",
  };
}

export default function SharedPage({ params }: PageProps<"/r/[token]">) {
  return (
    <MarketingShell>
      <Suspense fallback={<SharedSkeleton />}>
        <SharedContent params={params} />
      </Suspense>
    </MarketingShell>
  );
}

async function SharedContent({ params }: Pick<PageProps<"/r/[token]">, "params">) {
  const { token } = await params;
  await io();
  let view: SharedView | null;
  try {
    view = await getSharedSnapshot(token);
  } catch (err) {
    console.error("[public-site] shared link could not be loaded", describeError(err));
    return (
      <div className="page-x mx-auto w-full max-w-page py-16">
        <ErrorState title="We could not open this shared link just now" action={<ReloadButton />}>
          This is usually brief. Try again in a moment.
        </ErrorState>
      </div>
    );
  }

  if (!view) {
    return (
      <div className="page-x mx-auto w-full max-w-page">
        <SharedUnavailable />
      </div>
    );
  }

  const snapshot = view.snapshot;
  return (
    <>
      <div className="page-x mx-auto w-full max-w-page py-10 sm:py-14">
        {snapshot.kind === "research" ? (
          <SharedResearch view={view} snapshot={snapshot} />
        ) : snapshot.kind === "draft" ? (
          <SharedDraftView view={view} snapshot={snapshot} />
        ) : (
          <SharedCreatorReport view={view} snapshot={snapshot} />
        )}
      </div>
      <CallToAction
        title="Get research like this on your own subject"
        body="Find the posts that genuinely broke out, see what they have in common, and get original ideas, with the evidence behind every claim."
        action="Create your free account"
      />
    </>
  );
}

function SharedSkeleton() {
  return (
    <div aria-busy="true" className="page-x mx-auto w-full max-w-page py-10 sm:py-14">
      <Skeleton className="h-4 w-32" />
      <Skeleton className="mt-4 h-10 w-full max-w-2xl" />
      <Skeleton className="mt-4 h-4 w-56" />
      <Skeleton className="mt-8 h-16 w-full rounded-lg" />
      <SkeletonText lines={5} className="mt-10 max-w-reading" />
      <p className="sr-only" role="status">
        Loading the shared page
      </p>
    </div>
  );
}
