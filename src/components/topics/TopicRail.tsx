import Link from "next/link";
import { TOPIC_STATUS_HELP, TOPIC_STATUS_LABEL, type TopicStatus } from "@/components/today/wording";
import { clsx as cn } from "clsx";
import { AddTopicForm, FollowTopicButton, RemoveTopicButton } from "./TopicControls";

export type RailTopic = { id: string; name: string; status: TopicStatus };
export type RailSuggestion = { id: string; name: string; reason: "related" | "popular" };

const DOT: Record<TopicStatus, string> = {
  ready: "bg-positive",
  researching: "bg-accent animate-pulse-dot",
  queued: "bg-line-strong",
};

export function TopicStatusDot({ status, className }: { status: TopicStatus; className?: string }) {
  return <span aria-hidden="true" className={cn("inline-block size-2 shrink-0 rounded-full", DOT[status], className)} />;
}

/**
 * The customer's topics with their status, add and remove, and a few suggestions to follow.
 */
export function TopicRail({
  topics,
  suggestions,
  maxTopics,
  resolving,
  className,
}: {
  topics: RailTopic[];
  suggestions: RailSuggestion[];
  maxTopics: number;
  /** A description the customer gave is still being turned into topics. */
  resolving: boolean;
  className?: string;
}) {
  const full = topics.length >= maxTopics;
  return (
    <section id="your-topics" aria-labelledby="topics-heading" className={cn("scroll-mt-24 rounded-lg border border-line bg-surface p-5", className)}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="topics-heading" className="text-item text-fg">
          Your topics
        </h2>
        {topics.length > 0 ? (
          <span className="nums text-small text-subtle">
            {topics.length} of {maxTopics}
          </span>
        ) : null}
      </div>

      {topics.length > 0 ? (
        <ul className="mt-3 divide-y divide-line" aria-label="Topics you follow">
          {topics.map((topic) => (
            <li key={topic.id} className="flex items-center gap-3 py-2.5">
              <TopicStatusDot status={topic.status} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[0.9375rem] font-medium text-fg">{topic.name}</p>
                <p className="text-small text-muted" title={TOPIC_STATUS_HELP[topic.status]}>
                  {TOPIC_STATUS_LABEL[topic.status]}
                </p>
              </div>
              <RemoveTopicButton topicId={topic.id} name={topic.name} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-small text-muted">
          {resolving ? (
            "We're turning what you told us into topics. They'll appear here shortly."
          ) : (
            <>
              You don&apos;t follow any topics yet. Add one below, or{" "}
              <Link href="/welcome" className="font-medium text-accent hover:underline">
                tell us what you create
              </Link>
              .
            </>
          )}
        </p>
      )}

      {resolving && topics.length > 0 ? (
        <p role="status" className="mt-3 rounded-md bg-sunken px-3 py-2 text-small text-muted">
          We&apos;re turning what you told us into more topics. They&apos;ll appear here shortly.
        </p>
      ) : null}

      <AddTopicForm
        className="mt-4"
        disabled={full}
        disabledReason={`You follow ${maxTopics} topics, the most we keep up to date for one account. Remove one to add another.`}
      />

      {suggestions.length > 0 ? (
        <div className="mt-5">
          <h3 className="text-small font-medium text-fg">Suggested topics</h3>
          <ul className="mt-2 flex flex-wrap gap-2" aria-label="Suggested topics">
            {suggestions.map((s) => (
              <li key={s.id}>
                <FollowTopicButton topicId={s.id} name={s.name} disabled={full} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
