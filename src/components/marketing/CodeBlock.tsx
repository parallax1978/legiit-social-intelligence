import { CopyButton } from "@/components/ui/Small";
import { cn } from "@/lib/ui/cn";

/**
 * A block of code or a command, shown exactly as typed, with a copy button. The text is rendered as
 * text (never as markup) and scrolls sideways on small screens instead of wrapping.
 */
export function CodeBlock({ code, label, className }: { code: string; label?: string; className?: string }) {
  return (
    <figure className={cn("min-w-0 overflow-hidden rounded-md border border-line bg-sunken", className)}>
      <figcaption className="flex items-center justify-between gap-4 border-b border-line py-1.5 pl-4 pr-1.5">
        <span className="truncate text-[0.75rem] font-medium text-muted">{label ?? "Example"}</span>
        <CopyButton value={code} label="Copy" className="shrink-0" />
      </figcaption>
      <pre className="overflow-x-auto px-4 py-3.5 font-mono text-[0.8125rem] leading-[1.6] text-fg" tabIndex={0}>
        <code>{code}</code>
      </pre>
    </figure>
  );
}

/** A short piece of code inside a sentence. */
export function InlineCode({ children, className }: { children: string; className?: string }) {
  return <code className={cn("rounded-xs bg-sunken px-1 py-px font-mono text-[0.85em] text-fg [overflow-wrap:anywhere]", className)}>{children}</code>;
}
