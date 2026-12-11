import type { ReactNode } from "react";
import { cn } from "@/lib/ui/cn";

/**
 * Renders report text safely: paragraphs, simple "- " lists, **emphasis**, and evidence
 * references such as [P3] (turned into links to the post further down the page).
 * The input is treated as plain text — it is never parsed as HTML.
 * `scope` keeps the links of one block of evidence apart from another on the same page (several
 * findings each with their own P1): pass the same scope to the matching PostEvidence.
 */
export function Prose({ text, knownRefs, className, scope }: { text: string; knownRefs?: ReadonlySet<string>; className?: string; scope?: string }) {
  const blocks = text
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
  return (
    <div className={cn("flex flex-col gap-4 text-[1rem] leading-7 text-fg", className)}>
      {blocks.map((block, i) => {
        const lines = block.split("\n").map((l) => l.trim());
        if (lines.length > 0 && lines.every((l) => /^[-•]\s+/.test(l))) {
          return (
            <ul key={i} className="flex list-disc flex-col gap-1.5 pl-5 marker:text-subtle">
              {lines.map((l, j) => (
                <li key={j}>{inline(l.replace(/^[-•]\s+/, ""), knownRefs, scope)}</li>
              ))}
            </ul>
          );
        }
        return <p key={i}>{inline(lines.join(" "), knownRefs, scope)}</p>;
      })}
    </div>
  );
}

/** Text with [P3] references and **emphasis** turned into elements. */
export function inline(text: string, knownRefs?: ReadonlySet<string>, scope?: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /\[(P\d{1,3}(?:\s*,\s*P\d{1,3})*)\]|\*\*([^*]+)\*\*/g;
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(pattern)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    if (m[1]) {
      const refs = m[1].split(",").map((r) => r.trim());
      refs.forEach((ref) => {
        if (knownRefs && !knownRefs.has(ref)) return;
        out.push(<EvidenceRef key={`r${key++}`} alias={ref} scope={scope} />);
      });
    } else if (m[2]) {
      out.push(
        <strong key={`b${key++}`} className="font-semibold">
          {m[2]}
        </strong>,
      );
    }
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The small reference chip in report text. Clicking it jumps to the post it points at. */
/** The id of the post an evidence reference points at (shared by EvidenceRef and PostEvidence). */
export function evidenceAnchor(alias: string, scope?: string): string {
  return scope ? `evidence-${scope}-${alias}` : `evidence-${alias}`;
}

export function EvidenceRef({ alias, className, scope }: { alias: string; className?: string; scope?: string }) {
  return (
    <a
      href={`#${evidenceAnchor(alias, scope)}`}
      className={cn(
        "nums ml-0.5 mr-px inline-flex h-5 min-w-7 items-center justify-center rounded-xs bg-accent-soft px-1 align-[0.08em] text-[0.6875rem] font-semibold text-accent no-underline hover:bg-[color-mix(in_srgb,var(--accent)_16%,transparent)]",
        className,
      )}
    >
      {alias}
      <span className="sr-only"> (see the post)</span>
    </a>
  );
}

/** A row of reference chips for a finding. */
export function EvidenceRefs({ refs, knownRefs, className, scope }: { refs: string[]; knownRefs?: ReadonlySet<string>; className?: string; scope?: string }) {
  const shown = knownRefs ? refs.filter((r) => knownRefs.has(r)) : refs;
  if (shown.length === 0) return null;
  return (
    <span className={cn("inline-flex flex-wrap items-center gap-1", className)}>
      <span className="text-small text-subtle">Evidence</span>
      {shown.map((r) => (
        <EvidenceRef key={r} alias={r} scope={scope} />
      ))}
    </span>
  );
}
