import type { EvidenceItem } from "@/lib/research/types";
import { compact, dateTimeUTC, multiple, percent } from "@/lib/format";
import { cn } from "@/lib/ui/cn";

type Row = { label: string; value: string; basis: "Reported by X search" | "Confirmed on a second check" | "Calculated"; note?: string };

/**
 * The working behind a post's class: what was measured, what was calculated from it and when.
 * Calculated values are labelled as such; nothing here is an interpretation.
 */
export function HowWeKnow({ item, className }: { item: EvidenceItem; className?: string }) {
  const f = item.facts;
  const reported = item.evidence_kind === "corroborated" ? "Confirmed on a second check" : "Reported by X search";
  const rows: Row[] = [];

  rows.push({
    label: "Numbers measured",
    value: item.observed_at ? dateTimeUTC(item.observed_at) : "Time not recorded",
    basis: reported,
    note:
      f.observation_count && f.observation_count > 1
        ? `Checked ${f.observation_count} times`
        : "Checked once so far",
  });

  if (f.baseline_median_views !== null && f.baseline_sample !== null) {
    rows.push({
      label: "This creator's usual",
      value: `${compact(f.baseline_median_views)} views`,
      basis: "Calculated",
      note: `Median of ${f.baseline_sample} recent posts, not counting this one${f.baseline_reliability === "limited" ? " (a small sample)" : ""}`,
    });
  } else {
    rows.push({
      label: "This creator's usual",
      value: "Not established",
      basis: "Calculated",
      note: "We have not measured enough of this creator's recent posts to compare",
    });
  }

  if (f.outlier_ratio !== null) {
    rows.push({
      label: "Compared with their usual",
      value: multiple(f.outlier_ratio),
      basis: "Calculated",
      note: item.flags.still_growing ? "The post is still young, so this is a lower bound" : undefined,
    });
  }

  if (f.niche_percentile !== null) {
    rows.push({
      label: "Compared with the subject",
      value: `More reach than about ${percent(f.niche_percentile, 0)} of posts`,
      basis: "Calculated",
      note: "Among the posts we have measured on this subject",
    });
  }

  if (f.follower_reach !== null) {
    rows.push({
      label: "Views per follower",
      value: multiple(f.follower_reach),
      basis: "Calculated",
      note: "Reach relative to audience size. This is a different measure from the comparison with their usual",
    });
  }

  if (f.engagement_rate !== null) {
    rows.push({ label: "Interactions per view", value: percent(f.engagement_rate), basis: "Calculated" });
  }

  if (f.observed_velocity !== null) {
    rows.push({
      label: "Growth between checks",
      value: `${f.observed_velocity >= 0 ? "+" : ""}${compact(f.observed_velocity)} views per hour`,
      basis: "Calculated",
      note: "Measured between our two most recent checks",
    });
  }

  const cautions: string[] = [];
  if (item.flags.views_unavailable) cautions.push("View count was not reported for this post, so it was judged on interactions alone.");
  if (item.flags.typical_for_account) cautions.push("This is a normal result for this account, not a standout.");
  if (item.flags.large_account_unverified) cautions.push("A large account with no measured history: we cannot say whether this is unusual for them.");
  if (item.flags.weak_engagement) cautions.push("Fewer interactions than this much reach normally brings.");

  return (
    <details className={cn("group/hwk", className)}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-xs text-small font-medium text-muted hover:text-fg">
        <svg viewBox="0 0 12 12" className="size-3 transition-transform duration-150 group-open/hwk:rotate-90" aria-hidden="true">
          <path d="M4.2 2.5 7.8 6 4.2 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        How we know
      </summary>
      <div className="mt-3 rounded-md bg-sunken px-4 py-1">
        <dl className="divide-y divide-line">
          {rows.map((row) => (
            <div key={row.label} className="grid grid-cols-1 gap-x-6 gap-y-0.5 py-2.5 sm:grid-cols-[11rem_1fr]">
              <dt className="text-small text-muted">{row.label}</dt>
              <dd className="min-w-0">
                <span className="nums text-[0.9375rem] font-medium text-fg">{row.value}</span>
                <span className="ml-2 text-[0.75rem] text-subtle">{row.basis}</span>
                {row.note ? <p className="mt-0.5 text-small text-muted">{row.note}</p> : null}
              </dd>
            </div>
          ))}
        </dl>
        {cautions.length > 0 ? (
          <ul className="border-t border-line py-2.5 text-small text-muted">
            {cautions.map((c) => (
              <li key={c} className="py-0.5">
                {c}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </details>
  );
}
