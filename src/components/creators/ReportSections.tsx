import type { ReactNode } from "react";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { EvidenceRefs, Prose } from "@/components/evidence/Prose";
import { Notice, SectionHeading, Stat, Tag } from "@/components/ui/Basics";
import { TimeAgo } from "@/components/ui/Small";
import type { CreatorAssessment, CreatorReport, CreatorStats, Dimension, GradeLetter } from "@/lib/creators/types";
import { compact, dateTimeUTC, dateUTC, multiple, percent } from "@/lib/format";
import type { EvidenceItem } from "@/lib/research/types";
import { cn } from "@/lib/ui/cn";
import { GRADE_WORDS, count, perWeek, signed } from "./labels";

/**
 * The parts of a creator report. Everything shown is either measured from public posts, calculated
 * from those measurements (labelled), or — in "Our interpretation" — written text that code has
 * checked against the evidence. Unknown numbers are "—" with the reason, never zero.
 */

/* ------------------------------------------------------------------------------------------------
 * Grade
 * ---------------------------------------------------------------------------------------------- */

export function GradeSummary({
  grade,
  score,
  reason,
  basis,
  className,
}: {
  grade: GradeLetter | null;
  score: number | null;
  reason: string | null;
  /** One line: what the grade rests on. */
  basis: ReactNode;
  className?: string;
}) {
  if (grade === null || score === null) {
    return (
      <div className={cn("flex flex-col gap-1.5", className)}>
        <p className="text-label uppercase text-subtle">Grade</p>
        <p className="text-section text-fg">No grade yet</p>
        <p className="max-w-xl text-muted">{reason ?? "There is not enough measured to grade this account yet. Everything we could measure is shown below."}</p>
      </div>
    );
  }
  return (
    <div className={cn("flex items-center gap-5", className)}>
      <div
        aria-hidden="true"
        className="flex size-20 shrink-0 items-center justify-center rounded-lg border border-line bg-sunken text-[2.75rem] font-[650] leading-none tracking-[-0.03em] text-fg"
      >
        {grade}
      </div>
      <div className="min-w-0">
        <p className="text-label uppercase text-subtle">Grade</p>
        <p className="mt-1 text-section text-fg">
          <span className="sr-only">Grade {grade}: </span>
          {GRADE_WORDS[grade]}
        </p>
        <p className="mt-0.5 text-muted">
          Score <span className="font-semibold text-fg">{score}</span> of 100 · {basis}
        </p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Measured statistics
 * ---------------------------------------------------------------------------------------------- */

export function MeasuredStats({ stats }: { stats: CreatorStats }) {
  const change = stats.follower_change;
  const breakoutRate = stats.posts_measured > 0 ? stats.breakout_count / stats.posts_measured : null;
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-7 sm:grid-cols-3 lg:grid-cols-4">
      <Stat
        label="Usual views"
        value={compact(stats.median_views)}
        hint={stats.median_views !== null ? `Median of ${count(stats.posts_settled, "recent post")}` : "No post old enough to judge showed a view count"}
      />
      <Stat label="Best post" value={compact(stats.best_views)} hint={stats.best_views !== null ? "Views on the strongest post" : "No view counts were shown"} />
      <Stat
        label="Breakout rate"
        value={breakoutRate !== null ? percent(breakoutRate, 0) : "—"}
        hint={breakoutRate !== null ? `${stats.breakout_count.toLocaleString("en-US")} breakouts in ${count(stats.posts_measured, "measured post")}` : "No posts could be measured"}
      />
      <Stat
        label="High performers"
        value={stats.high_performer_count.toLocaleString("en-US")}
        hint={stats.emerging_count > 0 ? `Plus ${count(stats.emerging_count, "early signal")}` : "Strong reach beyond the usual"}
      />
      <Stat
        label="Interaction rate"
        value={percent(stats.median_engagement_rate)}
        hint={stats.median_engagement_rate !== null ? "Calculated: interactions ÷ views, typical post" : "No post showed both views and interactions"}
      />
      <Stat label="Posts per week" value={perWeek(stats.posts_per_week)} hint={stats.posts_per_week !== null ? "Original posts, recent weeks" : "Too few original posts to tell"} />
      <Stat
        label="Consistency"
        value={percent(stats.consistency, 0)}
        hint={stats.consistency !== null ? "Posts between half and double the usual views" : "Needs more posts old enough to judge"}
      />
      <Stat
        label="Followers"
        value={compact(stats.follower_count)}
        hint={stats.follower_count !== null ? <TimeAgo value={stats.followers_observed_at} prefix="Measured" /> : "Not shown on the profile when we looked"}
      />
      <Stat
        label="Follower change"
        value={change ? signed(change.change) : "—"}
        hint={change ? `${dateUTC(change.from)} to ${dateUTC(change.to)}` : stats.follower_change_note ?? "Needs a second look on a later day"}
      />
      <Stat
        label="Views per follower"
        value={multiple(stats.reach_per_follower)}
        hint={stats.reach_per_follower !== null ? "Calculated: usual views ÷ followers" : "Needs both followers and views"}
      />
      <Stat
        label="Posts read"
        value={stats.posts_read.toLocaleString("en-US")}
        hint={stats.originals_share !== null ? `${percent(stats.originals_share, 0)} original posts` : `Last ${stats.window_days} days`}
      />
    </dl>
  );
}

/* ------------------------------------------------------------------------------------------------
 * How the grade is made up (a meter list: one bar per measured part, aligned)
 * ---------------------------------------------------------------------------------------------- */

export function DimensionMeters({ dimensions }: { dimensions: Dimension[] }) {
  return (
    <ul className="flex flex-col divide-y divide-line border-y border-line">
      {dimensions.map((d) => {
        const value = d.measured && d.score !== null ? Math.round(d.score) : null;
        return (
          <li key={d.key} className="grid grid-cols-1 gap-x-6 gap-y-2 py-4 sm:grid-cols-[13rem_minmax(0,1fr)_4.5rem] sm:items-center">
            <div className="min-w-0">
              <p className="font-medium text-fg">{d.label}</p>
              <p className="text-small text-subtle">Counts for {Math.round(d.weight * 100)}% when measured</p>
            </div>
            <div className="min-w-0">
              {value !== null ? (
                <div
                  role="meter"
                  aria-label={`${d.label}: ${value} out of 100`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={value}
                  className="h-2 w-full overflow-hidden rounded-full bg-accent-soft ring-1 ring-inset ring-[color-mix(in_srgb,var(--accent)_14%,transparent)]"
                >
                  <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(value, 2)}%` }} />
                </div>
              ) : null}
              <p className={cn("text-small text-muted", value !== null && "mt-2")}>{d.explanation}</p>
            </div>
            <p className={cn("text-right font-semibold sm:order-none", value !== null ? "text-fg" : "text-small font-normal text-subtle")}>
              {value !== null ? (
                <>
                  {value}
                  <span className="text-small font-normal text-subtle"> /100</span>
                </>
              ) : (
                "Not measured"
              )}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Our interpretation
 * ---------------------------------------------------------------------------------------------- */

function Points({ title, items, known }: { title: string; items: { text: string; refs: string[] }[]; known: ReadonlySet<string> }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="text-item text-fg">{title}</h3>
      <ul className="mt-2 flex flex-col gap-2.5">
        {items.map((item, i) => (
          <li key={i} className="flex flex-col gap-1 border-l-2 border-line pl-3.5">
            <span className="text-fg">{item.text}</span>
            <EvidenceRefs refs={item.refs} knownRefs={known} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AssessmentSection({ assessment, evidence }: { assessment: CreatorAssessment | null; evidence: EvidenceItem[] }) {
  if (!assessment) {
    return (
      <Notice tone="neutral" title="No written assessment this time">
        We couldn&apos;t prepare the written part of this report. The measured results stand on their own.
      </Notice>
    );
  }
  const known: ReadonlySet<string> = new Set(evidence.map((e) => e.alias));
  return (
    <div className="flex flex-col gap-7">
      <div>
        <p className="text-item text-fg">{assessment.headline}</p>
        <Prose text={assessment.summary} knownRefs={known} className="mt-2" />
      </div>
      <Points title="What works" known={known} items={assessment.what_works.map((w) => ({ text: w.observation, refs: w.evidence }))} />
      <Points title="Strengths" known={known} items={assessment.strengths.map((p) => ({ text: p.point, refs: p.evidence }))} />
      <Points title="Room to improve" known={known} items={assessment.improvements.map((p) => ({ text: p.point, refs: p.evidence }))} />
      {assessment.themes.length > 0 ? (
        <div>
          <h3 className="text-item text-fg">Recurring themes</h3>
          <ul className="mt-2 flex flex-wrap gap-2">
            {assessment.themes.map((t) => (
              <li key={t}>
                <Tag>{t}</Tag>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {assessment.recommendations.length > 0 ? (
        <div>
          <h3 className="text-item text-fg">Ideas to try</h3>
          <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-5 marker:text-subtle">
            {assessment.recommendations.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
          <p className="mt-2 text-small text-subtle">Suggestions based on the posts above, not promises of results.</p>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * The posts behind the report
 * ---------------------------------------------------------------------------------------------- */

const ROLE_HEADINGS: Record<EvidenceItem["role"], { title: string; description: string }> = {
  example: { title: "Proven examples", description: "Breakouts and high performers: posts that clearly beat this account's usual results." },
  emerging: { title: "Early signals", description: "Promising posts that are not proven yet. Treat them as signals, not proof." },
  discussion: { title: "Recent posts for context", description: "Ordinary results, shown so you can see what a typical post looks like." },
};

export function TopPosts({ posts, actions }: { posts: EvidenceItem[]; actions?: (item: EvidenceItem) => ReactNode }) {
  if (posts.length === 0) {
    return <p className="text-muted">None of the posts we read stood out from this account&apos;s usual results, so there are no examples to show.</p>;
  }
  const groups = (["example", "emerging", "discussion"] as const).map((role) => ({ role, items: posts.filter((p) => p.role === role) })).filter((g) => g.items.length > 0);
  return (
    <div className="flex flex-col gap-10">
      {groups.map((g) => (
        <div key={g.role} className="flex flex-col gap-4">
          <SectionHeading as="h3" title={ROLE_HEADINGS[g.role].title} description={ROLE_HEADINGS[g.role].description} />
          {g.items.map((item) => (
            <PostEvidence key={item.post_id} item={item} showAlias actions={actions?.(item)} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function Limitations({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-5 text-muted marker:text-subtle">
      {items.map((l, i) => (
        <li key={i}>{l}</li>
      ))}
    </ul>
  );
}

/* ------------------------------------------------------------------------------------------------
 * The whole report
 * ---------------------------------------------------------------------------------------------- */

export function ReportBody({ report, postActions }: { report: CreatorReport; postActions?: (item: EvidenceItem) => ReactNode }) {
  const s = report.stats;
  return (
    <div className="flex flex-col gap-14">
      <section aria-labelledby="report-grade" className="flex flex-col gap-8">
        <h2 id="report-grade" className="sr-only">
          Grade
        </h2>
        <GradeSummary
          grade={report.grade}
          score={report.score}
          reason={report.grade_reason}
          basis={`${count(s.posts_measured, "measured post")} from the last ${s.window_days} days`}
        />
        <MeasuredStats stats={s} />
        <p className="text-small text-subtle">
          Numbers observed up to {dateTimeUTC(report.observed_at)}. Report prepared {dateTimeUTC(report.generated_at)}. Measured from public posts only.
        </p>
      </section>

      <section aria-labelledby="report-dimensions" className="flex flex-col gap-5">
        <SectionHeading
          title={<span id="report-dimensions">How the grade is made up</span>}
          description="Each part is scored only when we could measure it. Follower count alone never raises the grade."
        />
        <DimensionMeters dimensions={report.dimensions} />
      </section>

      <section aria-labelledby="report-interpretation" className="flex flex-col gap-5">
        <SectionHeading
          title={<span id="report-interpretation">Our interpretation</span>}
          description="Written from the posts below. Every figure was checked against what we measured, and anything we could not support was removed."
        />
        <AssessmentSection assessment={report.assessment} evidence={report.top_posts} />
      </section>

      <section aria-labelledby="report-posts" className="flex flex-col gap-5">
        <SectionHeading title={<span id="report-posts">The posts behind this report</span>} />
        <TopPosts posts={report.top_posts} actions={postActions} />
      </section>

      <section aria-labelledby="report-limits" className="flex flex-col gap-4">
        <SectionHeading title={<span id="report-limits">Limitations</span>} as="h2" />
        <Limitations items={report.limitations} />
      </section>
    </div>
  );
}
