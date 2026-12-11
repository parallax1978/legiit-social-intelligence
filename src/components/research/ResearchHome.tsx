import "server-only";
import Link from "next/link";
import { io } from "next/cache";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { EmptyState, ErrorState, Notice, Skeleton, SkeletonText, Tag } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { TimeAgo } from "@/components/ui/Small";
import { getActor } from "@/lib/auth/actor";
import { requestTime } from "@/lib/auth/clock";
import { loginPath } from "@/lib/auth/redirects";
import { logEvent } from "@/lib/events";
import { isResearchError } from "@/lib/research/errors";
import { getAllowances, listSessions } from "@/lib/research/sessions";
import type { AllowanceLine, AllowanceView, SessionSummary } from "@/lib/research/views";
import { InvestigatePostForm, ResearchComposer, type ComposerLimits } from "./Composer";
import { DeleteResearchButton } from "./SessionActions";
import { summaryStatus, untilWords } from "./wording";

/**
 * /research: the composer, "Investigate a post", today's allowance in plain words, and the
 * customer's past research.
 */

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const PAGE_SIZE = 20;

function one(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : Array.isArray(value) ? (value[0] ?? "") : "";
}

function left(line: AllowanceLine): number | null {
  return line.limit === null ? null : Math.max(line.limit - Math.min(line.used, line.limit), 0);
}

function allowanceWords(a: AllowanceView, now: Date): { text: string; exhausted: boolean; deepExhausted: boolean; resets: string } {
  const resets = untilWords(new Date(a.resetsAt), now);
  const research = left(a.research);
  const deep = left(a.deepResearch);
  const deepExhausted = deep === 0;
  if (research === null) return { text: "You have no daily research limit.", exhausted: false, deepExhausted, resets };
  if (research === 0) {
    return {
      text: `You have used today's ${a.research.limit} research ${a.research.limit === 1 ? "question" : "questions"}. They come back at midnight UTC, ${resets}.`,
      exhausted: true,
      deepExhausted,
      resets,
    };
  }
  const deepPart = deep === null ? "" : deep === 0 ? " You have used today's deep dives." : ` ${deep} of them can be ${deep === 1 ? "a deep dive" : "deep dives"}.`;
  return {
    text: `You can start ${research} more ${research === 1 ? "research question" : "research questions"} today.${deepPart} Your allowance resets at midnight UTC, ${resets}.`,
    exhausted: false,
    deepExhausted,
    resets,
  };
}

export async function ResearchHome({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  await io();
  const actor = await getActor();
  if (!actor) {
    return (
      <EmptyState
        title="Sign in to start research"
        action={
          <ButtonLink href={loginPath({ next: "/research" })} variant="primary">
            Sign in
          </ButtonLink>
        }
      />
    );
  }
  const postUrl = one(params.post).slice(0, 500);
  const ask = one(params.q).slice(0, 2000);

  let allowances: AllowanceView;
  try {
    allowances = await getAllowances(actor);
  } catch (err) {
    await logEvent("warn", "app.research", "Research allowances could not be loaded", { code: err instanceof Error ? err.name : "error" }, "research_page_failed");
    return (
      <ErrorState title="Research didn't load" action={<ReloadButton />}>
        We couldn&apos;t load this page just now. Please try again in a minute.
      </ErrorState>
    );
  }
  const now = requestTime();
  const words = allowanceWords(allowances, now);
  const limits: ComposerLimits = {
    researchExhausted: words.exhausted,
    deepExhausted: words.deepExhausted,
    exhaustedMessage: words.exhausted ? `You can start new research again ${words.resets}.` : null,
    unverified: !actor.emailVerified,
  };

  return (
    <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-12">
      <div className="flex min-w-0 flex-col gap-8">
        {limits.unverified ? (
          <Notice
            tone="caution"
            title="Confirm your email address to start research"
            action={
              <ButtonLink href="/check-email?for=signup" size="sm" variant="secondary">
                Send the link again
              </ButtonLink>
            }
          >
            Research starts once you have confirmed your email address. Use the link in the email we sent you.
          </Notice>
        ) : null}

        <section aria-labelledby="new-research" className="rounded-xl border border-line bg-surface p-5 shadow-xs sm:p-7">
          <h2 id="new-research" className="sr-only">
            New research
          </h2>
          <ResearchComposer limits={limits} initialQuestion={ask} />
        </section>

        <p role="status" className={words.exhausted ? "rounded-md bg-caution-soft px-4 py-3 text-[0.9375rem] text-fg" : "text-[0.9375rem] text-muted"}>
          {words.text}
        </p>

        <section id="investigate" aria-labelledby="investigate-title" className="scroll-mt-24 rounded-xl border border-line bg-surface p-5 sm:p-7">
          <h2 id="investigate-title" className="text-section text-fg">
            Investigate a post
          </h2>
          <p className="mt-1 text-[0.9375rem] text-muted">Paste the link to one post on X. We measure it against its creator&apos;s usual results and find what explains it.</p>
          <div className="mt-5">
            <InvestigatePostForm limits={limits} initialUrl={postUrl} />
          </div>
        </section>
      </div>

      <PastResearch actorCursor={one(params.after)} />
    </div>
  );
}

async function PastResearch({ actorCursor }: { actorCursor: string }) {
  const actor = await getActor();
  if (!actor) return null;
  let page: { items: SessionSummary[]; nextCursor: string | null };
  let expired = false;
  try {
    page = await listSessions(actor, { limit: PAGE_SIZE, cursor: actorCursor || null });
  } catch (err) {
    if (isResearchError(err) && err.code === "invalid_input" && actorCursor) {
      expired = true;
      page = { items: [], nextCursor: null };
    } else {
      await logEvent("warn", "app.research", "Past research could not be listed", { code: err instanceof Error ? err.name : "error" }, "research_page_failed");
      return (
        <aside aria-labelledby="past-research">
          <h2 id="past-research" className="text-section text-fg">
            Your research
          </h2>
          <ErrorState className="mt-4" title="Your research didn't load" action={<ReloadButton />}>
            Please try again in a minute.
          </ErrorState>
        </aside>
      );
    }
  }

  return (
    <aside aria-labelledby="past-research" className="min-w-0">
      <h2 id="past-research" className="text-section text-fg">
        Your research
      </h2>
      {actorCursor ? (
        <p className="mt-1 text-small">
          <Link href="/research" className="font-medium text-accent hover:underline">
            Back to the latest
          </Link>
        </p>
      ) : null}
      {expired ? (
        <Notice tone="neutral" className="mt-4">
          That page of the list is no longer available. <Link href="/research" className="font-medium text-accent hover:underline">Start from the latest</Link>
        </Notice>
      ) : page.items.length === 0 ? (
        <EmptyState className="mt-4 px-5 py-8" title="No research yet">
          Ask your first question and the report will be listed here, ready to read again, follow up, save or share.
        </EmptyState>
      ) : (
        <ul className="mt-4 divide-y divide-line border-y border-line">
          {page.items.map((s) => {
            const status = summaryStatus(s);
            return (
              <li key={s.id} className="flex items-start justify-between gap-3 py-3.5">
                <div className="min-w-0 flex-1">
                  <Link href={`/research/${s.id}`} className="block font-medium text-fg hover:text-accent [overflow-wrap:anywhere]">
                    {s.title}
                  </Link>
                  <p className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-small text-muted">
                    <Tag tone={status.tone}>{status.label}</Tag>
                    {s.isSaved ? <Tag tone="accent">Saved</Tag> : null}
                    <TimeAgo value={s.lastMessageAt} />
                  </p>
                </div>
                <DeleteResearchButton sessionId={s.id} title={s.title} />
              </li>
            );
          })}
        </ul>
      )}
      {page.nextCursor ? (
        <p className="mt-4">
          <ButtonLink href={`/research?after=${encodeURIComponent(page.nextCursor)}`} variant="secondary" size="sm" prefetch={false}>
            Show older research
          </ButtonLink>
        </p>
      ) : null}
    </aside>
  );
}

export function ResearchHomeSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading research" className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-12">
      <div className="flex flex-col gap-8">
        <div className="rounded-xl border border-line p-5 sm:p-7">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="mt-3 h-28 w-full" />
          <div className="mt-6 grid gap-2 sm:grid-cols-3">
            <Skeleton className="h-20" />
            <Skeleton className="h-20" />
            <Skeleton className="h-20" />
          </div>
        </div>
        <SkeletonText lines={1} />
        <div className="rounded-xl border border-line p-5 sm:p-7">
          <SkeletonText lines={3} />
        </div>
      </div>
      <div>
        <Skeleton className="h-6 w-36" />
        <SkeletonText lines={6} className="mt-4" />
      </div>
    </div>
  );
}
