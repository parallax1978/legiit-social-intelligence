import Link from "next/link";
import type { ReactNode } from "react";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { stripRefs } from "@/components/today/wording";
import { Avatar, Tag } from "@/components/ui/Basics";
import { ClampedText, TimeAgo } from "@/components/ui/Small";
import type { SavedItemView, SavedKind } from "@/lib/saved";
import type { DraftKind, DraftPlatform, RunStatus } from "@/lib/research/types";
import { cn } from "@/lib/ui/cn";
import { FindingSummary } from "./FindingSummary";
import { SavedItemControls } from "./SavedItemControls";

/**
 * One item of the Saved library, whatever it is: a post (with its evidence when measured), a
 * finding, a research conversation or a draft. Items that are no longer available say so and show
 * nothing of their old content. The customer's note and tags are plain text, as is all X content.
 */

const KIND_WORD: Record<SavedKind, string> = { post: "Post", finding: "Finding", research: "Research", draft: "Draft" };

const DRAFT_KIND_WORDS: Record<DraftKind, string> = {
  post: "Post options",
  thread: "Thread",
  hooks: "Hooks",
  angles: "Angles",
  video_concept: "Video concepts",
  script: "Script",
  image_concept: "Image concepts",
  calendar: "Content calendar",
};

const PLATFORM_WORDS: Record<DraftPlatform, string | null> = {
  x: "X",
  linkedin: "LinkedIn",
  instagram: "Instagram",
  tiktok: "TikTok",
  youtube: "YouTube",
  facebook: "Facebook",
  threads: "Threads",
  any: null,
};

/** A short name for the item, used in button names for screen readers. */
export function savedItemTitle(item: SavedItemView): string {
  switch (item.kind) {
    case "post":
      return item.post.state === "available"
        ? `post by @${item.post.evidence.handle}`
        : item.post.state === "measuring"
          ? `post by @${item.post.handle}`
          : "unavailable post";
    case "finding":
      return item.finding.state === "current"
        ? stripRefs(item.finding.finding.title)
        : item.finding.state === "no_longer_current"
          ? item.finding.title
          : "unavailable finding";
    case "research":
      return item.research.state === "available" ? item.research.title : "unavailable research";
    case "draft":
      return item.draft.state === "available" ? item.draft.title : "unavailable draft";
  }
}

function Gone({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-dashed border-line-strong px-4 py-3 text-small text-muted">{children}</p>;
}

function PostContent({ item }: { item: Extract<SavedItemView, { kind: "post" }> }) {
  const post = item.post;
  if (post.state === "available") return <PostEvidence item={post.evidence} variant="compact" className="border-0 p-0 sm:p-0" />;
  if (post.state === "measuring") {
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <Avatar name={post.displayName ?? post.handle} size="sm" />
          <div className="min-w-0 leading-5">
            <p className="truncate text-[0.9375rem] font-semibold text-fg">{post.displayName ?? `@${post.handle}`}</p>
            <p className="truncate text-small text-muted">
              @{post.handle} · <TimeAgo value={post.postedAt} prefix="Posted" />
            </p>
          </div>
        </div>
        <ClampedText text={post.text} lines={5} className="text-fg" />
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-small text-muted">
          <span>{post.message}</span>
          <a href={post.url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-accent underline-offset-2 hover:underline">
            View on X<span className="sr-only"> (opens in a new tab)</span>
          </a>
        </p>
      </div>
    );
  }
  return <Gone>{post.message}</Gone>;
}

function FindingContent({ item }: { item: Extract<SavedItemView, { kind: "finding" }> }) {
  const f = item.finding;
  if (f.state === "current") return <FindingSummary finding={f.finding} />;
  if (f.state === "no_longer_current") {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-item text-muted">{f.title}</p>
        <Gone>{f.message}</Gone>
      </div>
    );
  }
  return <Gone>{f.message}</Gone>;
}

const RUN_STATUS_WORDS: Record<RunStatus, string> = {
  queued: "Starting",
  running: "In progress",
  complete: "Ready",
  partial: "Partly finished",
  failed: "Couldn't finish",
  cancelled: "Stopped",
};

function ResearchContent({ item }: { item: Extract<SavedItemView, { kind: "research" }> }) {
  const r = item.research;
  if (r.state !== "available") return <Gone>{r.message}</Gone>;
  return (
    <div className="flex flex-col gap-2">
      <Link href={`/research/${encodeURIComponent(r.sessionId)}`} className="text-item text-fg hover:text-accent">
        {r.title}
      </Link>
      <p className="flex flex-wrap items-center gap-2 text-small text-muted">
        {r.lastRun ? <Tag>{RUN_STATUS_WORDS[r.lastRun.status]}</Tag> : null}
        {r.status === "archived" ? <Tag>Archived</Tag> : null}
        <TimeAgo value={r.lastMessageAt} prefix="Last message" />
      </p>
    </div>
  );
}

const DRAFT_STATUS_WORDS: Record<"pending" | "ready" | "failed", string> = {
  pending: "Being written",
  ready: "Ready",
  failed: "Couldn't finish",
};

function DraftContent({ item }: { item: Extract<SavedItemView, { kind: "draft" }> }) {
  const d = item.draft;
  if (d.state !== "available") return <Gone>{d.message}</Gone>;
  const label = d.title;
  const platform = d.platform ? PLATFORM_WORDS[d.platform] : null;
  return (
    <div className="flex flex-col gap-2">
      {d.sessionId ? (
        <Link href={`/research/${encodeURIComponent(d.sessionId)}`} className="text-item text-fg hover:text-accent">
          {label}
        </Link>
      ) : (
        <p className="text-item text-fg">{label}</p>
      )}
      <p className="flex flex-wrap items-center gap-2 text-small text-muted">
        <Tag>{DRAFT_KIND_WORDS[d.kind]}</Tag>
        {platform ? <span>For {platform}</span> : null}
        <span>{DRAFT_STATUS_WORDS[d.status]}</span>
        <span aria-hidden="true">·</span>
        <TimeAgo value={d.createdAt} prefix="Written" />
      </p>
    </div>
  );
}

export function SavedItemCard({ item, noteMax }: { item: SavedItemView; noteMax: number }) {
  const title = savedItemTitle(item);
  return (
    <article className={cn("flex flex-col gap-4 rounded-lg border border-line bg-surface p-5")}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-label uppercase text-subtle">{KIND_WORD[item.kind]}</span>
        <TimeAgo value={item.savedAt} prefix="Saved" className="text-small text-subtle" />
      </header>
      {item.kind === "post" ? (
        <PostContent item={item} />
      ) : item.kind === "finding" ? (
        <FindingContent item={item} />
      ) : item.kind === "research" ? (
        <ResearchContent item={item} />
      ) : (
        <DraftContent item={item} />
      )}
      {item.note || item.tags.length > 0 ? (
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          {item.note ? <p className="whitespace-pre-line text-[0.9375rem] text-fg">{item.note}</p> : null}
          {item.tags.length > 0 ? (
            <ul aria-label="Tags" className="flex flex-wrap gap-1.5">
              {item.tags.map((t) => (
                <li key={t}>
                  <Link href={`/saved?tag=${encodeURIComponent(t)}`} className="rounded-full">
                    <Tag>#{t}</Tag>
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <SavedItemControls id={item.id} title={title} note={item.note} tags={item.tags} noteMax={noteMax} />
    </article>
  );
}
