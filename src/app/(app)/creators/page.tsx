import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { ReportListItem } from "@/components/creators/CreatorParts";
import { CreatorLookupForm } from "@/components/creators/forms";
import { Page } from "@/components/shell/Frames";
import { EmptyState, Notice, SectionHeading, Skeleton, Tag } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { requireActor } from "@/lib/auth/actor";
import { listCreatorReports } from "@/lib/creators/report";
import type { CreatorReportSummary } from "@/lib/creators/types";
import { checkAllowance } from "@/lib/limits/usage";

export const metadata: Metadata = {
  title: "Creator reports",
  robots: { index: false, follow: false },
};

/** Reports read per page of the customer's list; each account shows once per page. */
const PAGE_SIZE = 100;

const PLATFORMS: { name: string; live: boolean }[] = [
  { name: "X", live: true },
  { name: "Facebook", live: false },
  { name: "Instagram", live: false },
  { name: "TikTok", live: false },
  { name: "YouTube", live: false },
];

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * The creator report tool: enter any public X handle or profile link and get a report on the
 * account's public posts. Below, the customer's own reports.
 */
export default function CreatorsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Page
      title="Creator reports"
      description="See how any public X account really performs: what it usually achieves, how often its posts break out, and what its best posts have in common."
    >
      <div className="grid grid-cols-1 gap-12 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-12">
          <section aria-labelledby="new-report" className="flex flex-col gap-5 rounded-lg border border-line bg-surface p-5 sm:p-6">
            <h2 id="new-report" className="text-section text-fg">
              Get a report
            </h2>
            <CreatorLookupForm />
            <ul aria-label="Platforms" className="flex flex-wrap items-center gap-2">
              {PLATFORMS.map((p) => (
                <li key={p.name}>
                  {p.live ? (
                    <Tag tone="accent">{p.name}</Tag>
                  ) : (
                    <Tag>
                      {p.name} · In development
                    </Tag>
                  )}
                </li>
              ))}
            </ul>
            <Suspense fallback={<Skeleton className="h-5 w-72 max-w-full" />}>
              <AllowanceLine />
            </Suspense>
            <p className="text-small text-subtle">
              Public data only: we read the account&apos;s public posts and profile, never private analytics. Legiit Intelligence is independent and not
              affiliated with the creators you look up or with X Corp. Entering a handle does not claim ownership of the account.
            </p>
          </section>

          <section aria-labelledby="your-reports" className="flex flex-col gap-4">
            <SectionHeading title={<span id="your-reports">Your reports</span>} description="Newest first. Open one to see the full report and how the account has changed." />
            <Suspense fallback={<ReportListSkeleton />}>
              <YourReports searchParams={searchParams} />
            </Suspense>
          </section>
        </div>

        <aside aria-label="About creator reports" className="flex flex-col gap-6">
          <div className="flex flex-col gap-3 rounded-lg border border-line p-5">
            <h2 className="text-item text-fg">What a report shows</h2>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-small text-muted marker:text-subtle">
              <li>This creator&apos;s usual results, worked out from their own recent posts</li>
              <li>How consistent they are, and how often a post breaks out</li>
              <li>What their best posts have in common, with the posts as evidence</li>
              <li>How the account changes each time you get a newer report</li>
            </ul>
          </div>
          <div className="flex flex-col gap-3 rounded-lg border border-line p-5">
            <h2 className="text-item text-fg">Creator rankings</h2>
            <p className="text-small text-muted">A public list of creators who chose to join by adding a short code to their bio.</p>
            <div>
              <ButtonLink href="/rankings" variant="secondary" size="sm">
                See the rankings
              </ButtonLink>
            </div>
          </div>
        </aside>
      </div>
    </Page>
  );
}

async function AllowanceLine() {
  const actor = await requireActor();
  const allowance = await checkAllowance(actor, "grades");
  if (allowance.limit === null) return null;
  if (!allowance.allowed) {
    return (
      <Notice tone="caution" role="status">
        {allowance.message ?? "You've used today's creator reports. You can get more tomorrow."}
      </Notice>
    );
  }
  return (
    <p className="text-small text-muted">
      <span className="font-semibold text-fg">{allowance.remaining ?? 0}</span> of {allowance.limit} creator reports left today.
    </p>
  );
}

/** One line per account on this page of reports: the newest report, and how many there are. */
function groupByHandle(items: CreatorReportSummary[]): { latest: CreatorReportSummary; count: number }[] {
  const groups = new Map<string, { latest: CreatorReportSummary; count: number }>();
  for (const item of items) {
    const key = item.handle.toLowerCase();
    const group = groups.get(key);
    if (group) group.count += 1;
    else groups.set(key, { latest: item, count: 1 });
  }
  return [...groups.values()];
}

async function YourReports({ searchParams }: { searchParams: SearchParams }) {
  const actor = await requireActor();
  const params = await searchParams;
  const cursor = typeof params.cursor === "string" ? params.cursor : null;
  const list = await listCreatorReports(actor, { limit: PAGE_SIZE, cursor });
  const groups = groupByHandle(list.items);

  if (groups.length === 0) {
    if (cursor) {
      return (
        <EmptyState title="No more reports" action={<ButtonLink href="/creators">Back to your newest reports</ButtonLink>}>
          You&apos;ve reached the end of your reports.
        </EmptyState>
      );
    }
    return (
      <EmptyState title="No reports yet">
        Enter a handle above to get your first report. Try a creator you admire, a competitor, or your own account.
      </EmptyState>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface px-2">
        {groups.map(({ latest, count }) => (
          <ReportListItem key={latest.id} report={latest} more={count > 1 ? count - 1 : 0} />
        ))}
      </ul>
      {cursor || list.nextCursor ? (
        <nav aria-label="More reports" className="flex flex-wrap gap-3">
          {cursor ? (
            <Link href="/creators" className="text-small font-medium text-accent underline-offset-2 hover:underline">
              Newest reports
            </Link>
          ) : null}
          {list.nextCursor ? (
            <Link href={`/creators?cursor=${encodeURIComponent(list.nextCursor)}`} className="text-small font-medium text-accent underline-offset-2 hover:underline">
              Older reports
            </Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}

function ReportListSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-1 rounded-lg border border-line p-2">
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-3 py-3">
          <Skeleton className="size-8 rounded-full" />
          <div className="flex-1">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="mt-1.5 h-3 w-24" />
          </div>
          <Skeleton className="h-5 w-12" />
        </div>
      ))}
    </div>
  );
}
