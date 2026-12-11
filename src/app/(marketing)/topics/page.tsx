import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { CallToAction } from "@/components/marketing/CallToAction";
import { loadTopicDirectory } from "@/components/marketing/data";
import { Band, PageIntro } from "@/components/marketing/MarketingShell";
import { ReloadButton } from "@/components/shell/ReloadButton";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { dateUTC, plural } from "@/lib/format";

export const metadata: Metadata = {
  title: "Topics",
  description: "Subjects we research in public: standout posts, emerging subjects, what keeps working and ideas worth making, each with the posts behind it.",
  alternates: { canonical: "/topics" },
};

/** The public topic directory. The list is cached; the page number (`?cursor=`) is read below Suspense. */
export default function TopicsPage({ searchParams }: PageProps<"/topics">) {
  return (
    <>
      <PageIntro kicker="Topics" title="What is working, subject by subject">
        Subjects we research in public. Each page shows the standout posts we found, emerging subjects, what keeps working and ideas worth making, with
        the posts behind every claim.
      </PageIntro>
      <Band labelledBy="topics-list-title" className="border-t border-line pb-16 pt-10 sm:pb-20">
        <h2 id="topics-list-title" className="sr-only">
          All public topics
        </h2>
        <Suspense fallback={<DirectorySkeleton />}>
          <Directory searchParams={searchParams} />
        </Suspense>
      </Band>
      <CallToAction title="Research your own subject" body="Follow the topics you care about and get findings like these, for your subject, every day." />
    </>
  );
}

async function Directory({ searchParams }: Pick<PageProps<"/topics">, "searchParams">) {
  const params = await searchParams;
  const raw = params.cursor;
  const cursor = typeof raw === "string" ? raw : null;
  const content = await loadTopicDirectory(cursor);

  if (content.status === "unavailable") {
    return (
      <ErrorState title="We could not load the topics just now" action={<ReloadButton />}>
        This is usually brief. Try again in a moment.
      </ErrorState>
    );
  }
  if (content.status === "invalid_cursor") {
    return (
      <EmptyState
        title="That page of topics does not exist"
        action={
          <ButtonLink href="/topics" variant="secondary">
            See all topics
          </ButtonLink>
        }
      >
        The link may be out of date. Start again from the first page.
      </EmptyState>
    );
  }

  const { items, nextCursor } = content.list;
  if (items.length === 0) {
    return cursor ? (
      <EmptyState
        title="No more topics"
        action={
          <ButtonLink href="/topics" variant="secondary">
            Back to the first page
          </ButtonLink>
        }
      >
        You have reached the end of the list.
      </EmptyState>
    ) : (
      <EmptyState
        title="No public topics yet"
        action={
          <ButtonLink href="/signup" variant="primary">
            Create free account
          </ButtonLink>
        }
      >
        Topics we research in public will be listed here. You can research any subject of your own as soon as you create an account.
      </EmptyState>
    );
  }

  return (
    <div>
      <ul className="divide-y divide-line border-y border-line">
        {items.map((topic) => (
          <li key={topic.id}>
            <Link
              href={`/topics/${topic.slug}`}
              className="group flex flex-col gap-1 py-5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-10"
            >
              <span className="min-w-0">
                <span className="block text-item text-fg group-hover:text-accent">{topic.name}</span>
                {topic.description ? <span className="mt-1 block max-w-2xl text-[0.9375rem] text-muted">{topic.description}</span> : null}
              </span>
              <span className="nums shrink-0 text-small text-muted sm:text-right">
                {plural(topic.findings, "finding")}
                {topic.updatedAt ? <span className="block text-subtle">Updated {dateUTC(topic.updatedAt)}</span> : null}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {cursor || nextCursor ? (
        <nav aria-label="More topics" className="mt-8 flex flex-wrap items-center justify-between gap-4">
          {cursor ? (
            <Link href="/topics" className="text-small font-medium text-accent underline-offset-4 hover:underline">
              Back to the first page
            </Link>
          ) : (
            <span />
          )}
          {nextCursor ? (
            <ButtonLink href={`/topics?cursor=${encodeURIComponent(nextCursor)}`} variant="secondary">
              More topics
            </ButtonLink>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}

function DirectorySkeleton() {
  return (
    <div aria-hidden="true">
      <ul className="divide-y divide-line border-y border-line">
        {[0, 1, 2, 3].map((i) => (
          <li key={i} className="flex flex-col gap-2 py-5 sm:flex-row sm:justify-between">
            <div className="flex-1">
              <Skeleton className="h-5 w-48" />
              <Skeleton className="mt-2 h-4 w-full max-w-lg" />
            </div>
            <Skeleton className="h-4 w-24" />
          </li>
        ))}
      </ul>
    </div>
  );
}
