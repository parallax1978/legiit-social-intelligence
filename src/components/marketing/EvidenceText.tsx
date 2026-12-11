import type { ReactNode } from "react";
import { PostEvidence, PostQuote } from "@/components/evidence/PostEvidence";
import type { EvidenceItem } from "@/lib/research/types";
import { cn } from "@/lib/ui/cn";

/**
 * Text and evidence of one finding on a page that shows several findings.
 *
 * Every finding numbers its own posts from P1, so on a topic page "P1" means a different post in
 * each finding. The report components (`Prose`, `EvidenceRef`, `PostEvidence showAlias`) link to
 * one page-wide `#evidence-P1`, which is right for a single report and wrong here. These helpers
 * scope each reference to its finding: the chip links to `#<scope>-P1`, and the post carries that
 * id. The chips look exactly like `EvidenceRef`.
 *
 * Text is rendered as plain text; it is never parsed as HTML.
 */

const MARKERS = /\[(P\d{1,3}(?:\s*,\s*P\d{1,3})*)\]|\*\*([^*]+)\*\*/g;

/** A DOM id for one post of one finding. */
export function evidenceAnchor(scope: string, alias: string): string {
  return `${scope}-${alias}`;
}

/** A finding's scope: stable and unique on the page. */
export function findingScope(findingId: string): string {
  return `f-${findingId.replace(/[^a-zA-Z0-9-]/g, "")}`;
}

/**
 * Text with its [P3] references turned into chips that point at the posts of the same finding.
 * References to posts that are not shown are dropped, and the spaces they leave are tidied.
 */
export function RefText({ text, scope, known, className }: { text: string; scope: string; known: ReadonlySet<string>; className?: string }) {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(MARKERS)) {
    const at = m.index ?? 0;
    if (at > last) nodes.push(text.slice(last, at));
    if (m[1]) {
      for (const ref of m[1].split(",").map((r) => r.trim())) {
        if (!known.has(ref)) continue;
        nodes.push(<RefChip key={`r${key++}`} href={`#${evidenceAnchor(scope, ref)}`} alias={ref} />);
      }
    } else if (m[2]) {
      nodes.push(
        <strong key={`b${key++}`} className="font-semibold">
          {m[2]}
        </strong>,
      );
    }
    last = at + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return <span className={className}>{tidy(nodes)}</span>;
}

/** Join neighbouring text and tidy the double spaces and loose punctuation that dropped references leave. */
function tidy(nodes: ReactNode[]): ReactNode[] {
  const merged: ReactNode[] = [];
  for (const node of nodes) {
    const prev = merged[merged.length - 1];
    if (typeof node === "string" && typeof prev === "string") merged[merged.length - 1] = prev + node;
    else merged.push(node);
  }
  return merged.map((node, i) => {
    if (typeof node !== "string") return node;
    const s = node.replace(/[ \t]{2,}/g, " ").replace(/\s+([.,;:!?])/g, "$1");
    return i === merged.length - 1 ? s.trimEnd() : s;
  });
}

/** The reference chip, linking inside one finding. Same look as `EvidenceRef`. */
export function RefChip({ href, alias, className }: { href: string; alias: string; className?: string }) {
  return (
    <a
      href={href}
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

/** The set of aliases a list of posts carries. */
export function aliasesOf(items: readonly EvidenceItem[]): Set<string> {
  return new Set(items.map((e) => e.alias));
}

/** The aliases a finding's text cites with [P3] markers, in any of the given texts. */
export function citedAliases(texts: readonly (string | null | undefined)[]): Set<string> {
  const cited = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(MARKERS)) {
      if (!m[1]) continue;
      for (const ref of m[1].split(",")) cited.add(ref.trim());
    }
  }
  return cited;
}

/**
 * The posts behind a finding, each with its reference label. The first `visible` are shown; the
 * rest sit behind a disclosure so a finding never turns into a wall of posts. Posts the text cites
 * (`cited`) come first, so a chip in the text points at a post the reader can already see.
 */
export function ScopedEvidence({
  items,
  scope,
  cited,
  visible = 3,
  variant = "compact",
  columns = 1,
  className,
}: {
  items: readonly EvidenceItem[];
  scope: string;
  cited?: ReadonlySet<string>;
  visible?: number;
  variant?: "compact" | "quote";
  columns?: 1 | 2;
  className?: string;
}) {
  if (items.length === 0) return null;
  const ordered = cited && cited.size > 0 ? [...items.filter((e) => cited.has(e.alias)), ...items.filter((e) => !cited.has(e.alias))] : items;
  const shown = ordered.slice(0, visible);
  const more = ordered.slice(visible);
  const grid = cn("grid gap-4", columns === 2 && variant === "compact" && "md:grid-cols-2");
  const render = (e: EvidenceItem) => (
    <div key={`${e.alias}-${e.post_id}`} id={evidenceAnchor(scope, e.alias)} className="min-w-0 scroll-mt-24">
      {variant === "quote" ? (
        <div className="flex gap-3">
          <AliasLabel alias={e.alias} className="mt-0.5" />
          <PostQuote item={e} className="min-w-0 flex-1" />
        </div>
      ) : (
        <>
          <AliasLabel alias={e.alias} className="mb-1.5" />
          <PostEvidence item={e} variant="compact" />
        </>
      )}
    </div>
  );
  return (
    <div className={className}>
      <div className={grid}>{shown.map(render)}</div>
      {more.length > 0 ? (
        <details className="group/more mt-4">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-xs text-small font-medium text-muted hover:text-fg">
            <svg viewBox="0 0 12 12" className="size-3 transition-transform duration-150 group-open/more:rotate-90" aria-hidden="true">
              <path d="M4.2 2.5 7.8 6 4.2 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {more.length === 1 ? "Show 1 more post" : `Show ${more.length} more posts`}
          </summary>
          <div className={cn(grid, "mt-4")}>{more.map(render)}</div>
        </details>
      ) : null}
    </div>
  );
}

function AliasLabel({ alias, className }: { alias: string; className?: string }) {
  return (
    <span className={cn("nums inline-flex h-6 min-w-8 shrink-0 items-center justify-center rounded-sm bg-accent-soft px-1.5 text-[0.75rem] font-semibold text-accent", className)}>
      {alias}
    </span>
  );
}
