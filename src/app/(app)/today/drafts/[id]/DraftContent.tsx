import "server-only";
import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { EvidenceRefs, Prose } from "@/components/evidence/Prose";
import { EmptyState, ErrorState, Skeleton, SkeletonText, Tag } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { CopyButton, TimeAgo } from "@/components/ui/Small";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { displayableEvidence } from "@/components/today/FindingCard";
import { requireActor } from "@/lib/auth/actor";
import { logEvent } from "@/lib/events";
import { DRAFT_KIND_LABEL, DRAFT_PLATFORM_LABEL } from "@/lib/research/types";
import type { DraftView } from "@/lib/research/views";
import { readDraft } from "../../research";
import { DraftWatcher } from "./DraftWatcher";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function Frame({ children }: { children: ReactNode }) {
  return (
    <main className="page-x mx-auto w-full max-w-reading flex-1 py-8 sm:py-10">
      <ButtonLink href="/today" variant="quiet" size="sm" className="-ml-3" iconLeft={<ArrowLeft className="size-4" aria-hidden="true" />}>
        Back to Today
      </ButtonLink>
      <div className="mt-4">{children}</div>
    </main>
  );
}

/** One of the customer's drafts: being written, ready to copy, or could not be written. */
export async function DraftContent({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const actor = await requireActor();
  if (!UUID.test(id)) return <DraftMissing />;

  let draft: DraftView | null;
  try {
    draft = await readDraft(actor, id);
  } catch (err) {
    await logEvent("warn", "app.today", "A draft could not be loaded", { code: err instanceof Error ? err.name : "error" }, "today_draft_load_failed");
    return (
      <Frame>
        <ErrorState title="This draft didn't load" action={<ReloadButton />}>
          We couldn&apos;t load your draft just now. Nothing is lost — please try again in a minute.
        </ErrorState>
      </Frame>
    );
  }
  if (!draft) return <DraftMissing />;

  const kind = DRAFT_KIND_LABEL[draft.kind];
  const platform = draft.platform ? DRAFT_PLATFORM_LABEL[draft.platform] : null;

  return (
    <Frame>
      <header>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Tag tone="accent">{kind}</Tag>
          {platform ? <span className="text-small text-muted">For {platform}</span> : null}
          <TimeAgo value={draft.createdAt} prefix="Started" className="text-small text-subtle" />
        </div>
        <h1 className="mt-3 text-title text-fg [overflow-wrap:anywhere]">{draft.title}</h1>
      </header>

      {draft.status === "pending" ? <DraftPending draftId={draft.id} /> : null}
      {draft.status === "failed" ? <DraftFailed /> : null}
      {draft.status === "ready" && draft.content ? <DraftReady draft={draft} content={draft.content} /> : null}
      {draft.status === "ready" && !draft.content ? <DraftFailed /> : null}
    </Frame>
  );
}

function DraftMissing() {
  return (
    <Frame>
      <EmptyState
        title="We couldn't find that draft"
        action={
          <ButtonLink href="/today" variant="secondary">
            Go to Today
          </ButtonLink>
        }
      >
        It may have been deleted, or the link is incomplete. Pick an idea on your dashboard and choose &ldquo;Draft this&rdquo; to start a new one.
      </EmptyState>
    </Frame>
  );
}

function DraftPending({ draftId }: { draftId: string }) {
  return (
    <section aria-live="polite" className="mt-8">
      <div className="flex items-center gap-3 rounded-lg border border-line bg-surface px-5 py-4">
        <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full bg-accent animate-pulse-dot" />
        <div>
          <p className="font-medium text-fg">We&apos;re writing your draft</p>
          <p className="text-small text-muted">It builds on the posts behind the idea you chose. This page updates by itself when it is ready.</p>
        </div>
      </div>
      <div aria-hidden="true" className="mt-6 space-y-4">
        <div className="rounded-lg border border-line p-5">
          <Skeleton className="h-4 w-24" />
          <SkeletonText lines={4} className="mt-3" />
        </div>
        <div className="rounded-lg border border-line p-5">
          <Skeleton className="h-4 w-24" />
          <SkeletonText lines={3} className="mt-3" />
        </div>
      </div>
      <DraftWatcher draftId={draftId} />
    </section>
  );
}

function DraftFailed() {
  return (
    <ErrorState
      className="mt-8"
      title="We couldn't write this draft"
      action={
        <ButtonLink href="/today" variant="secondary">
          Choose another idea
        </ButtonLink>
      }
    >
      Something went wrong while writing it. Go back to your dashboard and choose &ldquo;Draft this&rdquo; to try again.
    </ErrorState>
  );
}

function DraftReady({ draft, content }: { draft: DraftView; content: NonNullable<DraftView["content"]> }) {
  const evidence = displayableEvidence(content.evidence);
  const known = new Set(evidence.map((item) => item.alias));
  return (
    <div className="mt-8 space-y-10">
      <section aria-label={`${DRAFT_KIND_LABEL[draft.kind]} to copy`} className="space-y-4">
        {content.items.map((item, i) => (
          <article key={i} className="rounded-lg border border-line bg-surface p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-label uppercase text-muted">{item.label || `Option ${i + 1}`}</h2>
              <CopyButton value={item.body} label="Copy" />
            </div>
            <p className="mt-3 whitespace-pre-wrap break-words text-[1rem] leading-7 text-fg [overflow-wrap:anywhere]">{item.body}</p>
            {item.notes ? (
              <div className="mt-4 border-l-2 border-line pl-3.5">
                <p className="text-small font-medium text-subtle">Notes</p>
                <Prose text={item.notes} knownRefs={known} className="mt-0.5 text-[0.9375rem] leading-6 text-muted" />
              </div>
            ) : null}
            {item.evidence.length > 0 ? <EvidenceRefs refs={item.evidence} knownRefs={known} className="mt-4" /> : null}
          </article>
        ))}
      </section>

      {content.rationale ? (
        <section aria-labelledby="draft-why">
          <h2 id="draft-why" className="text-item text-fg">
            How this uses what we found
          </h2>
          <Prose text={content.rationale} knownRefs={known} className="mt-2 text-muted" />
        </section>
      ) : null}

      {evidence.length > 0 ? (
        <section aria-labelledby="draft-evidence">
          <h2 id="draft-evidence" className="text-item text-fg">
            The posts behind it
          </h2>
          <p className="mt-1 text-small text-muted">Make it your own: the drafts build on these posts, they don&apos;t copy them.</p>
          <div className="mt-4 space-y-3">
            {evidence.map((item) => (
              <PostEvidence key={item.alias} item={item} variant="compact" showAlias className="scroll-mt-24" />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

export function DraftSkeleton() {
  return (
    <main aria-busy="true" aria-label="Loading your draft" className="page-x mx-auto w-full max-w-reading flex-1 py-8 sm:py-10">
      <Skeleton className="h-8 w-32" />
      <Skeleton className="mt-6 h-6 w-24" />
      <Skeleton className="mt-3 h-9 w-3/4" />
      <div className="mt-8 rounded-lg border border-line p-5">
        <SkeletonText lines={4} />
      </div>
    </main>
  );
}
