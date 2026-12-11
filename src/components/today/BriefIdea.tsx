import { Tag } from "@/components/ui/Basics";
import type { DailyBriefContent, Finding } from "@/lib/feed/types";
import { DraftButton } from "./DraftButton";
import { FindingLink } from "./FindingCard";
import { stripRefs } from "./wording";

type Idea = DailyBriefContent["create"][number];

/**
 * An idea from the customer's briefing: what to make, the opening to build on, and the findings it
 * is grounded in, with "Draft this".
 */
export function BriefIdea({ idea, findings }: { idea: Idea; findings: ReadonlyMap<string, Finding> }) {
  const grounded = idea.finding_ids.map((id) => findings.get(id)).filter((f): f is Finding => Boolean(f));
  const elsewhere = idea.finding_ids.length - grounded.length;
  const anchor = idea.finding_ids[0];
  const title = stripRefs(idea.title);
  return (
    <article className="rounded-lg border border-line bg-surface p-5 sm:p-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Tag tone="accent">From your briefing</Tag>
        {idea.format ? <span className="text-small text-muted">{stripRefs(idea.format)}</span> : null}
      </div>
      <h3 className="mt-3 text-item text-fg">{title}</h3>
      {idea.idea ? <p className="mt-1.5 text-[0.9375rem] leading-6 text-muted">{stripRefs(idea.idea)}</p> : null}
      {idea.hook ? (
        <div className="mt-4 rounded-md bg-sunken p-4">
          <p className="text-label uppercase text-subtle">Opening to build on</p>
          <p className="mt-1 text-[0.9375rem] leading-6 text-fg">{stripRefs(idea.hook)}</p>
        </div>
      ) : null}
      {grounded.length > 0 || elsewhere > 0 ? (
        <p className="mt-4 text-small text-muted">
          Based on{" "}
          {grounded.map((finding, i) => (
            <span key={finding.id}>
              {i > 0 ? (i === grounded.length - 1 && elsewhere === 0 ? " and " : ", ") : null}
              <FindingLink findingId={finding.id}>{stripRefs(finding.title)}</FindingLink>
            </span>
          ))}
          {elsewhere > 0 ? `${grounded.length > 0 ? " and " : ""}${elsewhere === 1 ? "one earlier finding" : `${elsewhere} earlier findings`}` : null}.
        </p>
      ) : null}
      {anchor ? (
        <DraftButton
          className="mt-4"
          findingId={anchor}
          idea={{ title, summary: idea.idea ? stripRefs(idea.idea) : null, hook: idea.hook ? stripRefs(idea.hook) : null, format: idea.format ? stripRefs(idea.format) : null }}
        />
      ) : null}
    </article>
  );
}
