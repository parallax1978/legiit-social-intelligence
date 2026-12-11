import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import {
  CreatorHeader,
  CreatorHistory,
  GetReportPrompt,
  IndependenceNote,
  PublicCreatorSections,
  SignUpPrompt,
} from "@/components/creators/CreatorParts";
import { currentTime, freshUntil } from "@/components/creators/clock";
import { loadPublicCreator, ownReportsFor, prebuiltCreatorHandles } from "@/components/creators/data";
import { RefreshReportForm, WatchCreatorForm } from "@/components/creators/forms";
import { ReportProgress } from "@/components/creators/ReportProgress";
import { ReportBody } from "@/components/creators/ReportSections";
import { SavePostToggle } from "@/components/saved/SavePostToggle";
import { Notice, SectionHeading, Skeleton, SkeletonText, Tag } from "@/components/ui/Basics";
import { TimeAgo } from "@/components/ui/Small";
import { getActor, type Actor } from "@/lib/auth/actor";
import { parseHandle, profileLink } from "@/lib/creators/handles";
import { getCreatorHistory } from "@/lib/creators/history";
import { getCreatorReport } from "@/lib/creators/report";
import type { CreatorReportView, PublicCreatorView } from "@/lib/creators/types";
import { dateUTC } from "@/lib/format";
import { savedState } from "@/lib/saved";
import { getPolicy } from "@/lib/settings/store";
import { WATCHLIST_LIMITS, listWatchlists } from "@/lib/watchlists";

/**
 * One page per creator, for everyone.
 *
 * - Visitors see the public page when the creator has one (grade, this creator's usual results,
 *   proven examples) and a not-found page otherwise.
 * - A signed-in customer also sees their own report on the account: its progress while it is being
 *   prepared, the full report when it is ready, their tracked history, and "newer report" and
 *   "watch" actions. Customers without a report can ask for one here.
 *
 * Public parts are cached and tagged (src/components/creators/data.ts); private parts are read per
 * request for the customer, through the creators data layer.
 */

const PLACEHOLDER = "__placeholder__";

type Params = Promise<{ handle: string }>;

export async function generateStaticParams(): Promise<{ handle: string }[]> {
  const handles = await prebuiltCreatorHandles();
  return handles.length > 0 ? handles.map((handle) => ({ handle })) : [{ handle: PLACEHOLDER }];
}

function handleFrom(raw: string): string | null {
  if (raw === PLACEHOLDER) return null;
  let value = raw;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return parseHandle(value);
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const handle = handleFrom((await params).handle);
  if (!handle) return { title: "Creator not found", robots: { index: false, follow: false } };
  const creator = await loadPublicCreator(handle);
  if (!creator) return { title: `@${handle}`, robots: { index: false, follow: false } };
  const name = creator.displayName ? `${creator.displayName} (@${creator.handle})` : `@${creator.handle}`;
  const description = creator.grade?.grade
    ? `How ${name}'s public posts on X perform: grade ${creator.grade.grade}, this creator's usual results, and the posts that beat them. Public data only.`
    : `How ${name}'s public posts on X perform: this creator's usual results and the posts that beat them. Public data only.`;
  return {
    title: `${name} on X: creator report`,
    description,
    alternates: { canonical: `/creators/${creator.handle.toLowerCase()}` },
    openGraph: { type: "profile", title: `${name} on X: creator report`, description },
  };
}

export default function CreatorPage({ params }: { params: Params }) {
  return (
    <main className="page-x mx-auto w-full max-w-page flex-1 py-8 sm:py-10">
      <Suspense fallback={<CreatorPageSkeleton />}>
        <CreatorContent params={params} />
      </Suspense>
    </main>
  );
}

async function CreatorContent({ params }: { params: Params }) {
  const handle = handleFrom((await params).handle);
  if (!handle) notFound();
  const [creator, actor] = await Promise.all([loadPublicCreator(handle), getActor()]);
  if (!actor) {
    if (!creator) notFound();
    return <VisitorView creator={creator} />;
  }
  return <CustomerView actor={actor} handle={handle} creator={creator} />;
}

/* ------------------------------------------------------------------------------------------------
 * Visitors
 * ---------------------------------------------------------------------------------------------- */

function VisitorView({ creator }: { creator: PublicCreatorView }) {
  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-col gap-4">
        <CreatorHeader
          handle={creator.handle}
          displayName={creator.displayName}
          bio={creator.bio}
          followers={creator.followers}
          followersObservedAt={creator.followersObservedAt}
          url={creator.url}
        />
        <IndependenceNote handle={creator.handle} />
      </div>
      <PublicCreatorSections creator={creator} />
      <SignUpPrompt handle={creator.handle} />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Signed-in customers
 * ---------------------------------------------------------------------------------------------- */

async function CustomerView({ actor, handle, creator }: { actor: Actor; handle: string; creator: PublicCreatorView | null }) {
  const reports = await ownReportsFor(actor, handle);
  const latest = reports[0] ?? null;
  const latestComplete = reports.find((r) => r.status === "complete") ?? null;
  const [latestView, completeView, history, lists, policy] = await Promise.all([
    latest ? getCreatorReport(actor, latest.id) : Promise.resolve(null),
    latestComplete && latestComplete.id !== latest?.id ? getCreatorReport(actor, latestComplete.id) : Promise.resolve(null),
    latestComplete ? getCreatorHistory(actor, handle) : Promise.resolve(null),
    listWatchlists(actor),
    getPolicy(),
  ]);
  const shown: CreatorReportView | null = latestView?.status === "complete" ? latestView : completeView;
  const report = shown?.report ?? null;
  const inProgress = latestView && (latestView.status === "queued" || latestView.status === "running") ? latestView : null;
  const failed = latestView?.status === "failed" ? latestView : null;
  const saved = report ? await savedState(actor, { postIds: report.top_posts.map((p) => p.post_id) }) : null;

  // After the session read (which already waited for request data), the clock is safe to read.
  const now = currentTime();
  const newerFrom = freshUntil(shown?.completedAt ?? null, policy.cache.gradeFreshHours);
  const upToDate = newerFrom !== null && newerFrom.getTime() > now.getTime();

  const profile = report?.profile;
  const header = creator
    ? { displayName: creator.displayName, bio: creator.bio, followers: creator.followers, followersObservedAt: creator.followersObservedAt, url: creator.url }
    : profile
      ? { displayName: profile.display_name, bio: profile.bio, followers: profile.followers, followersObservedAt: profile.followers_observed_at, url: profile.url }
      : { displayName: null, bio: null, followers: null, followersObservedAt: null, url: profileLink(handle) };

  const shownHandle = creator?.handle ?? report?.handle ?? handle;

  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-col gap-4">
        <CreatorHeader handle={shownHandle} {...header} />
        <IndependenceNote handle={shownHandle} />
      </div>

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-12">
        <div className="flex min-w-0 flex-col gap-12">
          {inProgress ? (
            <section aria-labelledby="report-progress" className="rounded-lg border border-line bg-surface p-5 sm:p-6">
              <h2 id="report-progress" className="text-section text-fg">
                Preparing your report on @{shownHandle}
              </h2>
              <div className="mt-5">
                <ReportProgress reportId={inProgress.id} handle={shownHandle} initial={{ status: inProgress.status, stage: inProgress.stage }} />
              </div>
              {report && shown ? (
                <p className="mt-4 text-small text-muted">Below is your report from {dateUTC(shown.completedAt ?? shown.createdAt)} while the new one is prepared.</p>
              ) : null}
            </section>
          ) : null}

          {failed ? (
            <Notice tone="danger" title="We couldn't finish your latest report" role="alert">
              <p>{failed.error ?? "Something went wrong while preparing it."}</p>
              <div className="mt-3">
                <RefreshReportForm handle={shownHandle} label="Try again" />
              </div>
              {report && shown ? <p className="mt-3 text-small">Below is your earlier report from {dateUTC(shown.completedAt ?? shown.createdAt)}.</p> : null}
            </Notice>
          ) : null}

          {report ? (
            <ReportBody report={report} postActions={(item) => <SavePostToggle postId={item.post_id} initiallySaved={Boolean(saved?.posts[item.post_id])} />} />
          ) : creator ? (
            <>
              {!inProgress && !failed ? (
                <GetReportPrompt handle={shownHandle} action={<RefreshReportForm handle={shownHandle} label="Get the full report" />} />
              ) : null}
              <PublicCreatorSections creator={creator} />
            </>
          ) : !inProgress && !failed ? (
            <GetReportPrompt handle={shownHandle} action={<RefreshReportForm handle={shownHandle} label="Get report" />} />
          ) : null}

          {history && history.reports.length > 0 ? (
            <section aria-labelledby="report-history" className="flex flex-col gap-5">
              <SectionHeading
                title={<span id="report-history">Tracked history</span>}
                description="How the account has changed across your reports on it. Each report measures its own recent posts."
              />
              <CreatorHistory history={history} />
            </section>
          ) : null}
        </div>

        <aside aria-label="Your actions" className="flex flex-col gap-6 lg:sticky lg:top-24 lg:self-start">
          <RailCard title="Your report">
            {shown ? (
              <>
                <p className="text-muted">
                  Ready <TimeAgo value={shown.completedAt ?? shown.createdAt} />.
                  {report?.grade ? (
                    <>
                      {" "}
                      Grade <span className="font-semibold text-fg">{report.grade}</span>, score {report.score}.
                    </>
                  ) : null}
                </p>
                {inProgress ? (
                  <p className="text-small text-subtle">A newer report is being prepared.</p>
                ) : upToDate && newerFrom ? (
                  <p className="text-small text-subtle">Up to date. You can ask for a newer report from {dateUTC(newerFrom)}, once the account has had time to post more.</p>
                ) : (
                  <RefreshReportForm handle={shownHandle} />
                )}
              </>
            ) : inProgress ? (
              <p className="text-muted">Being prepared now. It usually takes a minute or two.</p>
            ) : (
              <p className="text-muted">You haven&apos;t had a report on this account yet.</p>
            )}
            {reports.length > 1 ? (
              <p className="text-small text-subtle">
                {reports.length} reports on this account.{" "}
                <Link href="/creators" className="font-medium text-accent underline-offset-2 hover:underline">
                  All your reports
                </Link>
              </p>
            ) : null}
          </RailCard>

          <RailCard title="Watch this creator">
            <p className="text-small text-muted">Follow @{shownHandle} on a watchlist to see their best new posts in one place.</p>
            <WatchCreatorForm
              handle={shownHandle}
              lists={lists.map((l) => ({ id: l.id, name: l.name, itemCount: l.itemCount }))}
              canCreate={lists.length < WATCHLIST_LIMITS.maxLists}
            />
          </RailCard>

          <RailCard title="Creator rankings">
            {creator?.ranking ? (
              <p className="text-muted">
                <Tag tone="accent">#{creator.ranking.position}</Tag> <span className="ml-1">in the rankings.</span>
              </p>
            ) : (
              <p className="text-small text-muted">Is this your account? Its owner can list it in the public rankings by adding a short code to the bio.</p>
            )}
            <Link href={`/rankings?handle=${encodeURIComponent(shownHandle)}#join`} className="text-small font-medium text-accent underline-offset-2 hover:underline">
              {creator?.ranking ? "See the rankings" : "How to join the rankings"}
            </Link>
          </RailCard>
        </aside>
      </div>
    </div>
  );
}

function RailCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-5">
      <h2 className="text-item text-fg">{title}</h2>
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Loading
 * ---------------------------------------------------------------------------------------------- */

function CreatorPageSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-10">
      <div className="flex gap-4">
        <Skeleton className="size-14 rounded-full" />
        <div className="flex-1">
          <Skeleton className="h-8 w-64 max-w-full" />
          <Skeleton className="mt-3 h-4 w-48" />
          <SkeletonText lines={2} className="mt-4 max-w-2xl" />
        </div>
      </div>
      <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex flex-col gap-8">
          <div className="flex items-center gap-5">
            <Skeleton className="size-20 rounded-lg" />
            <div className="flex-1">
              <Skeleton className="h-6 w-56" />
              <Skeleton className="mt-2 h-4 w-72 max-w-full" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-6 sm:grid-cols-4">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i}>
                <Skeleton className="h-3 w-20" />
                <Skeleton className="mt-2 h-7 w-16" />
              </div>
            ))}
          </div>
          <Skeleton className="h-48" />
        </div>
        <div className="hidden flex-col gap-6 lg:flex">
          <Skeleton className="h-36" />
          <Skeleton className="h-44" />
        </div>
      </div>
    </div>
  );
}
