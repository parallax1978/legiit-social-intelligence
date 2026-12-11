import type { ReactNode } from "react";
import { ReportBody } from "@/components/creators/ReportSections";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { EvidenceRefs, Prose } from "@/components/evidence/Prose";
import { Avatar, Notice, Tag } from "@/components/ui/Basics";
import { ButtonLink } from "@/components/ui/Button";
import { compact, dateUTC, plural } from "@/lib/format";
import type { EvidenceItem } from "@/lib/research/types";
import { DRAFT_KIND_LABEL, DRAFT_PLATFORM_LABEL } from "@/lib/research/types";
import type { CreatorReportSnapshot, DraftSnapshot, ResearchSnapshot, SharedReport, SharedView } from "@/lib/share";
import { cn } from "@/lib/ui/cn";
import { Interpretation } from "./Findings";

/**
 * A shared snapshot as a visitor sees it: a frozen research report, creator report or draft,
 * exactly as it was when it was shared, minus any post that has left the library since. Every
 * text field came from the snapshot and is rendered as text. One report per page, so the page-wide
 * evidence anchors (`#evidence-P3`) of `Prose` and `PostEvidence showAlias` are correct here.
 */

type PatternKind = SharedReport["patterns"][number]["kind"];

const PATTERN_LABEL: Record<PatternKind, string> = {
  hook: "Opening",
  topic: "Subject",
  angle: "Angle",
  format: "Format",
  structure: "Structure",
  emotion: "Emotion",
  timing: "Timing",
  narrative: "Story",
};

const AUDIENCE_LABEL: Record<SharedReport["audience"][number]["kind"], string> = {
  frustration: "Frustration",
  question: "Question",
  desire: "What people want",
  objection: "Objection",
  belief: "Belief",
};

const CONFIDENCE: Record<SharedReport["confidence"], { label: string; help: string; tone: "positive" | "neutral" | "caution" }> = {
  strong: { label: "Strong evidence", help: "Several posts from different creators, measured against their usual results.", tone: "positive" },
  moderate: { label: "Moderate evidence", help: "Some measured evidence, from fewer posts or creators than we would like.", tone: "neutral" },
  limited: { label: "Limited evidence", help: "Only a little measured evidence. Treat the conclusions as early.", tone: "caution" },
};

const KIND_EYEBROW: Record<SharedView["kind"], string> = {
  research: "Shared research",
  creator_report: "Shared creator report",
  draft: "Shared draft",
};

/* ------------------------------------------------------------------------------------------------
 * Frame
 * ---------------------------------------------------------------------------------------------- */

/** The top of a shared page: what it is, its title, when it was shared, and a note on withdrawn posts. */
export function SharedHeader({ view, lead, meta }: { view: SharedView; lead?: ReactNode; meta?: ReactNode }) {
  return (
    <header className="flex flex-col gap-4">
      <p className="text-small font-semibold text-accent">{KIND_EYEBROW[view.kind]}</p>
      <h1 className="text-title text-fg sm:text-headline [overflow-wrap:anywhere]">{view.title}</h1>
      {lead ? <div className="max-w-reading text-lead text-muted">{lead}</div> : null}
      <p className="flex flex-wrap items-center gap-x-4 gap-y-2 text-small text-muted">
        <span>Shared {dateUTC(view.sharedAt)}</span>
        {meta}
      </p>
      {view.withdrawn > 0 ? (
        <Notice tone="neutral" title={`${plural(view.withdrawn, "post")} no longer shown`}>
          {view.withdrawn === 1 ? "A post this relied on has" : "Posts this relied on have"} been removed from Legiit Intelligence since it was shared, so{" "}
          {view.withdrawn === 1 ? "it is" : "they are"} left out below, along with any reference to {view.withdrawn === 1 ? "it" : "them"}.
        </Notice>
      ) : null}
    </header>
  );
}

/** The quiet banner near the top of a shared page: who made this possible, and the one action. */
export function SharedBanner() {
  return (
    <aside
      aria-label="About Legiit Intelligence"
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-lg border border-line bg-sunken px-4 py-3.5 sm:px-5"
    >
      <p className="min-w-0 max-w-xl text-[0.9375rem] text-fg">
        Made with Legiit Intelligence: research on what is genuinely working on social media, with the posts behind every claim.
      </p>
      <ButtonLink href="/signup" variant="primary" size="sm">
        Create your free account
      </ButtonLink>
    </aside>
  );
}

function Section({ id, title, description, children, className }: { id: string; title: string; description?: string; children: ReactNode; className?: string }) {
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-5", className)}>
      <div>
        <h2 id={id} className="text-section text-fg">
          {title}
        </h2>
        {description ? <p className="mt-1 max-w-reading text-muted">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

function Entry({ children }: { children: ReactNode }) {
  return <li className="flex min-w-0 flex-col gap-2 border-t border-line pt-5 first:border-t-0 first:pt-0">{children}</li>;
}

function EvidenceList({ items, id = "shared-evidence" }: { items: readonly EvidenceItem[]; id?: string }) {
  if (items.length === 0) return null;
  return (
    <Section id={id} title="The posts behind this" description="Each post as we measured it, with a link to the original on X.">
      <div className="flex flex-col gap-4">
        {items.map((item) => (
          <PostEvidence key={`${item.alias}-${item.post_id}`} item={item} showAlias className="scroll-mt-24" />
        ))}
      </div>
    </Section>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Research report
 * ---------------------------------------------------------------------------------------------- */

export function SharedResearch({ view, snapshot }: { view: SharedView; snapshot: ResearchSnapshot }) {
  const r = snapshot.report;
  const known = new Set(r.evidence.map((e) => e.alias));
  const confidence = CONFIDENCE[r.confidence];
  return (
    <div className="flex flex-col gap-12">
      <SharedHeader
        view={view}
        lead={r.headline !== view.title ? r.headline : undefined}
        meta={
          <>
            <span>
              Posts from {dateUTC(r.window.from)} to {dateUTC(r.window.to)}
            </span>
            <span className="inline-flex items-center gap-2">
              <Tag tone={confidence.tone}>{confidence.label}</Tag>
              <span className="sr-only">{confidence.help}</span>
            </span>
          </>
        }
      />
      <SharedBanner />

      <Section id="shared-answer" title="The answer">
        <Prose text={r.answer} knownRefs={known} className="max-w-reading" />
        <p className="max-w-reading text-small text-subtle">{confidence.help}</p>
      </Section>

      {r.key_findings.length > 0 ? (
        <Section id="shared-findings" title="Key findings">
          <ol className="flex max-w-reading flex-col gap-5">
            {r.key_findings.map((f, i) => (
              <Entry key={i}>
                <h3 className="text-item text-fg">{f.title}</h3>
                <Prose text={f.detail} knownRefs={known} className="text-[0.9375rem] leading-6" />
                <EvidenceRefs refs={f.evidence} knownRefs={known} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.patterns.length > 0 ? (
        <Section id="shared-patterns" title="What keeps working" description="What we saw in the posts, kept apart from our interpretation of why it works.">
          <ol className="flex max-w-reading flex-col gap-5">
            {r.patterns.map((p, i) => (
              <Entry key={i}>
                <p className="flex flex-wrap items-center gap-2 text-small text-muted">
                  <Tag>{PATTERN_LABEL[p.kind]}</Tag>
                  <span>{p.strength === "repeated" ? `Seen across ${plural(p.independent_creators, "creator")}` : "A single example so far"}</span>
                </p>
                <h3 className="text-item text-fg">{p.name}</h3>
                <div>
                  <p className="text-[0.75rem] font-medium text-subtle">What we saw</p>
                  <Prose text={p.observed} knownRefs={known} className="mt-0.5 text-[0.9375rem] leading-6" />
                </div>
                {p.interpretation ? (
                  <Interpretation>
                    <Prose text={p.interpretation} knownRefs={known} className="text-[0.9375rem] leading-6 text-muted" />
                  </Interpretation>
                ) : null}
                <EvidenceRefs refs={p.evidence} knownRefs={known} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.trends.length > 0 ? (
        <Section id="shared-trends" title="Momentum">
          <ol className="flex max-w-reading flex-col gap-5">
            {r.trends.map((t, i) => (
              <Entry key={i}>
                <p className="flex flex-wrap items-center gap-2 text-small text-muted">
                  {t.status === "emerging_signal" ? <Tag tone="caution">Early signal, not yet proven</Tag> : <Tag tone="positive">Growth we measured</Tag>}
                  <span>{plural(t.independent_creators, "creator")} in the evidence</span>
                </p>
                <h3 className="text-item text-fg">{t.name}</h3>
                <Prose text={t.description} knownRefs={known} className="text-[0.9375rem] leading-6" />
                <p className="text-small text-muted">
                  <span className="font-medium text-fg">What this rests on: </span>
                  {t.basis}
                </p>
                <EvidenceRefs refs={t.evidence} knownRefs={known} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.audience.length > 0 || r.debates.length > 0 ? (
        <Section id="shared-audience" title="From the audience">
          <ol className="flex max-w-reading flex-col gap-5">
            {r.audience.map((a, i) => (
              <Entry key={`a${i}`}>
                <p>
                  <Tag>{AUDIENCE_LABEL[a.kind]}</Tag>
                </p>
                <Prose text={a.insight} knownRefs={known} className="text-[0.9375rem] leading-6" />
                <EvidenceRefs refs={a.evidence} knownRefs={known} />
              </Entry>
            ))}
            {r.debates.map((d, i) => (
              <Entry key={`d${i}`}>
                <p>
                  <Tag>Debate</Tag>
                </p>
                <h3 className="text-item text-fg">{d.topic}</h3>
                <ul className="flex flex-col gap-1.5">
                  {d.positions.map((position, j) => (
                    <li key={j} className="flex gap-2.5 text-[0.9375rem] leading-6 text-fg">
                      <span aria-hidden="true" className="mt-2.5 size-1.5 shrink-0 rounded-full bg-line-strong" />
                      <Prose text={position} knownRefs={known} className="min-w-0 text-[0.9375rem] leading-6" />
                    </li>
                  ))}
                </ul>
                <EvidenceRefs refs={d.evidence} knownRefs={known} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.opportunities.length > 0 ? (
        <Section id="shared-ideas" title="Ideas worth making">
          <ol className="flex max-w-reading flex-col gap-5">
            {r.opportunities.map((o, i) => (
              <Entry key={i}>
                <h3 className="text-item text-fg">{o.title}</h3>
                {o.hook ? (
                  <blockquote className="rounded-md bg-sunken px-4 py-3 text-[0.9375rem] leading-6 text-fg">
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
                        <dd className="text-[0.9375rem] text-fg">{row.value}</dd>
                      </div>
                    ))}
                </dl>
                <div className="text-[0.9375rem] leading-6 text-fg">
                  <p className="font-medium">Why now</p>
                  <Prose text={o.why} knownRefs={known} className="mt-0.5 text-[0.9375rem] leading-6" />
                </div>
                {o.original_angle ? (
                  <Interpretation label="Make it your own">
                    <p>{o.original_angle}</p>
                  </Interpretation>
                ) : null}
                <EvidenceRefs refs={o.evidence} knownRefs={known} />
              </Entry>
            ))}
          </ol>
        </Section>
      ) : null}

      {r.creators.length > 0 ? (
        <Section id="shared-creators" title="Creators to watch">
          <ol className="flex max-w-reading flex-col gap-5">
            {r.creators.map((c, i) => {
              const handle = c.handle.replace(/^@+/, "");
              return (
                <Entry key={i}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <Avatar name={handle} size="sm" />
                      <h3 className="truncate text-item text-fg">@{handle}</h3>
                    </div>
                    <a
                      href={`https://x.com/${encodeURIComponent(handle)}`}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="text-small font-medium text-accent hover:underline"
                    >
                      View profile on X<span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  </div>
                  <Interpretation label="Why we picked them">
                    <Prose text={c.why} knownRefs={known} className="text-[0.9375rem] leading-6 text-muted" />
                  </Interpretation>
                  <EvidenceRefs refs={c.evidence} knownRefs={known} />
                </Entry>
              );
            })}
          </ol>
        </Section>
      ) : null}

      <Limitations items={r.limitations} />
      <EvidenceList items={r.evidence} />
    </div>
  );
}

function Limitations({ items }: { items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <Section id="shared-limitations" title="What this could not establish">
      <ul className="flex max-w-reading list-disc flex-col gap-1.5 pl-5 text-[0.9375rem] leading-6 text-muted marker:text-subtle">
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </Section>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Draft
 * ---------------------------------------------------------------------------------------------- */

export function SharedDraftView({ view, snapshot }: { view: SharedView; snapshot: DraftSnapshot }) {
  const d = snapshot.draft;
  const known = new Set(d.evidence.map((e) => e.alias));
  return (
    <div className="flex flex-col gap-12">
      <SharedHeader
        view={view}
        meta={
          <>
            <span>{DRAFT_KIND_LABEL[d.kind]}</span>
            {d.platform ? <span>For {DRAFT_PLATFORM_LABEL[d.platform]}</span> : null}
          </>
        }
      />
      <SharedBanner />

      <Section id="shared-draft" title={d.items.length === 1 ? "The draft" : `The drafts (${d.items.length})`}>
        <ol className="flex max-w-reading flex-col gap-5">
          {d.items.map((item, i) => (
            <li key={i} className="min-w-0 rounded-lg border border-line bg-surface p-5">
              <p className="text-small font-semibold text-muted">{item.label}</p>
              <p className="mt-2 whitespace-pre-wrap break-words text-[1rem] leading-7 text-fg [overflow-wrap:anywhere]">{item.body}</p>
              {item.notes ? (
                <p className="mt-3 whitespace-pre-wrap border-t border-line pt-3 text-small text-muted">
                  <span className="font-medium text-fg">Notes: </span>
                  {item.notes}
                </p>
              ) : null}
              <EvidenceRefs refs={item.evidence} knownRefs={known} className="mt-3" />
            </li>
          ))}
        </ol>
      </Section>

      {d.rationale ? (
        <Section id="shared-rationale" title="Why these">
          <Interpretation className="max-w-reading">
            <Prose text={d.rationale} knownRefs={known} className="text-[0.9375rem] leading-6 text-muted" />
          </Interpretation>
        </Section>
      ) : null}

      <EvidenceList items={d.evidence} />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Creator report
 * ---------------------------------------------------------------------------------------------- */

export function SharedCreatorReport({ view, snapshot }: { view: SharedView; snapshot: CreatorReportSnapshot }) {
  const r = snapshot.report;
  const handle = r.handle.replace(/^@+/, "");
  return (
    <div className="flex flex-col gap-12">
      <SharedHeader
        view={view}
        meta={
          <>
            <span className="inline-flex items-center gap-2">
              <Avatar name={r.profile.display_name ?? handle} size="sm" />
              <span>
                {r.profile.display_name ? `${r.profile.display_name} · ` : null}@{handle}
              </span>
            </span>
            {r.profile.followers !== null ? <span>{compact(r.profile.followers)} followers</span> : null}
            <a
              href={`https://x.com/${encodeURIComponent(handle)}`}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="font-medium text-accent hover:underline"
            >
              View profile on X<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </>
        }
      />
      <SharedBanner />
      <ReportBody report={r} />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * States
 * ---------------------------------------------------------------------------------------------- */

/** A link that is unknown, switched off, or whose content is no longer available. */
export function SharedUnavailable() {
  return (
    <div className="mx-auto flex max-w-xl flex-col items-center py-10 text-center sm:py-16">
      <h1 className="text-title text-fg">This shared link is not available</h1>
      <p className="mt-3 text-lead text-muted">
        The person who shared it may have switched it off, or what it showed is no longer available. Ask them for a new link.
      </p>
      <div className="mt-8 flex flex-col items-center gap-3">
        <ButtonLink href="/signup" variant="primary" size="lg">
          Create your free account
        </ButtonLink>
        <p className="text-small text-muted">Run research like this on your own subject, with the posts behind every claim.</p>
      </div>
    </div>
  );
}
