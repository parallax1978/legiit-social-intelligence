import "server-only";
import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { io } from "next/cache";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { EmptyState, ErrorState, Notice, Skeleton, SkeletonText } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { TimeAgo } from "@/components/ui/Small";
import { getActor } from "@/lib/auth/actor";
import { requestTime } from "@/lib/auth/clock";
import { loginPath } from "@/lib/auth/redirects";
import { logEvent } from "@/lib/events";
import { listDrafts } from "@/lib/research/content";
import { getAllowances, getSessionView } from "@/lib/research/sessions";
import type { DraftView, RunView, SessionView } from "@/lib/research/views";
import { savedState } from "@/lib/saved";
import { findShare } from "@/lib/share";
import { HashReveal, MarkViewed } from "./Buttons";
import { displayable } from "./Evidence";
import { FollowUpComposer } from "./FollowUpComposer";
import { LiveSession } from "./LiveSession";
import { SessionActions } from "./SessionActions";
import { sessionActive, sessionSignature } from "./signature";
import { Turns } from "./Turns";
import { isFinished, untilWords } from "./wording";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Drafts read with the conversation; the polling endpoint reads the same number. */
const DRAFTS_READ = 50;

function Frame({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <main aria-label={label} className="page-x mx-auto w-full max-w-reading flex-1 py-8 sm:py-10">
      <ButtonLink href="/research" variant="quiet" size="sm" className="-ml-3" iconLeft={<ArrowLeft className="size-4" aria-hidden="true" />}>
        All research
      </ButtonLink>
      <div className="mt-4">{children}</div>
    </main>
  );
}

function Missing() {
  return (
    <Frame>
      <EmptyState
        title="We couldn't find that research"
        action={
          <ButtonLink href="/research" variant="secondary">
            Go to Research
          </ButtonLink>
        }
      >
        It may have been deleted, or the link is incomplete. Your research is listed on the Research page.
      </EmptyState>
    </Frame>
  );
}

type Loaded = {
  view: SessionView;
  drafts: DraftView[];
  savedPosts: Record<string, string>;
  share: { url: string; token: string } | null;
  allowances: Awaited<ReturnType<typeof getAllowances>>;
};

function latestFinished(runs: readonly RunView[]): RunView | null {
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (isFinished(run.status) && run.report) return run;
  }
  return null;
}

/** One conversation: its turns, live progress while research runs, and the composer. */
export async function SessionScreen({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  await io();
  const actor = await getActor();
  if (!actor) {
    return (
      <Frame>
        <EmptyState
          title="Sign in to see this research"
          action={
            <ButtonLink href={loginPath({ next: `/research/${id}` })} variant="primary">
              Sign in
            </ButtonLink>
          }
        />
      </Frame>
    );
  }
  if (!UUID.test(id)) return <Missing />;

  let loaded: Loaded | null;
  try {
    const [view, draftPage, allowances] = await Promise.all([getSessionView(actor, id), listDrafts(actor, { sessionId: id, limit: DRAFTS_READ }), getAllowances(actor)]);
    if (!view) {
      loaded = null;
    } else {
      const latest = latestFinished(view.runs);
      const postIds = [...new Set(view.runs.flatMap((r) => (r.report ? displayable(r.report.evidence).map((e) => e.post_id) : [])))];
      const [state, share] = await Promise.all([
        postIds.length > 0 ? savedState(actor, { postIds }) : Promise.resolve(null),
        latest ? findShare(actor, { kind: "research", runId: latest.id }) : Promise.resolve(null),
      ]);
      loaded = { view, drafts: [...draftPage.items].reverse(), savedPosts: state?.posts ?? {}, share, allowances };
    }
  } catch (err) {
    await logEvent("warn", "app.research", "A conversation could not be loaded", { code: err instanceof Error ? err.name : "error" }, "research_page_failed");
    return (
      <Frame>
        <ErrorState title="This research didn't load" action={<ReloadButton />}>
          We couldn&apos;t load it just now. Nothing is lost — please try again in a minute.
        </ErrorState>
      </Frame>
    );
  }
  if (!loaded) return <Missing />;

  const { view, drafts, savedPosts, share, allowances } = loaded;
  const now = requestTime();
  const latest = latestFinished(view.runs);
  const archived = view.status === "archived";
  const canCreate = !archived && latest !== null && latest.report !== null && displayable(latest.report.evidence).length > 0;
  const signature = sessionSignature(view, draftPage(drafts));
  const active = sessionActive(view, drafts);

  return (
    <Frame label={view.title}>
      <header className="flex flex-col gap-4 border-b border-line pb-6">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0">
            <p className="text-small font-semibold text-accent">Research</p>
            <h1 className="mt-1 text-title text-fg [overflow-wrap:anywhere]">{view.title}</h1>
            <p className="mt-2 text-small text-muted">
              <TimeAgo value={view.createdAt} prefix="Started" />
            </p>
          </div>
          <SessionActions sessionId={view.id} title={view.title} isSaved={view.isSaved} shareRunId={latest?.id ?? null} initialShare={share} />
        </div>
        {archived ? (
          <Notice tone="neutral" title="This research is archived">
            You can read it, share it and delete it. To keep researching, start a new question.
          </Notice>
        ) : null}
      </header>

      <LiveSession sessionId={view.id} signature={signature} active={active}>
        <HashReveal />
        <div className="mt-8 flex flex-col gap-12">
          <Turns view={view} drafts={drafts} latestReportId={latest?.id ?? null} canCreate={canCreate} savedPosts={savedPosts} />
          <FollowUpComposer
            sessionId={view.id}
            busy={view.busy !== null}
            canCreate={canCreate}
            archived={archived}
            followUps={allowances.followUps}
            drafts={allowances.drafts}
            resetWords={untilWords(new Date(allowances.resetsAt), now)}
          />
        </div>
        {latest ? <MarkViewed runId={latest.id} /> : null}
      </LiveSession>
    </Frame>
  );
}

/** The signature is computed over drafts newest first, as the polling endpoint reads them. */
function draftPage(chronological: readonly DraftView[]): DraftView[] {
  return [...chronological].reverse();
}

export function SessionSkeleton() {
  return (
    <main aria-busy="true" aria-label="Loading your research" className="page-x mx-auto w-full max-w-reading flex-1 py-8 sm:py-10">
      <Skeleton className="h-8 w-32" />
      <Skeleton className="mt-6 h-4 w-20" />
      <Skeleton className="mt-3 h-9 w-4/5" />
      <Skeleton className="mt-3 h-4 w-40" />
      <div className="mt-10 rounded-lg bg-sunken p-5">
        <SkeletonText lines={2} />
      </div>
      <div className="mt-8 rounded-lg border border-line p-5">
        <SkeletonText lines={5} />
      </div>
      <div className="mt-8 rounded-lg border border-line p-5">
        <SkeletonText lines={3} />
      </div>
    </main>
  );
}
