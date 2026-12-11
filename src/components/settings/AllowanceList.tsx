import type { ReactNode } from "react";
import type { Allowance } from "@/lib/limits/usage";
import { cn } from "@/lib/ui/cn";
import { ALLOWANCE_COPY, usedShare } from "./copy";

/** "3 of 8 used", "No daily limit", "Not available right now". */
function usedText(allowance: Pick<Allowance, "used" | "limit">): string {
  if (allowance.limit === null) return "No daily limit";
  if (allowance.limit <= 0) return "Not available right now";
  return `${allowance.used.toLocaleString("en-US")} of ${allowance.limit.toLocaleString("en-US")} used`;
}

function leftText(allowance: Pick<Allowance, "remaining" | "limit">): string | null {
  if (allowance.limit === null || allowance.limit <= 0 || allowance.remaining === null) return null;
  if (allowance.remaining === 0) return "None left today";
  return `${allowance.remaining.toLocaleString("en-US")} left today`;
}

/** Today's allowances as a list: what each one is for, how much is used, how much is left. */
export function AllowanceList({ allowances, notes = {} }: { allowances: Pick<Allowance, "kind" | "used" | "limit" | "remaining">[]; notes?: Partial<Record<Allowance["kind"], ReactNode>> }) {
  return (
    <ul className="flex flex-col divide-y divide-[var(--border)] border-y border-line">
      {allowances.map((allowance) => {
        const copy = ALLOWANCE_COPY[allowance.kind];
        const share = usedShare(allowance.used, allowance.limit);
        const left = leftText(allowance);
        const exhausted = allowance.limit !== null && (allowance.limit <= 0 || allowance.used >= allowance.limit);
        return (
          <li key={allowance.kind} className="flex flex-col gap-2 py-4 sm:flex-row sm:items-start sm:gap-6">
            <div className="min-w-0 flex-1">
              <p className="text-[0.9375rem] font-medium text-fg">{copy.label}</p>
              <p className="mt-0.5 text-small text-muted">{copy.hint}</p>
              {notes[allowance.kind] ? <p className="mt-1 text-small text-muted">{notes[allowance.kind]}</p> : null}
            </div>
            <div className="flex shrink-0 flex-col gap-1.5 sm:w-48 sm:items-end">
              <p className="nums text-[0.9375rem] text-fg">{usedText(allowance)}</p>
              {share !== null ? (
                <span aria-hidden="true" className="block h-1.5 w-full overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--text)_8%,transparent)] sm:w-40">
                  <span
                    className={cn("block h-full rounded-full", exhausted ? "bg-caution" : "bg-accent")}
                    style={{ width: `${Math.round(share * 100)}%` }}
                  />
                </span>
              ) : null}
              {left ? <p className={cn("nums text-small", exhausted ? "text-caution" : "text-subtle")}>{left}</p> : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
