import Link from "next/link";
import { Search } from "lucide-react";
import { ClassMark } from "@/components/evidence/ClassLabel";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { SavePostToggle } from "@/components/saved/SavePostToggle";
import { buttonClass } from "@/components/ui/Button";
import type { EvidenceItem } from "@/lib/research/types";
import { cn } from "@/lib/ui/cn";
import { ComposeButton } from "./Buttons";
import { EVIDENCE_GROUPS } from "./wording";

/**
 * The posts behind a report, answer or draft. Posts are grouped by the class they earned, groups
 * are never mixed, and a post that earned no class (low reach) is never shown as evidence.
 * Every post carries an anchor scoped to its report, so the [P3] links in that report's text
 * land on it even when several reports share the page.
 */

/** The posts that may be shown as evidence. */
export function displayable(items: readonly EvidenceItem[]): EvidenceItem[] {
  return items.filter((item) => item.classification !== "unqualified");
}

/** Link that starts "Investigate a post" on /research with this post filled in. */
export function investigateHref(url: string): string {
  return `/research?post=${encodeURIComponent(url)}#investigate`;
}

function PostActions({ item, saved, canCreate }: { item: EvidenceItem; saved: boolean; canCreate: boolean }) {
  return (
    <>
      <SavePostToggle postId={item.post_id} initiallySaved={saved} />
      <Link href={investigateHref(item.url)} className={buttonClass("quiet", "sm")} prefetch={false}>
        <Search className="size-4" aria-hidden="true" />
        <span>Investigate</span>
        <span className="sr-only"> this post</span>
      </Link>
      {canCreate ? (
        <ComposeButton mode="create" variant="quiet" text={`Build on ${item.alias} by @${item.handle}: `}>
          Create<span className="sr-only"> content from this post</span>
        </ComposeButton>
      ) : null}
    </>
  );
}

const VISIBLE = 3;

/** A report's evidence list, grouped by class, each post with how we know and its actions. */
export function EvidenceGroups({
  items,
  scope,
  savedPosts,
  canCreate,
  headingId,
}: {
  items: readonly EvidenceItem[];
  scope: string;
  savedPosts: Readonly<Record<string, string>>;
  canCreate: boolean;
  headingId: string;
}) {
  const shown = displayable(items);
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-6">
      <div>
        <h3 id={headingId} className="text-section text-fg">
          The posts behind this
        </h3>
        <p className="mt-1 text-[0.9375rem] text-muted">Each post as we measured it, grouped by what it shows, with a link to the original on X.</p>
      </div>
      {shown.length === 0 ? (
        <p className="rounded-md border border-dashed border-line-strong px-4 py-5 text-[0.9375rem] text-muted">
          We didn&apos;t find posts we could stand behind as evidence for this question. A narrower question or a deep dive may find more.
        </p>
      ) : (
        EVIDENCE_GROUPS.map((group) => {
          const list = shown.filter((item) => item.classification === group.classification);
          if (list.length === 0) return null;
          const groupId = `${headingId}-${group.classification}`;
          const first = list.slice(0, VISIBLE);
          const more = list.slice(VISIBLE);
          const card = (item: EvidenceItem) => (
            <PostEvidence
              key={`${item.alias}-${item.post_id}`}
              item={item}
              showAlias
              scope={scope}
              className="scroll-mt-24"
              actions={<PostActions item={item} saved={item.post_id in savedPosts} canCreate={canCreate} />}
            />
          );
          return (
            <section key={group.classification} aria-labelledby={groupId} className="flex flex-col gap-4">
              <div>
                <h4 id={groupId} className="flex items-center gap-2 text-item text-fg">
                  <ClassMark classification={group.classification} />
                  {group.title}
                  <span className="nums text-small font-normal text-muted">{list.length}</span>
                </h4>
                <p className="mt-1 text-small text-muted">{group.description}</p>
              </div>
              <div className="flex flex-col gap-4">{first.map(card)}</div>
              {more.length > 0 ? (
                <details className="group/more">
                  <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-xs text-small font-medium text-muted hover:text-fg">
                    <Chevron />
                    {more.length === 1 ? `Show 1 more` : `Show ${more.length} more`}
                    <span className="sr-only"> {group.title.toLowerCase()}</span>
                  </summary>
                  <div className="mt-4 flex flex-col gap-4">{more.map(card)}</div>
                </details>
              ) : null}
            </section>
          );
        })
      )}
      <p className="text-small text-subtle">
        Searches of X return samples of posts, not every post: this is what we found and measured. Legiit Intelligence is independent and not affiliated with X Corp.
      </p>
    </section>
  );
}

/** A short list of posts under an answer or a draft (compact cards, scoped anchors). */
export function CompactEvidence({ items, scope, title, note, className }: { items: readonly EvidenceItem[]; scope: string; title: string; note?: string; className?: string }) {
  const shown = displayable(items);
  if (shown.length === 0) return null;
  const first = shown.slice(0, VISIBLE);
  const more = shown.slice(VISIBLE);
  const card = (item: EvidenceItem) => <PostEvidence key={`${item.alias}-${item.post_id}`} item={item} variant="compact" showAlias scope={scope} className="scroll-mt-24" />;
  return (
    <div className={cn("flex flex-col gap-3", className)}>
      <div>
        <p className="text-small font-medium text-fg">{title}</p>
        {note ? <p className="text-small text-muted">{note}</p> : null}
      </div>
      <div className="flex flex-col gap-3">{first.map(card)}</div>
      {more.length > 0 ? (
        <details className="group/more">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-xs text-small font-medium text-muted hover:text-fg">
            <Chevron />
            {more.length === 1 ? "Show 1 more post" : `Show ${more.length} more posts`}
          </summary>
          <div className="mt-3 flex flex-col gap-3">{more.map(card)}</div>
        </details>
      ) : null}
    </div>
  );
}

export function Chevron({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 12 12" className={cn("size-3 shrink-0 transition-transform duration-150 group-open/more:rotate-90", className)} aria-hidden="true">
      <path d="M4.2 2.5 7.8 6 4.2 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
