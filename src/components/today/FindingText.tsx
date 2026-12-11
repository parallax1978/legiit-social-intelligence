import type { ElementType } from "react";
import { clsx as cn } from "clsx";
import { evidenceAnchor, splitRefs } from "./wording";

/**
 * Finding text (written when the finding was established) rendered as plain text, with its
 * evidence references ([P1], [P2, P3]) turned into small links to the posts of that same finding.
 * Several findings sit on one page and each numbers its posts from P1, so every reference is
 * scoped to its finding. References to posts the finding does not carry are left out.
 */
export function FindingText({
  text,
  findingId,
  aliases,
  as: Tag = "p",
  className,
}: {
  text: string;
  findingId: string;
  aliases: ReadonlySet<string>;
  as?: ElementType;
  className?: string;
}) {
  const parts = splitRefs(text, aliases);
  return (
    <Tag className={cn("whitespace-pre-line break-words [overflow-wrap:anywhere]", className)}>
      {parts.map((part, i) =>
        part.type === "text" ? (
          <span key={i}>{part.value}</span>
        ) : (
          <span key={i} className="whitespace-nowrap">
            {part.aliases.map((alias) => (
              <RefChip key={alias} findingId={findingId} alias={alias} />
            ))}
          </span>
        ),
      )}
    </Tag>
  );
}

/** The reference chip, styled like the report's evidence references, pointing inside one finding. */
export function RefChip({ findingId, alias }: { findingId: string; alias: string }) {
  return (
    <a
      href={`#${evidenceAnchor(findingId, alias)}`}
      data-evidence-ref={findingId}
      className="nums ml-0.5 mr-px inline-flex h-5 min-w-7 items-center justify-center rounded-xs bg-accent-soft px-1 align-[0.08em] text-[0.6875rem] font-semibold text-accent no-underline hover:bg-[color-mix(in_srgb,var(--accent)_16%,transparent)]"
    >
      {alias}
      <span className="sr-only"> (see the post)</span>
    </a>
  );
}
