import "server-only";
import { Suspense, type ReactNode } from "react";
import { MarketingFooter, MarketingHeader } from "@/components/shell/Frames";
import { getActor } from "@/lib/auth/actor";

/**
 * The frame of the public creator pages and rankings: the public header (which offers the
 * dashboard to signed-in visitors), the page, and the public footer. The header starts as the
 * signed-out version so the frame prerenders, then swaps once the session has been read.
 */
export function PublicFrame({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-1 flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:shadow-pop"
      >
        Skip to content
      </a>
      <Suspense fallback={<MarketingHeader />}>
        <ViewerHeader />
      </Suspense>
      <div id="main" className="flex flex-1 flex-col">
        {children}
      </div>
      <MarketingFooter />
    </div>
  );
}

async function ViewerHeader() {
  const actor = await getActor();
  return <MarketingHeader signedIn={actor !== null} />;
}
