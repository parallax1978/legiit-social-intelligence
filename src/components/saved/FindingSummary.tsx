import Link from "next/link";
import type { ReactNode } from "react";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { displayableEvidence } from "@/components/today/FindingCard";
import { evidenceLevelLabel, evidenceSummary, stripRefs } from "@/components/today/wording";
import { Tag } from "@/components/ui/Basics";
import { TimeAgo } from "@/components/ui/Small";
import { FINDING_KIND_LABEL, type Finding } from "@/lib/feed/types";

/**
 * A finding in a list (Saved, watchlists): what it says, how strong its evidence is, and the posts
 * behind it behind a disclosure. Low-reach posts are never shown as examples. References such as
 * "P3" are taken out of the text here, because several findings share the page.
 */
export function FindingSummary({ finding, badge }: { finding: Finding; badge?: ReactNode }) {
  const evidence = displayableEvidence(finding.body.evidence);
  const title = stripRefs(finding.title);
  const summary = finding.summary ? stripRefs(finding.summary) : null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-small text-muted">
        {badge}
        <Tag tone={finding.evidenceLevel === "demonstrated" ? "positive" : "accent"}>{evidenceLevelLabel(finding.evidenceLevel)}</Tag>
        <span>{FINDING_KIND_LABEL[finding.kind]}</span>
        {finding.topic ? (
          <>
            <span aria-hidden="true">·</span>
            <Link href={`/topics/${encodeURIComponent(finding.topic.slug)}`} className="hover:text-fg">
              {finding.topic.name}
            </Link>
          </>
        ) : null}
      </div>
      <p className="text-item text-fg">{title}</p>
      {summary && summary !== title ? <p className="text-muted">{summary}</p> : null}
      <p className="text-small text-subtle">
        {evidenceSummary(finding)} · <TimeAgo value={finding.lastConfirmedAt} prefix="Last confirmed" />
      </p>
      {evidence.length > 0 ? (
        <details className="group rounded-md border border-line">
          <summary className="cursor-pointer select-none rounded-md px-4 py-2.5 text-small font-medium text-fg hover:bg-sunken">
            See the evidence ({evidence.length} {evidence.length === 1 ? "post" : "posts"})
          </summary>
          <div className="flex flex-col gap-3 border-t border-line p-3">
            {evidence.map((e) => (
              <PostEvidence key={e.post_id} item={e} variant="compact" />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
