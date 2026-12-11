import type { ReactNode } from "react";
import { ClassLabel, ClassMark } from "@/components/evidence/ClassLabel";
import { PostEvidence } from "@/components/evidence/PostEvidence";
import { Avatar } from "@/components/ui/Basics";
import type { Finding, FindingBody } from "@/lib/feed/types";
import { compact, plural } from "@/lib/format";
import { cn } from "@/lib/ui/cn";
import { RefText, ScopedEvidence, aliasesOf, citedAliases, findingScope } from "./EvidenceText";

/**
 * Findings as public pages show them. Everything here renders what the library established:
 * the class, the numbers and the evidence level come from the finding as stored (written under the
 * one qualification engine); nothing is re-ranked, re-classed or recomputed. What was observed is
 * kept apart from what is interpreted, and interpretation is labelled as such.
 */

type BodyOf<K extends FindingBody["kind"]> = Extract<FindingBody, { kind: K }>;

const VOICE_LABEL: Record<BodyOf<"audience_voice">["voice_kind"], string> = {
  frustration: "Frustration",
  question: "Question",
  desire: "What people want",
  objection: "Objection",
  belief: "Belief",
};

const PATTERN_LABEL: Record<BodyOf<"pattern">["pattern_kind"], string> = {
  hook: "Opening",
  topic: "Subject",
  angle: "Angle",
  format: "Format",
  structure: "Structure",
  emotion: "Emotion",
  timing: "Timing",
  narrative: "Story",
};

/** "Early signal" for a signal, otherwise how many independent creators the evidence spans. */
export function evidenceLevelText(finding: Pick<Finding, "evidenceLevel" | "independentCreators">): string {
  if (finding.evidenceLevel === "signal") return "Early signal, not yet proven";
  return finding.independentCreators > 1 ? `Seen in posts from ${finding.independentCreators} different creators` : "Backed by measured evidence";
}

/** A small label naming what was interpreted rather than observed. */
export function Interpretation({ children, className, label = "Our interpretation" }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <div className={cn("border-l-2 border-line pl-3.5", className)}>
      <p className="text-[0.75rem] font-medium text-subtle">{label}</p>
      <div className="mt-0.5 text-[0.9375rem] text-muted">{children}</div>
    </div>
  );
}

function Kicker({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "caution" | "accent" }) {
  return (
    <p
      className={cn(
        "flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-small font-semibold",
        tone === "caution" ? "text-caution" : tone === "accent" ? "text-accent" : "text-muted",
      )}
    >
      {children}
    </p>
  );
}

function FindingFrame({ id, children, className }: { id: string; children: ReactNode; className?: string }) {
  return (
    <article id={id} className={cn("min-w-0 scroll-mt-24 border-t border-line pt-6 first:border-t-0 first:pt-0", className)}>
      {children}
    </article>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Standout posts
 * ---------------------------------------------------------------------------------------------- */

/** One standout: its title, the post with its measured numbers, and the takeaway as interpretation. */
export function StandoutFinding({ finding, headingLevel = "h3" }: { finding: Finding; headingLevel?: "h3" | "h4" }) {
  if (finding.body.kind !== "standout_post") return null;
  const post = finding.body.evidence[0];
  if (!post) return null;
  const Heading = headingLevel;
  return (
    <FindingFrame id={findingScope(finding.id)}>
      <Heading className="text-item text-fg">{finding.title}</Heading>
      <PostEvidence item={post} className="mt-4" />
      {finding.body.takeaway ? (
        <Interpretation className="mt-4">
          <p>{finding.body.takeaway}</p>
        </Interpretation>
      ) : null}
    </FindingFrame>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Momentum: emerging subjects and trends
 * ---------------------------------------------------------------------------------------------- */

export function MomentumFinding({ finding }: { finding: Finding }) {
  const body = finding.body;
  if (body.kind !== "emerging_topic" && body.kind !== "trend") return null;
  const scope = findingScope(finding.id);
  const known = aliasesOf(body.evidence);
  const emerging = body.kind === "emerging_topic";
  return (
    <FindingFrame id={scope}>
      <Kicker tone={emerging ? "caution" : "muted"}>
        {emerging ? <ClassMark classification="emerging" /> : null}
        {emerging ? "Emerging subject" : "Trend"}
        <span className="font-normal text-subtle">· {evidenceLevelText(finding)}</span>
      </Kicker>
      <h3 className="mt-2 text-item text-fg">{finding.title}</h3>
      <p className="mt-2 max-w-reading text-[0.9375rem] leading-6 text-fg">
        <RefText text={body.description} scope={scope} known={known} />
      </p>
      <p className="mt-3 max-w-reading text-small text-muted">
        <span className="font-medium text-fg">What this rests on: </span>
        {body.basis}
      </p>
      <ScopedEvidence items={body.evidence} scope={scope} cited={citedAliases([body.description])} visible={2} columns={2} className="mt-5" />
    </FindingFrame>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Patterns
 * ---------------------------------------------------------------------------------------------- */

export function PatternFinding({ finding }: { finding: Finding }) {
  const body = finding.body;
  if (body.kind !== "pattern") return null;
  const scope = findingScope(finding.id);
  const known = aliasesOf(body.evidence);
  return (
    <FindingFrame id={scope}>
      <Kicker>
        {PATTERN_LABEL[body.pattern_kind]} <span className="font-normal text-subtle">· {evidenceLevelText(finding)}</span>
      </Kicker>
      <h3 className="mt-2 text-item text-fg">{finding.title}</h3>
      <div className="mt-3 grid max-w-reading gap-3">
        <div>
          <p className="text-[0.75rem] font-medium text-subtle">What we saw</p>
          <p className="mt-0.5 text-[0.9375rem] leading-6 text-fg">
            <RefText text={body.observed} scope={scope} known={known} />
          </p>
        </div>
        {body.interpretation ? (
          <Interpretation>
            <p>
              <RefText text={body.interpretation} scope={scope} known={known} />
            </p>
          </Interpretation>
        ) : null}
      </div>
      <ScopedEvidence items={body.evidence} scope={scope} cited={citedAliases([body.observed, body.interpretation])} visible={2} columns={2} className="mt-5" />
    </FindingFrame>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Audience voices and debates
 * ---------------------------------------------------------------------------------------------- */

export function VoiceFinding({ finding }: { finding: Finding }) {
  const body = finding.body;
  if (body.kind !== "audience_voice" && body.kind !== "debate") return null;
  const scope = findingScope(finding.id);
  const known = aliasesOf(body.evidence);
  return (
    <FindingFrame id={scope}>
      <Kicker>
        {body.kind === "audience_voice" ? VOICE_LABEL[body.voice_kind] : "Debate"}
        <span className="font-normal text-subtle">· {plural(finding.independentCreators, "person", "people")} in this evidence</span>
      </Kicker>
      <h3 className="mt-2 text-item text-fg">{finding.title}</h3>
      {body.kind === "audience_voice" ? (
        <p className="mt-2 max-w-reading text-[0.9375rem] leading-6 text-fg">
          <RefText text={body.insight} scope={scope} known={known} />
        </p>
      ) : (
        <ul className="mt-3 flex max-w-reading flex-col gap-2">
          {body.positions.map((position, i) => (
            <li key={i} className="flex gap-2.5 text-[0.9375rem] leading-6 text-fg">
              <span aria-hidden="true" className="mt-2.5 size-1.5 shrink-0 rounded-full bg-line-strong" />
              <span>
                <RefText text={position} scope={scope} known={known} />
              </span>
            </li>
          ))}
        </ul>
      )}
      <ScopedEvidence
        items={body.evidence}
        scope={scope}
        cited={citedAliases(body.kind === "audience_voice" ? [body.insight] : body.positions)}
        visible={3}
        variant="quote"
        className="mt-5"
      />
    </FindingFrame>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Ideas
 * ---------------------------------------------------------------------------------------------- */

export function OpportunityFinding({ finding }: { finding: Finding }) {
  const body = finding.body;
  if (body.kind !== "opportunity") return null;
  const scope = findingScope(finding.id);
  const known = aliasesOf(body.evidence);
  const rows: { label: string; value: string }[] = [
    { label: "Format", value: body.format },
    { label: "For", value: body.audience },
  ].filter((r) => r.value.trim() !== "");
  return (
    <FindingFrame id={scope}>
      <Kicker tone={finding.evidenceLevel === "signal" ? "caution" : "muted"}>{evidenceLevelText(finding)}</Kicker>
      <h3 className="mt-2 text-item text-fg">{finding.title}</h3>
      {body.hook ? (
        <blockquote className="mt-3 max-w-reading rounded-md bg-sunken px-4 py-3 text-[0.9375rem] leading-6 text-fg">
          <span className="sr-only">Opening line: </span>“{body.hook}”
        </blockquote>
      ) : null}
      {rows.length > 0 ? (
        <dl className="mt-3 grid max-w-reading gap-x-6 gap-y-1 sm:grid-cols-[6rem_1fr]">
          {rows.map((r) => (
            <div key={r.label} className="contents">
              <dt className="text-small text-muted">{r.label}</dt>
              <dd className="text-[0.9375rem] text-fg">{r.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <p className="mt-3 max-w-reading text-[0.9375rem] leading-6 text-fg">
        <span className="font-medium">Why now: </span>
        <RefText text={body.why} scope={scope} known={known} />
      </p>
      {body.original_angle ? (
        <Interpretation className="mt-3" label="Make it your own">
          <p>{body.original_angle}</p>
        </Interpretation>
      ) : null}
      <ScopedEvidence items={body.evidence} scope={scope} cited={citedAliases([body.why])} visible={2} columns={2} className="mt-5" />
    </FindingFrame>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Creators to watch
 * ---------------------------------------------------------------------------------------------- */

export function CreatorFinding({ finding }: { finding: Finding }) {
  const body = finding.body;
  if (body.kind !== "creator_to_watch") return null;
  const scope = findingScope(finding.id);
  const known = aliasesOf(body.evidence);
  const handle = body.handle.replace(/^@+/, "");
  const stats: { label: string; value: string; hint?: string }[] = [
    { label: "Breakouts", value: body.stats.breakouts.toLocaleString("en-US"), hint: `of ${plural(body.stats.posts_measured, "post")} measured` },
    { label: "Usual views", value: compact(body.stats.median_views), hint: body.stats.median_views === null ? "Not established" : "Median of their recent posts" },
    { label: "Best post", value: body.stats.best_views === null ? "—" : `${compact(body.stats.best_views)} views` },
  ];
  return (
    <FindingFrame id={scope}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar name={body.display_name ?? handle} />
          <div className="min-w-0 leading-5">
            <h3 className="truncate text-item text-fg">{body.display_name ?? `@${handle}`}</h3>
            <p className="truncate text-small text-muted">
              @{handle}
              <span aria-hidden="true"> · </span>
              {body.followers !== null ? `${compact(body.followers)} followers` : <span title="Not reported">followers not reported</span>}
            </p>
          </div>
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
      <dl className="mt-4 grid grid-cols-3 gap-4 sm:max-w-lg">
        {stats.map((s) => (
          <div key={s.label} className="min-w-0">
            <dt className="text-small text-muted">{s.label}</dt>
            <dd className="nums mt-0.5 text-[1.0625rem] font-semibold text-fg" title={s.value === "—" ? "Not reported" : undefined}>
              {s.value}
            </dd>
            {s.hint ? <dd className="text-[0.75rem] text-subtle">{s.hint}</dd> : null}
          </div>
        ))}
      </dl>
      {body.why ? (
        <Interpretation className="mt-4 max-w-reading">
          <p>
            <RefText text={body.why} scope={scope} known={known} />
          </p>
        </Interpretation>
      ) : null}
      <ScopedEvidence items={body.evidence} scope={scope} cited={citedAliases([body.why])} visible={2} columns={2} className="mt-5" />
    </FindingFrame>
  );
}

/** Any finding, by its kind. */
export function FindingView({ finding }: { finding: Finding }) {
  switch (finding.body.kind) {
    case "standout_post":
      return <StandoutFinding finding={finding} />;
    case "emerging_topic":
    case "trend":
      return <MomentumFinding finding={finding} />;
    case "pattern":
      return <PatternFinding finding={finding} />;
    case "audience_voice":
    case "debate":
      return <VoiceFinding finding={finding} />;
    case "opportunity":
      return <OpportunityFinding finding={finding} />;
    case "creator_to_watch":
      return <CreatorFinding finding={finding} />;
  }
}

/** The class label of a standout's post, for headings that introduce it. */
export function StandoutClass({ finding }: { finding: Finding }) {
  const post = finding.body.evidence[0];
  return post ? <ClassLabel classification={post.classification} /> : null;
}
