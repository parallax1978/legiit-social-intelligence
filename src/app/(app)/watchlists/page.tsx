import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { CreateWatchlistForm } from "@/components/watchlists/forms";
import { Page } from "@/components/shell/Frames";
import { EmptyState, Notice, Skeleton } from "@/components/ui/Basics";
import { TimeAgo } from "@/components/ui/Small";
import { requireActor } from "@/lib/auth/actor";
import { WATCHLIST_LIMITS, listWatchlists } from "@/lib/watchlists";

export const metadata: Metadata = {
  title: "Watchlists",
  robots: { index: false, follow: false },
};

function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** The customer's watchlists: creators and topics to keep an eye on, and what is new on each. */
export default function WatchlistsPage() {
  return (
    <Page title="Watchlists" description="Keep an eye on creators and topics. Open a list to see their best recent posts and newest findings in one place.">
      <Suspense fallback={<ListsSkeleton />}>
        <Lists />
      </Suspense>
    </Page>
  );
}

async function Lists() {
  const actor = await requireActor();
  const lists = await listWatchlists(actor);
  const canCreate = lists.length < WATCHLIST_LIMITS.maxLists;
  return (
    <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <section aria-labelledby="your-lists" className="flex min-w-0 flex-col gap-4">
        <h2 id="your-lists" className="sr-only">
          Your watchlists
        </h2>
        {lists.length === 0 ? (
          <EmptyState title="No watchlists yet">
            Make a watchlist for the creators you learn from, your competitors, or the topics you cover. Add creators from any creator page with
            &ldquo;Watch&rdquo;, or here by handle.
          </EmptyState>
        ) : (
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface">
            {lists.map((list) => (
              <li key={list.id}>
                <Link href={`/watchlists/${list.id}`} className="flex items-center justify-between gap-4 px-5 py-4 transition-colors hover:bg-sunken focus-visible:bg-sunken">
                  <span className="min-w-0">
                    <span className="block truncate text-item text-fg">{list.name}</span>
                    <span className="mt-0.5 block text-small text-muted">
                      {list.itemCount === 0
                        ? "Empty"
                        : [list.creatorCount > 0 ? count(list.creatorCount, "creator") : null, list.topicCount > 0 ? count(list.topicCount, "topic") : null]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                  </span>
                  <TimeAgo value={list.updatedAt} prefix="Changed" className="shrink-0 text-small text-subtle" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <aside aria-labelledby="new-list" className="flex flex-col gap-4 self-start rounded-lg border border-line bg-surface p-5">
        <h2 id="new-list" className="text-item text-fg">
          New watchlist
        </h2>
        {canCreate ? (
          <CreateWatchlistForm nameMax={WATCHLIST_LIMITS.nameMax} defaultName={lists.length === 0 ? "Creators I watch" : ""} />
        ) : (
          <Notice tone="neutral">You have {WATCHLIST_LIMITS.maxLists} watchlists, the most you can keep. Delete one to make another.</Notice>
        )}
        <p className="text-small text-subtle">
          Up to {WATCHLIST_LIMITS.maxLists} watchlists, each with up to {WATCHLIST_LIMITS.maxItems} creators and topics. Only you can see them.
        </p>
      </aside>
    </div>
  );
}

function ListsSkeleton() {
  return (
    <div aria-busy="true" className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex flex-col gap-1 rounded-lg border border-line p-2">
        {Array.from({ length: 3 }, (_, i) => (
          <div key={i} className="px-3 py-3">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="mt-2 h-3 w-28" />
          </div>
        ))}
      </div>
      <Skeleton className="h-48" />
    </div>
  );
}
