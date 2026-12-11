import type { ReactNode } from "react";
import { Tag } from "@/components/ui/Basics";
import { usd } from "@/lib/format";
import type { CheckState, Spend } from "@/lib/admin/types";
import { cn } from "@/lib/ui/cn";

/**
 * Small display pieces shared by the console pages. Server components; no state.
 */

/** Measured and estimated spend, side by side and never added together. */
export function SpendText({ spend, className }: { spend: Spend; className?: string }) {
  return (
    <span className={cn("nums inline-flex flex-wrap items-baseline gap-x-2", className)}>
      <span>
        {usd(spend.measured)} <span className="text-small font-normal text-muted">reported</span>
      </span>
      {spend.estimated > 0 ? (
        <span>
          + {usd(spend.estimated)} <span className="text-small font-normal text-muted">estimated</span>
        </span>
      ) : null}
    </span>
  );
}

const STATE_TONE: Record<CheckState, "positive" | "caution" | "danger" | "neutral"> = { ok: "positive", warn: "caution", error: "danger", off: "neutral" };
const STATE_WORD: Record<CheckState, string> = { ok: "OK", warn: "Attention", error: "Problem", off: "Off" };

export function StateTag({ state }: { state: CheckState }) {
  return <Tag tone={STATE_TONE[state]}>{STATE_WORD[state]}</Tag>;
}

/** A bordered block with a heading. */
export function Panel({ title, description, action, children, className }: { title?: ReactNode; description?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-lg border border-line bg-surface", className)}>
      {title ? (
        <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-item text-fg">{title}</h2>
            {description ? <p className="mt-0.5 text-small text-muted">{description}</p> : null}
          </div>
          {action ? <div className="shrink-0">{action}</div> : null}
        </header>
      ) : null}
      <div className="px-5 py-4">{children}</div>
    </section>
  );
}

/** A plain data table that scrolls sideways on small screens. */
export function Table({ head, children, className, empty }: { head: ReactNode[]; children: ReactNode; className?: string; empty?: ReactNode }) {
  return (
    <div className={cn("-mx-5 overflow-x-auto px-5", className)}>
      <table className="w-full min-w-[36rem] border-collapse text-left text-[0.875rem]">
        <thead>
          <tr className="border-b border-line text-small text-muted">
            {head.map((h, i) => (
              <th key={i} scope="col" className="whitespace-nowrap py-2 pr-4 font-medium last:pr-0">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
      {empty ? <div className="py-6 text-center text-small text-muted">{empty}</div> : null}
    </div>
  );
}

export function Td({ children, className, nums }: { children: ReactNode; className?: string; nums?: boolean }) {
  return <td className={cn("py-2.5 pr-4 align-top last:pr-0", nums && "nums whitespace-nowrap", className)}>{children}</td>;
}

/** A labelled figure with one plain explanatory line. */
export function Figure({ label, value, line }: { label: string; value: ReactNode; line: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-line px-4 py-3">
      <dt className="text-small text-muted">{label}</dt>
      <dd className="text-[1.0625rem] font-semibold text-fg">{value}</dd>
      <dd className="text-small text-subtle">{line}</dd>
    </div>
  );
}

/** Page heading inside the console. */
export function AdminHeading({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-title text-fg">{title}</h1>
        {description ? <p className="mt-1.5 max-w-3xl text-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-3">{actions}</div> : null}
    </header>
  );
}
