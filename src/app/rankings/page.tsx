import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { loadRankings } from "@/components/creators/data";
import { JoinRankings, LeaveRankingsButton } from "@/components/creators/forms";
import { RankingsTable } from "@/components/creators/RankingsTable";
import { EmptyState, SectionHeading, Skeleton, Tag } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { TimeAgo } from "@/components/ui/Small";
import { getActor } from "@/lib/auth/actor";
import { parseHandle } from "@/lib/creators/handles";
import { listMyRankings } from "@/lib/creators/rankings";

export const metadata: Metadata = {
  title: "Creator rankings",
  description:
    "Creators on X ranked by how their public posts perform against their own usual results. Only creators who chose to join are listed.",
  alternates: { canonical: "/rankings" },
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * The public, voluntary rankings: only accounts whose owners joined by putting a personal code in
 * the account's bio. The list is cached for a few minutes; joining and leaving expire it at once.
 */
export default function RankingsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main className="page-x mx-auto w-full max-w-page flex-1 py-10 sm:py-14">
      <header className="max-w-3xl">
        <p className="text-label uppercase text-subtle">Creator rankings</p>
        <h1 className="mt-2 text-title text-fg">Creators whose posts beat their own usual results</h1>
        <p className="mt-3 text-lead text-muted">
          Ranked by score: how strongly and how often an account&apos;s public posts outperform what that account usually achieves, so a smaller
          creator can rank above a much bigger one. Only creators who chose to join are listed.
        </p>
      </header>

      <div className="mt-10 grid grid-cols-1 gap-12 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section aria-labelledby="ranking-list" className="flex min-w-0 flex-col gap-4">
          <h2 id="ranking-list" className="sr-only">
            The rankings
          </h2>
          <Suspense fallback={<RankingsSkeleton />}>
            <RankingList />
          </Suspense>
          <p className="text-small text-subtle">
            Scores come from public posts only and are worked out the same way for every account. A listing shows that someone with access to the
            account&apos;s bio chose to join; it isn&apos;t an endorsement. Legiit Intelligence is independent and not affiliated with the creators listed
            or with X Corp.
          </p>
        </section>

        <aside id="join" aria-labelledby="join-title" className="flex scroll-mt-24 flex-col gap-5 self-start rounded-lg border border-line bg-surface p-5 sm:p-6">
          <SectionHeading
            as="h2"
            title={<span id="join-title">Join the rankings</span>}
            description="Listing is free and only for accounts you run. You can leave whenever you like."
          />
          <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-small text-muted marker:text-subtle">
            <li>Tell us which account is yours. We give you a short personal code.</li>
            <li>Add the code anywhere in the account&apos;s public bio on X.</li>
            <li>Choose &ldquo;Check bio&rdquo;. When we find the code, the account is listed and graded.</li>
          </ol>
          <Suspense fallback={<Skeleton className="h-28" />}>
            <JoinSection searchParams={searchParams} />
          </Suspense>
        </aside>
      </div>
    </main>
  );
}

async function RankingList() {
  const list = await loadRankings();
  if (!list) {
    return (
      <EmptyState title="The rankings are not available right now">
        We couldn&apos;t load the rankings just now. Please try again in a minute.
      </EmptyState>
    );
  }
  if (list.items.length === 0) {
    return (
      <EmptyState
        title="No creators listed yet"
        action={
          <ButtonLink href="#join" variant="primary">
            Be the first to join
          </ButtonLink>
        }
      >
        The rankings only include creators who chose to join. Add your account to be the first one listed.
      </EmptyState>
    );
  }
  return (
    <>
      <RankingsTable items={list.items} />
      {list.nextCursor ? <p className="text-small text-muted">Showing the top {list.items.length} creators.</p> : null}
    </>
  );
}

async function JoinSection({ searchParams }: { searchParams: SearchParams }) {
  const actor = await getActor();
  if (!actor) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-small text-muted">Sign in to get your personal code. It&apos;s free.</p>
        <div className="flex flex-wrap gap-2">
          <ButtonLink href={`/login?next=${encodeURIComponent("/rankings")}`} variant="primary">
            Sign in to join
          </ButtonLink>
          <ButtonLink href="/signup" variant="ghost">
            Create free account
          </ButtonLink>
        </div>
      </div>
    );
  }
  const params = await searchParams;
  const wanted = typeof params.handle === "string" ? (parseHandle(params.handle) ?? "") : "";
  const mine = await listMyRankings(actor);
  const listed = mine.filter((m) => m.status === "listed");
  return (
    <div className="flex flex-col gap-6">
      {!actor.emailVerified ? (
        <p className="text-small text-caution">Confirm your email address first: we only list accounts for customers with a confirmed email.</p>
      ) : null}
      <JoinRankings defaultHandle={wanted} />
      {listed.length > 0 ? (
        <div className="flex flex-col gap-3 border-t border-line pt-5">
          <h3 className="text-item text-fg">Your listed accounts</h3>
          <ul className="flex flex-col gap-4">
            {listed.map((m) => (
              <li key={m.handle} className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Link href={`/creators/${encodeURIComponent(m.handle.toLowerCase())}`} className="font-medium text-fg hover:text-accent">
                    @{m.handle}
                  </Link>
                  {m.grade ? <Tag tone="accent">Grade {m.grade}</Tag> : <Tag>Being graded</Tag>}
                </div>
                <p className="text-small text-subtle">
                  <TimeAgo value={m.optedInAt} prefix="Listed" />
                </p>
                <LeaveRankingsButton handle={m.handle} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function RankingsSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-1 rounded-lg border border-line p-3">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex items-center gap-4 px-2 py-2.5">
          <Skeleton className="h-4 w-6" />
          <Skeleton className="size-8 rounded-full" />
          <Skeleton className="h-4 w-40" />
          <Skeleton className="ml-auto h-4 w-10" />
        </div>
      ))}
    </div>
  );
}
