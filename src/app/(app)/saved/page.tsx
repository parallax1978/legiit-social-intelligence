import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { SaveByLinkForm } from "@/components/saved/SaveByLinkForm";
import { SavedItemCard } from "@/components/saved/SavedItemCard";
import { Page } from "@/components/shell/Frames";
import { EmptyState, ErrorState, Skeleton, SkeletonText } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { Input } from "@/components/ui/Field";
import { requireActor } from "@/lib/auth/actor";
import { isResearchError } from "@/lib/research/errors";
import { SAVED_KINDS, SAVED_KIND_LABEL, SAVED_LIMITS, isSavedKind, listSaved, listTags, type SavedKind } from "@/lib/saved";
import { cn } from "@/lib/ui/cn";

export const metadata: Metadata = {
  title: "Saved",
  robots: { index: false, follow: false },
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

type Filters = { kind: SavedKind | null; tag: string | null; q: string | null; cursor: string | null };

const KIND_TABS: { kind: SavedKind | null; label: string }[] = [
  { kind: null, label: "Everything" },
  ...SAVED_KINDS.map((kind) => ({ kind, label: SAVED_KIND_LABEL[kind] })),
];

function one(value: string | string[] | undefined, max: number): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed === "" ? null : trimmed.slice(0, max);
}

function readFilters(params: Record<string, string | string[] | undefined>): Filters {
  const kind = one(params.kind, 20);
  return {
    kind: kind && isSavedKind(kind) ? kind : null,
    tag: one(params.tag, SAVED_LIMITS.tagMax * 2),
    q: one(params.q, 200),
    cursor: one(params.cursor, 500),
  };
}

/** A link to this page with the given filters (the page of results always starts again). */
function savedHref(filters: Partial<Filters>): string {
  const params = new URLSearchParams();
  if (filters.kind) params.set("kind", filters.kind);
  if (filters.tag) params.set("tag", filters.tag);
  if (filters.q) params.set("q", filters.q);
  if (filters.cursor) params.set("cursor", filters.cursor);
  const query = params.toString();
  return query ? `/saved?${query}` : "/saved";
}

/**
 * The Saved library: every post, finding, research conversation and draft the customer kept, with
 * their notes and tags, filters and search, and saving a post straight from its link.
 */
export default function SavedPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Page title="Saved" description="Posts, findings, research and drafts you kept, with your notes and tags. Only you can see your library.">
      <div className="flex flex-col gap-10">
        <details className="group rounded-lg border border-line bg-surface">
          <summary className="flex cursor-pointer select-none items-center justify-between gap-4 rounded-lg px-5 py-4 text-item text-fg hover:bg-sunken">
            Save a post from its link
            <span aria-hidden="true" className="text-small font-normal text-muted group-open:hidden">
              Open
            </span>
          </summary>
          <div className="border-t border-line p-5">
            <SaveByLinkForm noteMax={SAVED_LIMITS.noteMax} tagMax={SAVED_LIMITS.tagMax} maxTags={SAVED_LIMITS.maxTags} />
          </div>
        </details>
        <Suspense fallback={<LibrarySkeleton />}>
          <Library searchParams={searchParams} />
        </Suspense>
      </div>
    </Page>
  );
}

async function Library({ searchParams }: { searchParams: SearchParams }) {
  const actor = await requireActor();
  const filters = readFilters(await searchParams);
  const filtered = Boolean(filters.kind || filters.tag || filters.q);

  let page;
  try {
    page = await listSaved(actor, { kind: filters.kind ?? undefined, tag: filters.tag ?? undefined, q: filters.q ?? undefined, limit: SAVED_LIMITS.pageDefault, cursor: filters.cursor });
  } catch (err) {
    if (isResearchError(err) && err.code === "invalid_input") {
      return (
        <ErrorState title="We couldn't show that page of your library" action={<ButtonLink href="/saved">Start from the newest</ButtonLink>}>
          The link may be out of date. Your saved items are all still there.
        </ErrorState>
      );
    }
    throw err;
  }
  const tags = await listTags(actor);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-4">
        <nav aria-label="Filter by kind" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1">
          {KIND_TABS.map((tab) => {
            const active = tab.kind === filters.kind;
            return (
              <Link
                key={tab.label}
                href={savedHref({ kind: tab.kind, tag: filters.tag, q: filters.q })}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "inline-flex h-9 shrink-0 items-center rounded-md px-3 text-[0.9375rem] font-medium transition-colors",
                  active ? "bg-accent-soft text-accent" : "text-muted hover:bg-sunken hover:text-fg",
                )}
              >
                {tab.label}
              </Link>
            );
          })}
        </nav>

        <form action="/saved" method="get" role="search" className="flex flex-col gap-2 sm:flex-row">
          {filters.kind ? <input type="hidden" name="kind" value={filters.kind} /> : null}
          {filters.tag ? <input type="hidden" name="tag" value={filters.tag} /> : null}
          <label htmlFor="saved-search" className="sr-only">
            Search your saved items
          </label>
          <Input id="saved-search" name="q" type="search" defaultValue={filters.q ?? ""} placeholder="Search notes, tags, titles and post text" className="sm:max-w-md" />
          <button type="submit" className="inline-flex h-11 items-center justify-center rounded-md border border-line-strong bg-surface px-4 text-[0.9375rem] font-medium text-fg shadow-xs hover:bg-sunken">
            Search
          </button>
        </form>

        {tags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-small text-subtle">Tags</span>
            {tags.map((t) => {
              const active = filters.tag === t.tag;
              return (
                <Link
                  key={t.tag}
                  href={savedHref({ kind: filters.kind, q: filters.q, tag: active ? null : t.tag })}
                  aria-current={active ? "true" : undefined}
                  className={cn(
                    "inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-small font-medium transition-colors",
                    active ? "bg-accent text-white" : "bg-sunken text-muted hover:text-fg",
                  )}
                >
                  #{t.tag}
                  <span className={cn("nums", active ? "text-white/80" : "text-subtle")}>{t.count}</span>
                  {active ? <span className="sr-only"> (selected, choose to clear)</span> : null}
                </Link>
              );
            })}
          </div>
        ) : null}

        {filtered ? (
          <p className="text-small text-muted">
            Showing {filters.kind ? SAVED_KIND_LABEL[filters.kind].toLowerCase() : "everything"}
            {filters.tag ? ` tagged #${filters.tag}` : ""}
            {filters.q ? ` matching “${filters.q}”` : ""}.{" "}
            <Link href="/saved" className="font-medium text-accent underline-offset-2 hover:underline">
              Clear filters
            </Link>
          </p>
        ) : null}
      </div>

      {page.items.length === 0 ? (
        filters.cursor ? (
          <EmptyState title="That's everything" action={<ButtonLink href={savedHref({ kind: filters.kind, tag: filters.tag, q: filters.q })}>Back to the newest</ButtonLink>}>
            There are no more saved items to show.
          </EmptyState>
        ) : filtered ? (
          <EmptyState title="Nothing matches" action={<ButtonLink href="/saved">Show everything</ButtonLink>}>
            Try another word, kind or tag.
          </EmptyState>
        ) : (
          <EmptyState title="Nothing saved yet">
            Choose Save on a finding, a post or a research report to keep it here, or paste the link to any post on X above. Add notes and tags to
            find things again.
          </EmptyState>
        )
      ) : (
        <>
          <ul className="flex flex-col gap-4">
            {page.items.map((item) => (
              <li key={item.id}>
                <SavedItemCard item={item} noteMax={SAVED_LIMITS.noteMax} />
              </li>
            ))}
          </ul>
          {filters.cursor || page.nextCursor ? (
            <nav aria-label="More saved items" className="flex flex-wrap gap-4">
              {filters.cursor ? (
                <Link href={savedHref({ kind: filters.kind, tag: filters.tag, q: filters.q })} className="text-small font-medium text-accent underline-offset-2 hover:underline">
                  Newest
                </Link>
              ) : null}
              {page.nextCursor ? (
                <Link
                  href={savedHref({ kind: filters.kind, tag: filters.tag, q: filters.q, cursor: page.nextCursor })}
                  className="text-small font-medium text-accent underline-offset-2 hover:underline"
                >
                  Older items
                </Link>
              ) : null}
            </nav>
          ) : null}
        </>
      )}
    </div>
  );
}

function LibrarySkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-6">
      <div className="flex gap-2">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-9 w-24" />
        ))}
      </div>
      <Skeleton className="h-11 w-full max-w-md" />
      {Array.from({ length: 3 }, (_, i) => (
        <div key={i} className="rounded-lg border border-line p-5">
          <Skeleton className="h-3 w-16" />
          <Skeleton className="mt-4 h-5 w-2/3" />
          <SkeletonText lines={2} className="mt-3" />
        </div>
      ))}
    </div>
  );
}
