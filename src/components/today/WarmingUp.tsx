import { Check } from "lucide-react";
import { TopicStatusDot } from "@/components/topics/TopicRail";
import { TOPIC_STATUS_LABEL, type TopicStatus } from "./wording";

const WHAT_APPEARS = [
  { title: "Standout posts", text: "Posts that did far better than their creator's usual results, with the numbers." },
  { title: "Subjects gaining momentum", text: "What more creators are starting to post about, and what it rests on." },
  { title: "What keeps working", text: "Openings, formats and angles that worked for more than one creator." },
  { title: "From the audience", text: "Questions, frustrations and wishes people post about." },
  { title: "Ideas for you", text: "Things to create, each grounded in what we found, ready to draft." },
  { title: "Creators to watch", text: "Accounts whose recent posts keep beating their usual results." },
];

/**
 * Honest progress while a customer's first research runs: what is being researched now and what
 * will appear here. Nothing is shown that we have not found.
 */
export function WarmingUp({ topics, resolving }: { topics: Array<{ id: string; name: string; status: TopicStatus }>; resolving: boolean }) {
  return (
    <section aria-labelledby="warming-heading" className="rounded-lg border border-line bg-surface p-5 sm:p-7">
      <h2 id="warming-heading" className="text-section text-fg">
        {topics.length > 0 ? "Your first research is under way" : "Setting up your topics"}
      </h2>
      <p className="mt-2 max-w-2xl text-muted">
        For each topic we search recent public posts on X, measure how they did against each creator&apos;s usual results and keep only what
        the numbers support. Findings appear here as soon as the evidence is in. You can leave this page: we keep working, and while it is
        open it updates by itself.
      </p>

      <ol className="mt-6 space-y-3" aria-label="Progress">
        {resolving ? (
          <li className="flex items-center gap-3">
            <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full bg-accent animate-pulse-dot" />
            <span className="text-fg">Turning what you told us into topics to follow</span>
            <span className="text-small text-muted">In progress</span>
          </li>
        ) : null}
        {topics.map((topic) => (
          <li key={topic.id} className="flex items-center gap-3">
            {topic.status === "ready" ? (
              <Check aria-hidden="true" className="size-3.5 shrink-0 text-positive" />
            ) : (
              <TopicStatusDot status={topic.status} />
            )}
            <span className="min-w-0 truncate text-fg">{topic.name}</span>
            <span className="shrink-0 text-small text-muted">{TOPIC_STATUS_LABEL[topic.status]}</span>
          </li>
        ))}
      </ol>

      <div className="mt-8 border-t border-line pt-6">
        <h3 className="text-item text-fg">What will appear here</h3>
        <ul className="mt-4 grid gap-4 sm:grid-cols-2">
          {WHAT_APPEARS.map((item) => (
            <li key={item.title}>
              <p className="font-medium text-fg">{item.title}</p>
              <p className="mt-0.5 text-small text-muted">{item.text}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
