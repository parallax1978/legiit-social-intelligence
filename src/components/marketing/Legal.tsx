import type { ReactNode } from "react";
import { cn } from "@/lib/ui/cn";

/**
 * The layout of a policy page: title, date, a short summary, a contents list and numbered
 * sections at reading width. The words themselves live in the page files.
 */
export type LegalSection = { id: string; title: string; content: ReactNode };

export function LegalPage({
  title,
  updated,
  summary,
  sections,
}: {
  title: string;
  /** Shown as written, e.g. "11 December 2026". */
  updated: string;
  summary: ReactNode;
  sections: readonly LegalSection[];
}) {
  return (
    <article className="page-x mx-auto w-full max-w-page py-12 sm:py-16">
      <div className="grid gap-12 lg:grid-cols-[14rem_minmax(0,1fr)] lg:gap-16">
        <nav aria-label="On this page" className="hidden lg:block">
          <div className="sticky top-24">
            <p className="text-small font-semibold text-fg">On this page</p>
            <ol className="mt-3 flex flex-col gap-2 border-l border-line">
              {sections.map((s) => (
                <li key={s.id}>
                  <a href={`#${s.id}`} className="-ml-px block border-l border-transparent pl-3 text-small text-muted hover:border-line-strong hover:text-fg">
                    {s.title}
                  </a>
                </li>
              ))}
            </ol>
          </div>
        </nav>
        <div className="min-w-0 max-w-reading">
          <header>
            <h1 className="text-title text-fg sm:text-headline">{title}</h1>
            <p className="mt-3 text-small text-muted">Last updated {updated}</p>
            <div className="mt-6 text-lead text-muted">{summary}</div>
          </header>
          <div className="mt-12 flex flex-col gap-10">
            {sections.map((s, i) => (
              <section key={s.id} id={s.id} aria-labelledby={`${s.id}-title`} className="scroll-mt-24">
                <h2 id={`${s.id}-title`} className="text-section text-fg">
                  <span className="nums mr-2 text-subtle">{i + 1}.</span>
                  {s.title}
                </h2>
                <div className="mt-3 flex flex-col gap-3 text-[1rem] leading-7 text-fg">{s.content}</div>
              </section>
            ))}
          </div>
        </div>
      </div>
    </article>
  );
}

/** A plain bulleted list inside a policy section. */
export function LegalList({ items, className }: { items: readonly ReactNode[]; className?: string }) {
  return (
    <ul className={cn("flex list-disc flex-col gap-1.5 pl-5 marker:text-subtle", className)}>
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

/** An inline link in policy text. */
export function LegalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} className="font-medium text-accent underline underline-offset-4">
      {children}
    </a>
  );
}
