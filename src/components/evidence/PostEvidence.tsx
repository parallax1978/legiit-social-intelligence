import type { ReactNode } from "react";
import type { EvidenceItem } from "@/lib/research/types";
import { Avatar } from "@/components/ui/Basics";
import { ClampedText, TimeAgo } from "@/components/ui/Small";
import { compact, dateUTC, multiple } from "@/lib/format";
import { cn } from "@/lib/ui/cn";
import { ClassLabel } from "./ClassLabel";
import { HowWeKnow } from "./HowWeKnow";
import { MetricRow } from "./MetricRow";
import { evidenceAnchor } from "./Prose";

/**
 * One post as evidence: who wrote it, exactly what it says, what was measured and when,
 * the class it earned with the factual sentence behind it, and a link to the original.
 *
 * The text is rendered as plain text. It is never interpreted as markup.
 */
export function PostEvidence({
  item,
  variant = "full",
  actions,
  showAlias = false,
  className,
  scope,
}: {
  item: EvidenceItem;
  variant?: "full" | "compact";
  /** Buttons such as Save / Investigate / Create from this. */
  actions?: ReactNode;
  /** Show the short reference (P3) used in report text. */
  showAlias?: boolean;
  className?: string;
  /** Same as the `scope` given to Prose / EvidenceRefs for the text that cites this post. */
  scope?: string;
}) {
  const compactView = variant === "compact";
  const note = classNote(item);
  return (
    <article
      id={showAlias ? evidenceAnchor(item.alias, scope) : undefined}
      className={cn(
        "rounded-lg border border-line bg-surface target:border-accent target:shadow-[var(--focus-ring)]",
        compactView ? "p-4" : "p-5 sm:p-6",
        className,
      )}
    >
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-2.5">
          {showAlias ? (
            <span className="nums inline-flex h-6 min-w-8 items-center justify-center rounded-sm bg-accent-soft px-1.5 text-[0.75rem] font-semibold text-accent">
              {item.alias}
            </span>
          ) : null}
          <ClassLabel classification={item.classification} />
          {note ? <span className="truncate text-small text-muted">{note}</span> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
      </header>

      <div className={cn("flex items-center gap-3", compactView ? "mt-3" : "mt-4")}>
        <Avatar name={item.display_name ?? item.handle} size={compactView ? "sm" : "md"} />
        <div className="min-w-0 leading-5">
          <p className="truncate text-[0.9375rem] font-semibold text-fg">{item.display_name ?? `@${item.handle}`}</p>
          <p className="truncate text-small text-muted">
            @{item.handle}
            <span aria-hidden="true"> · </span>
            {item.followers !== null ? `${compact(item.followers)} followers` : <span title="Not reported">followers not reported</span>}
          </p>
        </div>
      </div>

      <ClampedText
        text={item.text}
        lines={compactView ? 4 : 7}
        className={cn("text-fg", compactView ? "mt-3 text-[0.9375rem] leading-6" : "mt-4 text-[1rem] leading-[1.625rem]")}
      />

      <MetricRow metrics={item.metrics} size={compactView ? "sm" : "md"} className={compactView ? "mt-3" : "mt-5"} />

      {item.performance ? (
        <p className={cn("text-muted", compactView ? "mt-2 text-small" : "mt-3 text-[0.9375rem]")}>{item.performance}</p>
      ) : null}

      {item.analysis && !compactView && (item.analysis.hook || item.analysis.format) ? (
        <div className="mt-4 border-l-2 border-line pl-3.5">
          <p className="text-[0.75rem] font-medium text-subtle">Our interpretation</p>
          <p className="mt-0.5 text-[0.9375rem] text-muted">
            {[item.analysis.hook, item.analysis.format].filter(Boolean).join(" · ")}
          </p>
        </div>
      ) : null}

      <footer className={cn("flex flex-wrap items-center gap-x-4 gap-y-1.5 text-small text-muted", compactView ? "mt-3" : "mt-5")}>
        <span>Posted {dateUTC(item.posted_at)}</span>
        {item.observed_at ? <TimeAgo value={item.observed_at} prefix="Measured" /> : <span>Measurement time not recorded</span>}
        <a href={item.url} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 font-medium text-accent hover:underline">
          View on X
          <svg viewBox="0 0 12 12" className="size-3" aria-hidden="true">
            <path d="M4 2.5h5.5V8M9.2 2.8 2.5 9.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      </footer>

      {!compactView ? <HowWeKnow item={item} className="mt-3.5" /> : null}
    </article>
  );
}

/**
 * The short factual qualifier shown beside the class: the one number or caveat that explains it.
 * Built only from measured or calculated facts — never an interpretation.
 */
export function classNote(item: EvidenceItem): string | null {
  const f = item.facts;
  switch (item.classification) {
    case "verified_outlier":
      return f.outlier_ratio !== null ? `${multiple(f.outlier_ratio)} this creator's usual` : null;
    case "high_performer":
      if (item.flags.typical_for_account) return "Normal for this account";
      if (item.flags.large_account_unverified) return "Large account, usual not measured";
      if (item.flags.views_unavailable) return "Judged on interactions";
      return "Strong reach for the subject";
    case "emerging":
      if (item.flags.still_growing) return "Early, still gaining";
      return "Promising, not yet proven";
    default:
      return null;
  }
}

/** A post quoted inline, for audience voices: the words matter more than the numbers. */
export function PostQuote({ item, className }: { item: EvidenceItem; className?: string }) {
  return (
    <figure className={cn("border-l-2 border-line pl-4", className)}>
      <blockquote className="whitespace-pre-wrap break-words text-[0.9375rem] leading-6 text-fg [overflow-wrap:anywhere]">
        {item.text.length > 360 ? `${item.text.slice(0, 357).trimEnd()}…` : item.text}
      </blockquote>
      <figcaption className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-small text-muted">
        <span>@{item.handle}</span>
        <span>{dateUTC(item.posted_at)}</span>
        <a href={item.url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-accent hover:underline">
          View on X<span className="sr-only"> (opens in a new tab)</span>
        </a>
      </figcaption>
    </figure>
  );
}
