import Link from "next/link";
import type { ReactNode } from "react";
import { Avatar, Notice, SectionHeading, Sparkline, Stat, Tag } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { ClampedText, TimeAgo } from "@/components/ui/Small";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import type { CreatorHistoryView, CreatorReportSummary, PublicCreatorView } from "@/lib/creators/types";
import { compact, dateUTC, percent } from "@/lib/format";
import { cn } from "@/lib/ui/cn";
import { GradeSummary } from "./ReportSections";
import { REPORT_STATUS_LABEL, REPORT_STATUS_TONE, count, perWeek, signed } from "./labels";

/**
 * Presentation pieces of a creator's page. Server-safe and pure: they render what they are given.
 * Text from X (names, bios, posts) is untrusted and is only ever rendered as plain text.
 */

/** The account's name, handle, bio and followers as we last saw them, with a link to X. */
export function CreatorHeader({
  handle,
  displayName,
  bio,
  followers,
  followersObservedAt,
  url,
  actions,
}: {
  handle: string;
  displayName: string | null;
  bio: string | null;
  followers: number | null;
  followersObservedAt: string | null;
  url: string;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 gap-4">
        <Avatar name={displayName ?? handle} size="lg" />
        <div className="min-w-0">
          <h1 className="text-title text-fg [overflow-wrap:anywhere]">{displayName ?? `@${handle}`}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
            {displayName ? (
              <>
                <span>@{handle}</span>
                <span aria-hidden="true" className="text-subtle">
                  ·
                </span>
              </>
            ) : null}
            <span>
              {followers !== null ? (
                <>
                  <span className="font-semibold text-fg">{compact(followers)}</span> followers{" "}
                  <TimeAgo value={followersObservedAt} prefix="· measured" className="text-subtle" />
                </>
              ) : (
                "Followers not shown"
              )}
            </span>
            <a href={url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-accent underline-offset-2 hover:underline">
              View on X<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </p>
          {bio ? <ClampedText text={bio} lines={3} className="mt-3 max-w-2xl text-muted" /> : null}
        </div>
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

/** The note every creator page carries. */
export function IndependenceNote({ handle, className }: { handle: string; className?: string }) {
  return (
    <p className={cn("max-w-3xl text-small text-subtle", className)}>
      Public data only: everything here comes from posts and profile details anyone can see on X. We never see private analytics. Legiit
      Intelligence is independent and not affiliated with @{handle} or with X Corp. Entering a handle does not claim ownership of the account.
    </p>
  );
}

const RELIABILITY_WORDS: Record<"reliable" | "limited" | "insufficient", string> = {
  reliable: "Enough recent posts to be dependable",
  limited: "Based on a small number of posts, so treat it as a rough guide",
  insufficient: "Too few recent posts to say what is usual",
};

/** The public part of a creator's page: grade, usual results, ranking and proven examples. */
export function PublicCreatorSections({ creator }: { creator: PublicCreatorView }) {
  const u = creator.usual;
  return (
    <div className="flex flex-col gap-14">
      <section aria-labelledby="public-grade" className="flex flex-col gap-6">
        <h2 id="public-grade" className="sr-only">
          Grade
        </h2>
        {creator.grade ? (
          <GradeSummary
            grade={creator.grade.grade}
            score={creator.grade.score}
            reason={null}
            basis={
              <>
                {count(creator.grade.postsMeasured, "measured post")}, graded <TimeAgo value={creator.grade.generated_at} />
              </>
            }
          />
        ) : (
          <GradeSummary grade={null} score={null} reason="This account hasn't been graded yet." basis={null} />
        )}
        {creator.ranking ? (
          <p className="text-muted">
            <Tag tone="accent">#{creator.ranking.position}</Tag>{" "}
            <span className="ml-1">
              in the{" "}
              <Link href="/rankings" className="font-medium text-accent underline-offset-2 hover:underline">
                creator rankings
              </Link>
              , which list only accounts whose owners chose to join.
            </span>
          </p>
        ) : null}
      </section>

      <section aria-labelledby="public-usual" className="flex flex-col gap-5">
        <SectionHeading
          title={<span id="public-usual">This creator&apos;s usual results</span>}
          description="What a typical recent post from this account achieves. Breakouts are measured against this, not against other accounts."
        />
        {u && u.reliability !== "insufficient" ? (
          <>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-7 sm:grid-cols-4">
              <Stat label="Usual views" value={compact(u.medianViews)} hint="Typical post" />
              <Stat
                label="Usual range"
                value={u.p25Views !== null && u.p75Views !== null ? `${compact(u.p25Views)}–${compact(u.p75Views)}` : "—"}
                hint={u.p25Views !== null && u.p75Views !== null ? "Middle half of posts" : "Needs more posts with views"}
              />
              <Stat label="Interaction rate" value={percent(u.medianEngagementRate)} hint={u.medianEngagementRate !== null ? "Calculated: interactions ÷ views" : "Not enough to tell"} />
              <Stat label="Posts per week" value={perWeek(u.postsPerWeek)} hint={u.postsPerWeek !== null ? "Recent weeks" : "Not enough to tell"} />
            </dl>
            <p className="text-small text-subtle">
              From {count(u.sampleSize, "post")} in the last {u.windowDays} days. {RELIABILITY_WORDS[u.reliability]}. Worked out <TimeAgo value={u.computedAt} />.
            </p>
          </>
        ) : (
          <p className="text-muted">{RELIABILITY_WORDS.insufficient}. We show what we measured once there is enough to go on.</p>
        )}
      </section>

      <section aria-labelledby="public-examples" className="flex flex-col gap-5">
        <SectionHeading
          title={<span id="public-examples">Posts that beat this account&apos;s usual results</span>}
          description="Breakouts and high performers we found, each with what was measured and when."
        />
        {creator.examples.length > 0 ? (
          <div className="flex flex-col gap-4">
            {creator.examples.map((item) => (
              <PostEvidence key={item.post_id} item={item} />
            ))}
          </div>
        ) : (
          <p className="text-muted">We haven&apos;t found a post that clearly beat this account&apos;s usual results yet.</p>
        )}
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Tracked history (the requester's own reports on this account)
 * ---------------------------------------------------------------------------------------------- */

function change(value: number | null, format: (n: number) => string, unit = ""): string {
  if (value === null) return "—";
  return `${signed(value, format)}${unit}`;
}

export function CreatorHistory({ history }: { history: CreatorHistoryView }) {
  const reports = [...history.reports].reverse();
  const followerValues = history.followers.map((f) => f.followers);
  const latestChange = history.changes.length > 0 ? history.changes[history.changes.length - 1] : null;
  if (reports.length === 0 && history.followers.length === 0) {
    return <p className="text-muted">History builds up as you get newer reports on this account.</p>;
  }
  return (
    <div className="flex flex-col gap-8">
      {latestChange ? (
        <div>
          <p className="text-small text-muted">Since your previous report ({count(latestChange.days, "day")} earlier)</p>
          <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-6 sm:grid-cols-5">
            <Stat label="Score" value={change(latestChange.score, (n) => String(Math.round(n)))} />
            <Stat label="Usual views" value={change(latestChange.medianViews, (n) => compact(n))} />
            <Stat label="Followers" value={change(latestChange.followers, (n) => compact(n))} />
            <Stat label="Posts per week" value={change(latestChange.postsPerWeek, (n) => perWeek(n))} />
            <Stat label="Breakouts" value={change(latestChange.breakouts, (n) => String(Math.round(n)))} />
          </dl>
          <p className="mt-3 text-small text-subtle">Only values measured in both reports are compared. &ldquo;—&rdquo; means one of them couldn&apos;t measure it.</p>
        </div>
      ) : null}

      {reports.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[40rem] whitespace-nowrap text-left text-[0.9375rem]">
            <caption className="sr-only">Your reports on @{history.handle}, newest first</caption>
            <thead className="bg-sunken text-small text-muted">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-medium">Report</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Grade</th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">Usual views</th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">Best post</th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">Breakouts</th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">Posts / week</th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">Followers</th>
              </tr>
            </thead>
            <tbody className="nums divide-y divide-line">
              {reports.map((r) => (
                <tr key={r.reportId}>
                  <th scope="row" className="px-4 py-3 font-normal text-fg">{dateUTC(r.date)}</th>
                  <td className="px-4 py-3">{r.grade && r.score !== null ? `${r.grade} · ${r.score}` : "Not graded"}</td>
                  <td className="px-4 py-3 text-right">{compact(r.stats.medianViews)}</td>
                  <td className="px-4 py-3 text-right">{compact(r.stats.bestViews)}</td>
                  <td className="px-4 py-3 text-right">{r.stats.breakouts.toLocaleString("en-US")}</td>
                  <td className="px-4 py-3 text-right">{perWeek(r.stats.postsPerWeek)}</td>
                  <td className="px-4 py-3 text-right">{compact(r.stats.followers)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {history.followers.length > 0 ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <p className="text-item text-fg">Followers as we measured them</p>
            {followerValues.length >= 3 ? <Sparkline values={followerValues} width={140} height={32} label={`Followers of @${history.handle} over time`} /> : null}
          </div>
          <ul className="nums flex flex-wrap gap-x-6 gap-y-1.5 text-small text-muted">
            {[...history.followers].reverse().slice(0, 12).map((f) => (
              <li key={f.observedAt}>
                <span className="text-fg">{compact(f.followers)}</span> on {dateUTC(f.observedAt)}
              </li>
            ))}
          </ul>
          <p className="text-small text-subtle">Only counts we actually saw. Nothing is filled in between.</p>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * The customer's report list
 * ---------------------------------------------------------------------------------------------- */

export function ReportListItem({ report, more = 0 }: { report: CreatorReportSummary; more?: number }) {
  return (
    <li>
      <Link
        href={`/creators/${encodeURIComponent(report.handle.toLowerCase())}`}
        className="flex items-center justify-between gap-4 rounded-md px-3 py-3 transition-colors hover:bg-sunken focus-visible:bg-sunken"
      >
        <span className="flex min-w-0 items-center gap-3">
          <Avatar name={report.handle} size="sm" />
          <span className="min-w-0">
            <span className="block truncate font-medium text-fg">@{report.handle}</span>
            <span className="block text-small text-muted">
              <TimeAgo value={report.createdAt} prefix="Asked" />
              {more > 0 ? ` · ${count(more, "earlier report")}` : null}
            </span>
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-3">
          {report.status === "complete" && report.grade ? (
            <span className="nums text-[0.9375rem] font-semibold text-fg">
              {report.grade}
              <span className="ml-1 text-small font-normal text-muted">{report.score}</span>
            </span>
          ) : null}
          {report.status !== "complete" || !report.grade ? <Tag tone={REPORT_STATUS_TONE[report.status]}>{report.status === "complete" ? "Not graded" : REPORT_STATUS_LABEL[report.status]}</Tag> : null}
        </span>
      </Link>
    </li>
  );
}

/** Prompt shown to a signed-in visitor on a creator they have no report on and that has no public page. */
export function GetReportPrompt({ handle, action }: { handle: string; action: ReactNode }) {
  return (
    <Notice tone="accent" title={`Get a report on @${handle}`}>
      <p>We&apos;ll read the account&apos;s recent public posts, work out its usual results, and show which posts beat them and what they have in common.</p>
      <div className="mt-3">{action}</div>
    </Notice>
  );
}

export function SignUpPrompt({ handle }: { handle: string }) {
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-6 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <p className="text-item text-fg">See the full report on @{handle}</p>
        <p className="mt-1 max-w-xl text-muted">
          How the grade is made up, what the best posts have in common, and how the account changes over time. The account is free.
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        <ButtonLink href="/signup" variant="primary">
          Create free account
        </ButtonLink>
        <ButtonLink href={`/login?next=${encodeURIComponent(`/creators/${handle}`)}`} variant="ghost">
          Sign in
        </ButtonLink>
      </div>
    </div>
  );
}
