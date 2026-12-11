import Link from "next/link";
import type { ReactNode } from "react";
import { EvidenceRefs, Prose } from "@/components/evidence/Prose";
import { Interpretation } from "@/components/marketing/Findings";
import { ProgressSteps } from "@/components/ui/ProgressSteps";
import { Avatar, Notice, Tag } from "@/components/ui/Basics";
import { TimeAgo } from "@/components/ui/Small";
import { dateUTC } from "@/lib/format";
import type { Report } from "@/lib/research/types";
import { DEPTH_LABEL, type RunView } from "@/lib/research/views";
import { cn } from "@/lib/ui/cn";
import { ComposeButton, RetryButton, SuggestionChip } from "./Buttons";
import { Chevron, EvidenceGroups } from "./Evidence";
import { buildTimeline } from "./progress";
import { AngleList } from "./RunProgress";
import { AUDIENCE_LABEL, CONFIDENCE, PATTERN_LABEL, count, evidenceLine, questionParts } from "./wording";

/**
 * A finished report inside a conversation: the answer first, then findings, patterns, momentum,
 * the audience's voice, ideas, creators and limitations, then the posts behind it grouped by class.
 * Every [P3] in the text links to its post in this report (anchors are scoped per report, since a
 * conversation can hold several reports that each number their posts from P1).
 *
 * All text comes from the report and is rendered as text, never as markup.
 */

export type FinishedRun = RunView & { report: Report };

function Section({ id, title, description, children }: { id: string; title: string; description?: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-5">
      <div>
        <h3 id={id} className="text-section text-fg">
          {title}
        </h3>
        {description ? <p className="mt-1 text-[0.9375rem] text-muted">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

function Entry({ children }: { children: ReactNode }) {
  return <li className="flex min-w-0 flex-col gap-2 border-t border-line pt-5 first:border-t-0 first:pt-0">{children}</li>;
}

const TEXT = "text-[0.9375rem] leading-6 [overflow-wrap:anywhere]";

export function ReportView({
  run,
  scope,
  latest,
  canCreate,
  savedPosts,
}: {
  run: FinishedRun;
  /** Unique on the page: anchors of this report's posts. */
  scope: string;
  /** The conversation's most recent report: suggested follow-ups and "Create from this" live here. */
  latest: boolean;
  canCreate: boolean;
  savedPosts: Readonly<Record<string, string>>;
}) {
  const r = run.report;
  const known = new Set(r.evidence.filter((e) => e.classification !== "unqualified").map((e) => e.alias));
  const confidence = CONFIDENCE[r.confidence];
  const stats = evidenceLine(run.stats);
  const id = (name: string) => `${scope}-${name}`;
  const partial = run.status === "partial";
  const asked = questionParts(run.question).text;

  return (
    <article aria-labelledby={id("title")} className="flex flex-col gap-10">
      <header className="flex flex-col gap-3">
        <p className="text-small font-semibold text-accent">{partial ? "Partial report" : "Report"}</p>
        <h2 id={id("title")} className="text-section text-fg sm:text-title [overflow-wrap:anywhere]">
          {r.headline}
        </h2>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-2 text-small text-muted">
          <Tag tone={confidence.tone}>{confidence.label}</Tag>
          <span>{DEPTH_LABEL[run.depth]}</span>
          <span>
            Posts from {dateUTC(r.window.from)} to {dateUTC(r.window.to)}
          </span>
          {run.completedAt ? <TimeAgo value={run.completedAt} prefix="Finished" /> : null}
        </p>
        {stats ? <p className="text-small text-muted">{stats}</p> : null}
      </header>

      {partial ? (
        <Notice
          tone="caution"
          title="This report rests on less evidence than we aim for"
          action={
            <div className="flex flex-wrap gap-2">
              {run.depth !== "deep" ? (
                <RetryButton runId={run.id} depth="deep">
                  Try a deep dive
                </RetryButton>
              ) : (
                <RetryButton runId={run.id}>Research it again</RetryButton>
              )}
              {latest ? (
                <ComposeButton mode="ask" text={asked}>
                  Ask a narrower question
                </ComposeButton>
              ) : null}
            </div>
          }
        >
          We stopped before finding as much measured evidence as we look for, so treat this as a first look. A deep dive searches from more angles; a narrower question
          often finds stronger examples. What we could not establish is listed below.
        </Notice>
      ) : null}

      <Section id={id("answer")} title="The answer">
        <Prose text={r.answer} knownRefs={known} scope={scope} className="[overflow-wrap:anywhere]" />
        <p className="text-small text-subtle">{confidence.help}</p>
      </Section>

      {r.key_findings.length > 0 ? (
        <Section id={id("findings")} title="Key findings">
          <ol className="flex flex-col gap-5">
            {r.key_findings.map((f, i) => (
              <Entry key={i}>
                <h4 className="text-item text-fg [overflow-wrap:anywhere]">{f.title}</h4>
                <Prose text={f.detail} knownRefs={known} scope={scope} className={TEXT} />
                <EvidenceRefs refs={f.evidence} knownRefs={known} scope={scope} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.patterns.length > 0 ? (
        <Section id={id("patterns")} title="What keeps working" description="What we saw in the posts, kept apart from our interpretation of why it works.">
          <ol className="flex flex-col gap-5">
            {r.patterns.map((p, i) => (
              <Entry key={i}>
                <p className="flex flex-wrap items-center gap-2 text-small text-muted">
                  <Tag>{PATTERN_LABEL[p.kind]}</Tag>
                  <span>{p.strength === "repeated" ? `Seen across ${count(p.independent_creators, "creator")}` : "A single example so far"}</span>
                </p>
                <h4 className="text-item text-fg [overflow-wrap:anywhere]">{p.name}</h4>
                <div>
                  <p className="text-[0.75rem] font-medium text-subtle">What we saw</p>
                  <Prose text={p.observed} knownRefs={known} scope={scope} className={cn("mt-0.5", TEXT)} />
                </div>
                {p.interpretation ? (
                  <Interpretation>
                    <Prose text={p.interpretation} knownRefs={known} scope={scope} className={cn(TEXT, "text-muted")} />
                  </Interpretation>
                ) : null}
                <EvidenceRefs refs={p.evidence} knownRefs={known} scope={scope} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.trends.length > 0 ? (
        <Section id={id("trends")} title="Momentum">
          <ol className="flex flex-col gap-5">
            {r.trends.map((t, i) => (
              <Entry key={i}>
                <p className="flex flex-wrap items-center gap-2 text-small text-muted">
                  {t.status === "emerging_signal" ? <Tag tone="caution">Early signal, not yet proven</Tag> : <Tag tone="positive">Growth we measured</Tag>}
                  <span>{count(t.independent_creators, "creator")} in the evidence</span>
                </p>
                <h4 className="text-item text-fg [overflow-wrap:anywhere]">{t.name}</h4>
                <Prose text={t.description} knownRefs={known} scope={scope} className={TEXT} />
                <p className="text-small text-muted">
                  <span className="font-medium text-fg">What this rests on: </span>
                  {t.basis}
                </p>
                <EvidenceRefs refs={t.evidence} knownRefs={known} scope={scope} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.audience.length > 0 || r.debates.length > 0 ? (
        <Section id={id("audience")} title="From the audience" description="What people say, ask and argue about in the posts and replies we read.">
          <ol className="flex flex-col gap-5">
            {r.audience.map((a, i) => (
              <Entry key={`a${i}`}>
                <p>
                  <Tag>{AUDIENCE_LABEL[a.kind]}</Tag>
                </p>
                <Prose text={a.insight} knownRefs={known} scope={scope} className={TEXT} />
                <EvidenceRefs refs={a.evidence} knownRefs={known} scope={scope} />
              </Entry>
            ))}
            {r.debates.map((d, i) => (
              <Entry key={`d${i}`}>
                <p>
                  <Tag>Debate</Tag>
                </p>
                <h4 className="text-item text-fg [overflow-wrap:anywhere]">{d.topic}</h4>
                <ul className="flex flex-col gap-1.5">
                  {d.positions.map((position, j) => (
                    <li key={j} className="flex gap-2.5">
                      <span aria-hidden="true" className="mt-2.5 size-1.5 shrink-0 rounded-full bg-line-strong" />
                      <Prose text={position} knownRefs={known} scope={scope} className={cn("min-w-0", TEXT)} />
                    </li>
                  ))}
                </ul>
                <EvidenceRefs refs={d.evidence} knownRefs={known} scope={scope} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.opportunities.length > 0 ? (
        <Section id={id("ideas")} title="Ideas worth making" description="Starting points built on the evidence. Make them your own rather than copying the posts.">
          <ol className="flex flex-col gap-5">
            {r.opportunities.map((o, i) => (
              <Entry key={i}>
                <h4 className="text-item text-fg [overflow-wrap:anywhere]">{o.title}</h4>
                {o.hook ? (
                  <blockquote className="rounded-md bg-sunken px-4 py-3 text-[0.9375rem] leading-6 text-fg [overflow-wrap:anywhere]">
                    <span className="sr-only">Opening line: </span>“{o.hook}”
                  </blockquote>
                ) : null}
                <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[6rem_1fr]">
                  {[
                    { label: "Format", value: o.format },
                    { label: "For", value: o.audience },
                  ]
                    .filter((row) => row.value.trim() !== "")
                    .map((row) => (
                      <div key={row.label} className="contents">
                        <dt className="text-small text-muted">{row.label}</dt>
                        <dd className="text-[0.9375rem] text-fg [overflow-wrap:anywhere]">{row.value}</dd>
                      </div>
                    ))}
                </dl>
                <div>
                  <p className="text-[0.9375rem] font-medium text-fg">Why now</p>
                  <Prose text={o.why} knownRefs={known} scope={scope} className={cn("mt-0.5", TEXT)} />
                </div>
                {o.original_angle ? (
                  <Interpretation label="Make it your own">
                    <p className="[overflow-wrap:anywhere]">{o.original_angle}</p>
                  </Interpretation>
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <EvidenceRefs refs={o.evidence} knownRefs={known} scope={scope} />
                  {canCreate ? (
                    <ComposeButton mode="create" text={`Build on the idea “${o.title}”. `}>
                      Draft this
                    </ComposeButton>
                  ) : null}
                </div>
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.creators.length > 0 ? (
        <Section id={id("creators")} title="Creators to watch">
          <ol className="flex flex-col gap-5">
            {r.creators.map((c, i) => {
              const handle = c.handle.replace(/^@+/, "");
              return (
                <Entry key={i}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <Avatar name={handle} size="sm" />
                      <h4 className="truncate text-item text-fg">@{handle}</h4>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-small font-medium">
                      <Link href={`/creators/${encodeURIComponent(handle)}`} className="text-accent hover:underline" prefetch={false}>
                        Creator report
                      </Link>
                      <a href={`https://x.com/${encodeURIComponent(handle)}`} target="_blank" rel="noopener noreferrer nofollow" className="text-accent hover:underline">
                        View on X<span className="sr-only"> (opens in a new tab)</span>
                      </a>
                    </div>
                  </div>
                  <Interpretation label="Why we picked them">
                    <Prose text={c.why} knownRefs={known} scope={scope} className={cn(TEXT, "text-muted")} />
                  </Interpretation>
                  <EvidenceRefs refs={c.evidence} knownRefs={known} scope={scope} />
                </Entry>
              );
            })}
          </ol>
        </Section>
      ) : null}

      {r.limitations.length > 0 ? (
        <Section id={id("limits")} title="What this could not establish">
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-[0.9375rem] leading-6 text-muted marker:text-subtle [overflow-wrap:anywhere]">
            {r.limitations.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </Section>
      ) : null}

      <EvidenceGroups items={r.evidence} scope={scope} savedPosts={savedPosts} canCreate={canCreate} headingId={id("evidence")} />

      {latest && r.followups.length > 0 ? (
        <section aria-labelledby={id("next")} className="flex flex-col gap-3">
          <h3 id={id("next")} className="text-item text-fg">
            Suggested follow-ups
          </h3>
          <div className="flex flex-col items-start gap-2">
            {r.followups.map((q, i) => (
              <SuggestionChip key={i} text={q} />
            ))}
          </div>
        </section>
      ) : null}

      <HowWeDidIt run={run} />
    </article>
  );
}

/** The finished timeline, folded away under the report. */
export function HowWeDidIt({ run, className }: { run: RunView; className?: string }) {
  const timeline = buildTimeline(run);
  if (timeline.steps.length === 0) return null;
  return (
    <details className={cn("group/more rounded-lg border border-line px-4 py-3 sm:px-5", className)}>
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xs text-[0.9375rem] font-medium text-fg">
        <Chevron />
        How we did this research
      </summary>
      <div className="mt-5 flex flex-col gap-5">
        <ProgressSteps steps={timeline.steps} />
        <AngleList timeline={timeline} />
      </div>
    </details>
  );
}
