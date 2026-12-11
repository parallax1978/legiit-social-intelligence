import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { currentTime } from "@/components/creators/clock";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { FindingSummary } from "@/components/saved/FindingSummary";
import { MarkSeen } from "@/components/watchlists/MarkSeen";
import { AddCreatorForm, AddTopicForm, DeleteWatchlistButton, RemoveItemButton, RenameWatchlistForm, type TopicChoice } from "@/components/watchlists/forms";
import { SEEN_COOKIE, lastVisit } from "@/components/watchlists/seen";
import { Avatar, EmptyState, Notice, SectionHeading, Skeleton, SkeletonText, Tag } from "@/components/ui/Basics";
import { requireActor, type Actor } from "@/lib/auth/actor";
import { listPublicTopics } from "@/lib/feed/public";
import { listMyTopics } from "@/lib/feed/topics";
import { compact, dateTimeUTC } from "@/lib/format";
import { WATCHLIST_LIMITS, getWatchlist, type WatchedCreatorView, type WatchedTopicView, type WatchlistView } from "@/lib/watchlists";

export const metadata: Metadata = {
  title: "Watchlist",
  robots: { index: false, follow: false },
};

type Params = Promise<{ id: string }>;

/** Topics offered in "Add a topic" besides the customer's own. */
const PUBLIC_TOPICS_OFFERED = 100;

function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/**
 * One watchlist: what is new from its creators and topics since this browser's last visit, the
 * creators and topics on it (add, remove), and rename / delete.
 */
export default function WatchlistPage({ params }: { params: Params }) {
  return (
    <main className="page-x mx-auto w-full max-w-page flex-1 py-8 sm:py-10">
      <Suspense fallback={<WatchlistSkeleton />}>
        <Watchlist params={params} />
      </Suspense>
    </main>
  );
}

async function Watchlist({ params }: { params: Params }) {
  const actor = await requireActor();
  const { id } = await params;
  const seenCookie = (await cookies()).get(SEEN_COOKIE)?.value ?? null;
  // The session and cookies have been read: the clock now belongs to this request.
  const now = currentTime();
  const since = lastVisit(seenCookie, id, now);
  const list = await getWatchlist(actor, id, { now, since });
  if (!list) notFound();
  const topicChoices = await topicsToOffer(actor, list);

  const creators = list.items.filter((i): i is WatchedCreatorView => i.kind === "creator");
  const topics = list.items.filter((i): i is WatchedTopicView => i.kind === "topic");
  const full = list.items.length >= WATCHLIST_LIMITS.maxItems;

  return (
    <div className="flex flex-col gap-10">
      <MarkSeen listId={list.id} seenAt={now.toISOString()} />
      <header className="flex flex-col gap-4">
        <Link href="/watchlists" className="text-small font-medium text-muted hover:text-fg">
          ← All watchlists
        </Link>
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
          <div className="min-w-0">
            <h1 className="text-title text-fg [overflow-wrap:anywhere]">{list.name}</h1>
            <p className="mt-2 text-muted">
              {list.items.length === 0
                ? "Nothing on this watchlist yet."
                : [creators.length > 0 ? count(creators.length, "creator") : null, topics.length > 0 ? count(topics.length, "topic") : null].filter(Boolean).join(" · ")}
            </p>
          </div>
          <div className="flex flex-wrap items-start gap-2">
            <RenameWatchlistForm listId={list.id} name={list.name} nameMax={WATCHLIST_LIMITS.nameMax} />
            <DeleteWatchlistButton listId={list.id} name={list.name} />
          </div>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-12 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex min-w-0 flex-col gap-12">
          <Activity list={list} since={since} />
        </div>

        <aside aria-label="On this watchlist" className="flex min-w-0 flex-col gap-8">
          <section aria-labelledby="watched-creators" className="flex flex-col gap-4">
            <h2 id="watched-creators" className="text-item text-fg">
              Creators
            </h2>
            {creators.length > 0 ? (
              <ul className="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface">
                {creators.map((item) => (
                  <CreatorRow key={item.itemId} listId={list.id} item={item} />
                ))}
              </ul>
            ) : (
              <p className="text-small text-muted">No creators yet. Add one by handle, or choose &ldquo;Watch&rdquo; on any creator page.</p>
            )}
            <AddCreatorForm listId={list.id} disabled={full} />
          </section>

          <section aria-labelledby="watched-topics" className="flex flex-col gap-4">
            <h2 id="watched-topics" className="text-item text-fg">
              Topics
            </h2>
            {topics.length > 0 ? (
              <ul className="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface">
                {topics.map((item) => (
                  <TopicRow key={item.itemId} listId={list.id} item={item} />
                ))}
              </ul>
            ) : (
              <p className="text-small text-muted">No topics yet. Add a subject to see its newest findings here.</p>
            )}
            <AddTopicForm listId={list.id} topics={topicChoices} disabled={full} />
          </section>

          {full ? (
            <Notice tone="neutral">
              This watchlist holds the most it can ({WATCHLIST_LIMITS.maxItems} creators and topics). Remove some to add more, or start another list.
            </Notice>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

/** The customer's topics first, then other public topics, leaving out those already watched here. */
async function topicsToOffer(actor: Actor, list: WatchlistView): Promise<TopicChoice[]> {
  const watched = new Set(list.items.flatMap((i) => (i.kind === "topic" && i.topic.state === "available" ? [i.topic.id] : [])));
  const [mine, publicTopics] = await Promise.all([listMyTopics(actor), listPublicTopics({ limit: PUBLIC_TOPICS_OFFERED })]);
  const choices: TopicChoice[] = [];
  const offered = new Set<string>();
  for (const t of mine) {
    if (watched.has(t.id) || offered.has(t.id)) continue;
    offered.add(t.id);
    choices.push({ id: t.id, name: t.name, group: "yours" });
  }
  for (const t of publicTopics.items) {
    if (watched.has(t.id) || offered.has(t.id)) continue;
    offered.add(t.id);
    choices.push({ id: t.id, name: t.name, group: "public" });
  }
  return choices;
}

function CreatorRow({ listId, item }: { listId: string; item: WatchedCreatorView }) {
  const c = item.creator;
  if (c.state !== "available") {
    return (
      <li className="flex items-center justify-between gap-3 px-4 py-3">
        <span className="text-small text-muted">{c.message}</span>
        <RemoveItemButton listId={listId} itemId={item.itemId} label="this account" />
      </li>
    );
  }
  return (
    <li className="flex items-center justify-between gap-3 px-4 py-3">
      <Link href={`/creators/${encodeURIComponent(c.handle.toLowerCase())}`} className="group flex min-w-0 items-center gap-3">
        <Avatar name={c.displayName ?? c.handle} size="sm" />
        <span className="min-w-0">
          <span className="block truncate font-medium text-fg group-hover:text-accent">{c.displayName ?? `@${c.handle}`}</span>
          <span className="block truncate text-small text-muted">
            @{c.handle}
            {c.followers !== null ? ` · ${compact(c.followers)} followers` : ""}
            {c.grade?.grade ? ` · Grade ${c.grade.grade}` : ""}
          </span>
        </span>
      </Link>
      <RemoveItemButton listId={listId} itemId={item.itemId} label={`@${c.handle}`} />
    </li>
  );
}

const TOPIC_STATUS_NOTE: Record<"active" | "candidate" | "paused" | "merged", string | null> = {
  active: null,
  candidate: "Being set up",
  paused: "Paused",
  merged: "Merged into another topic",
};

function TopicRow({ listId, item }: { listId: string; item: WatchedTopicView }) {
  const t = item.topic;
  if (t.state !== "available") {
    return (
      <li className="flex items-center justify-between gap-3 px-4 py-3">
        <span className="text-small text-muted">{t.message}</span>
        <RemoveItemButton listId={listId} itemId={item.itemId} label="this topic" />
      </li>
    );
  }
  const note = TOPIC_STATUS_NOTE[t.status];
  return (
    <li className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="min-w-0">
        <Link href={`/topics/${encodeURIComponent(t.slug)}`} className="block truncate font-medium text-fg hover:text-accent">
          {t.name}
        </Link>
        <span className="block text-small text-muted">
          {count(t.findingCount, "current finding")}
          {note ? ` · ${note}` : ""}
        </span>
      </span>
      <RemoveItemButton listId={listId} itemId={item.itemId} label={t.name} />
    </li>
  );
}

function NewTag() {
  return <Tag tone="accent">New</Tag>;
}

function Activity({ list, since }: { list: WatchlistView; since: Date | null }) {
  const { posts, findings, windowDays } = list.activity;
  const newPosts = posts.filter((p) => p.isNew).length;
  const newFindings = findings.filter((f) => f.isNew).length;
  const hasCreators = list.items.some((i) => i.kind === "creator");
  const hasTopics = list.items.some((i) => i.kind === "topic");

  if (list.items.length === 0) {
    return (
      <EmptyState title="Add creators and topics to watch">
        Their best recent posts and newest findings will gather here, and next time you&apos;ll see what changed since your last visit.
      </EmptyState>
    );
  }

  return (
    <>
      <div role="status" className="rounded-lg border border-line bg-sunken px-5 py-4">
        {since ? (
          newPosts + newFindings > 0 ? (
            <p className="text-fg">
              <span className="font-semibold">{[newPosts > 0 ? count(newPosts, "new post") : null, newFindings > 0 ? count(newFindings, "new finding") : null].filter(Boolean).join(" and ")}</span>{" "}
              since your last visit on {dateTimeUTC(since)}.
            </p>
          ) : (
            <p className="text-muted">Nothing new since your last visit on {dateTimeUTC(since)}.</p>
          )
        ) : (
          <p className="text-muted">Next time you open this watchlist on this device, we&apos;ll mark what&apos;s new since today.</p>
        )}
      </div>

      {hasCreators ? (
        <section aria-labelledby="creator-activity" className="flex flex-col gap-4">
          <SectionHeading
            title={<span id="creator-activity">Recent posts from these creators</span>}
            description={`Posts from the last ${windowDays} days that we found and measured. Posts that beat the creator's usual results come first.`}
          />
          {posts.length > 0 ? (
            <div className="flex flex-col gap-3">
              {posts.map((p) => (
                <PostEvidence key={p.evidence.post_id} item={p.evidence} variant="compact" actions={p.isNew ? <NewTag /> : undefined} />
              ))}
            </div>
          ) : (
            <p className="text-muted">
              We haven&apos;t measured a post from these creators in the last {windowDays} days. Getting a creator report reads an account&apos;s recent
              posts.
            </p>
          )}
        </section>
      ) : null}

      {hasTopics ? (
        <section aria-labelledby="topic-activity" className="flex flex-col gap-4">
          <SectionHeading title={<span id="topic-activity">Newest findings on these topics</span>} description="The latest findings still standing, newest first." />
          {findings.length > 0 ? (
            <ul className="flex flex-col gap-3">
              {findings.map((f) => (
                <li key={f.finding.id} className="rounded-lg border border-line bg-surface p-5">
                  <FindingSummary finding={f.finding} badge={f.isNew ? <NewTag /> : undefined} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted">No current findings on these topics yet. New research on them shows up here.</p>
          )}
        </section>
      ) : null}
    </>
  );
}

function WatchlistSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-10">
      <div>
        <Skeleton className="h-4 w-28" />
        <Skeleton className="mt-4 h-8 w-64 max-w-full" />
        <Skeleton className="mt-3 h-4 w-40" />
      </div>
      <div className="grid grid-cols-1 gap-12 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex flex-col gap-4">
          <Skeleton className="h-14" />
          <Skeleton className="h-40" />
          <SkeletonText lines={3} />
        </div>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
        </div>
      </div>
    </div>
  );
}
