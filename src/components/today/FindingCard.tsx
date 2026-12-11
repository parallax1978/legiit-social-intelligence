import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { PostEvidence, PostQuote } from "@/components/evidence/PostEvidence";
import { Avatar, Tag } from "@/components/ui/Basics";
import { TimeAgo } from "@/components/ui/Small";
import type { Finding, FindingBody } from "@/lib/feed/types";
import { compact } from "@/lib/format";
import type { EvidenceItem } from "@/lib/research/types";
import { clsx as cn } from "clsx";
import { DraftButton } from "./DraftButton";
import { EvidenceDisclosure } from "./EvidenceDisclosure";
import { FindingActions, FindingShell } from "./FindingControls";
import { FindingText } from "./FindingText";
import {
  KIND_LABEL,
  PATTERN_KIND_LABEL,
  VOICE_KIND_LABEL,
  evidenceAnchor,
  evidenceLevelHelp,
  evidenceLevelLabel,
  findingAnchor,
  postsFromCreators,
  stripRefs,
} from "./wording";

/* ------------------------------------------------------------------------------------------------
 * Evidence
 * ---------------------------------------------------------------------------------------------- */

const EXAMPLE_CLASSES = new Set(["verified_outlier", "high_performer", "emerging"]);

/**
 * The posts a finding rests on that may be shown: examples (breakouts, high performers, emerging
 * posts) and on-topic discussion. Low-reach posts are never shown as examples, so they are left
 * out, and references to them are dropped from the text.
 */
export function displayableEvidence(items: readonly EvidenceItem[]): EvidenceItem[] {
  return items.filter((item) => item.classification === "discussion" || EXAMPLE_CLASSES.has(item.classification));
}

function aliasesOf(items: readonly EvidenceItem[]): ReadonlySet<string> {
  return new Set(items.map((item) => item.alias));
}

/** One post, addressable by the finding's references. */
function EvidenceEntry({ findingId, item }: { findingId: string; item: EvidenceItem }) {
  const asQuote = item.classification === "discussion";
  return (
    <div id={evidenceAnchor(findingId, item.alias)} className="scroll-mt-24 rounded-lg target:outline-2 target:outline-offset-4 target:outline-accent">
      <span className="nums mb-1.5 inline-flex h-5 min-w-7 items-center justify-center rounded-xs bg-accent-soft px-1 text-[0.6875rem] font-semibold text-accent">
        {item.alias}
      </span>
      {asQuote ? <PostQuote item={item} className="mt-1" /> : <PostEvidence item={item} variant="compact" />}
    </div>
  );
}

function EvidenceList({ findingId, items }: { findingId: string; items: readonly EvidenceItem[] }) {
  return (
    <>
      {items.map((item) => (
        <EvidenceEntry key={item.alias} findingId={findingId} item={item} />
      ))}
    </>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Card frame
 * ---------------------------------------------------------------------------------------------- */

function LevelMark({ level }: { level: Finding["evidenceLevel"] }) {
  return (
    <span title={evidenceLevelHelp(level)} className={cn("inline-flex items-center gap-1.5 text-small font-medium", level === "demonstrated" ? "text-positive" : "text-caution")}>
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", level === "demonstrated" ? "bg-positive" : "bg-caution")} />
      {evidenceLevelLabel(level)}
      <span className="sr-only">: {evidenceLevelHelp(level)}</span>
    </span>
  );
}

function Label({ children }: { children: ReactNode }) {
  return <p className="text-label uppercase text-subtle">{children}</p>;
}

function CardHeader({ finding, showTopic }: { finding: Finding; showTopic: boolean }) {
  const detail =
    finding.body.kind === "pattern" ? PATTERN_KIND_LABEL[finding.body.pattern_kind] : finding.body.kind === "audience_voice" ? VOICE_KIND_LABEL[finding.body.voice_kind] : undefined;
  const label = detail ? `${KIND_LABEL[finding.kind]} · ${detail}` : KIND_LABEL[finding.kind];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <Tag tone="accent">{label}</Tag>
      {showTopic && finding.topic ? <span className="truncate text-small text-muted">{finding.topic.name}</span> : null}
      <LevelMark level={finding.evidenceLevel} />
      {finding.seen === false ? <Tag tone="positive">New</Tag> : null}
    </div>
  );
}

function CardFooter({ finding }: { finding: Finding }) {
  return (
    <div className="mt-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line pt-3">
      <p className="text-small text-subtle">
        <TimeAgo value={finding.lastConfirmedAt} prefix="Last confirmed" />
      </p>
      <FindingActions className="-mr-2" />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Bodies by kind
 * ---------------------------------------------------------------------------------------------- */

function Block({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("mt-4", className)}>
      <Label>{label}</Label>
      <div className="mt-1">{children}</div>
    </div>
  );
}

/** Same words, ignoring references, spacing and case: a field that only repeats the summary is not shown twice. */
function sameText(a: string, b: string | null): boolean {
  if (!b) return false;
  const norm = (value: string) => stripRefs(value).replace(/\s+/g, " ").trim().toLowerCase();
  return norm(a) === norm(b);
}

function KindBody({ finding, known, draftable, shown }: { finding: Finding; known: ReadonlySet<string>; draftable: boolean; shown: string | null }) {
  const body: FindingBody = finding.body;
  // Fields already said by the summary above are skipped.
  const fresh = (value: string | null | undefined): value is string => Boolean(value) && !sameText(value ?? "", shown);
  const text = (value: string, tone: "fg" | "muted" = "fg") => (
    <FindingText text={value} findingId={finding.id} aliases={known} className={tone === "fg" ? "text-[0.9375rem] leading-6 text-fg" : "text-[0.9375rem] leading-6 text-muted"} />
  );
  switch (body.kind) {
    case "standout_post":
      return fresh(body.takeaway) ? <Block label="Why it matters">{text(body.takeaway)}</Block> : null;
    case "emerging_topic":
    case "trend":
      return (
        <>
          {fresh(body.description) ? <div className="mt-3">{text(body.description)}</div> : null}
          {fresh(body.basis) ? <Block label="What it rests on">{text(body.basis, "muted")}</Block> : null}
        </>
      );
    case "pattern":
      return (
        <>
          {fresh(body.observed) ? <Block label="What we found">{text(body.observed)}</Block> : null}
          {fresh(body.interpretation) ? <Block label="What it suggests">{text(body.interpretation, "muted")}</Block> : null}
        </>
      );
    case "audience_voice":
      return fresh(body.insight) ? <div className="mt-3">{text(body.insight)}</div> : null;
    case "debate":
      return body.positions.length > 0 ? (
        <Block label="Where people stand">
          <ul className="space-y-1.5">
            {body.positions.map((position, i) => (
              <li key={i} className="flex gap-2">
                <span aria-hidden="true" className="mt-2.5 size-1 shrink-0 rounded-full bg-subtle" />
                {text(position)}
              </li>
            ))}
          </ul>
        </Block>
      ) : null;
    case "opportunity":
      return (
        <>
          {fresh(body.why) ? <div className="mt-3">{text(body.why)}</div> : null}
          <dl className="mt-4 grid gap-3 rounded-md bg-sunken p-4 sm:grid-cols-2">
            {body.hook ? (
              <div className="sm:col-span-2">
                <dt className="text-label uppercase text-subtle">Opening</dt>
                <dd className="mt-1 text-[0.9375rem] leading-6 text-fg">{stripRefs(body.hook)}</dd>
              </div>
            ) : null}
            {body.format ? (
              <div>
                <dt className="text-label uppercase text-subtle">Format</dt>
                <dd className="mt-1 text-[0.9375rem] text-fg">{stripRefs(body.format)}</dd>
              </div>
            ) : null}
            {body.audience ? (
              <div>
                <dt className="text-label uppercase text-subtle">For</dt>
                <dd className="mt-1 text-[0.9375rem] text-fg">{stripRefs(body.audience)}</dd>
              </div>
            ) : null}
            {body.original_angle ? (
              <div className="sm:col-span-2">
                <dt className="text-label uppercase text-subtle">Your own angle</dt>
                <dd className="mt-1 text-[0.9375rem] leading-6 text-fg">{stripRefs(body.original_angle)}</dd>
              </div>
            ) : null}
          </dl>
          {draftable ? <DraftButton findingId={finding.id} className="mt-4" /> : null}
        </>
      );
    case "creator_to_watch":
      return <CreatorBody finding={finding} body={body} known={known} showWhy={fresh(body.why)} />;
  }
}

function figure(value: number | null): string {
  return value === null ? "—" : compact(value);
}

function CreatorBody({
  finding,
  body,
  known,
  showWhy,
}: {
  finding: Finding;
  body: Extract<FindingBody, { kind: "creator_to_watch" }>;
  known: ReadonlySet<string>;
  showWhy: boolean;
}) {
  const handle = body.handle.replace(/^@/, "");
  const stats: Array<{ label: string; value: string; help: string }> = [
    { label: "Breakouts", value: String(body.stats.breakouts), help: "Posts that did far better than this creator's usual results." },
    { label: "Posts measured", value: String(body.stats.posts_measured), help: "Recent posts we measured from this creator." },
    { label: "Typical views", value: figure(body.stats.median_views), help: "The middle of this creator's usual results." },
    { label: "Best views", value: figure(body.stats.best_views), help: "Their best measured post." },
  ];
  return (
    <>
      <div className="mt-4 flex items-center gap-3">
        <Avatar name={body.display_name ?? handle} />
        <div className="min-w-0">
          <p className="truncate font-semibold text-fg">{body.display_name ?? `@${handle}`}</p>
          <p className="truncate text-small text-muted">
            @{handle}
            <span aria-hidden="true"> · </span>
            {body.followers !== null ? `${compact(body.followers)} followers` : "followers not reported"}
          </p>
        </div>
      </div>
      {showWhy ? <FindingText text={body.why} findingId={finding.id} aliases={known} className="mt-3 text-[0.9375rem] leading-6 text-fg" /> : null}
      <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stats.map((s) => (
          <div key={s.label} className="rounded-md bg-sunken px-3 py-2.5" title={s.help}>
            <dt className="text-small text-muted">{s.label}</dt>
            <dd className="nums mt-0.5 text-[1.0625rem] font-semibold text-fg">{s.value}</dd>
          </div>
        ))}
      </dl>
      <Link
        href={`/creators/${encodeURIComponent(handle)}`}
        className="mt-4 inline-flex items-center gap-1 text-small font-medium text-accent hover:underline"
      >
        See the full creator report
        <ArrowUpRight className="size-3.5" aria-hidden="true" />
      </Link>
    </>
  );
}

/* ------------------------------------------------------------------------------------------------
 * The card
 * ---------------------------------------------------------------------------------------------- */

/**
 * One finding on the dashboard: what we found, the evidence it rests on, and Save / Hide.
 * Finding text was written when the finding was established and is shown as plain text.
 */
export function FindingCard({ finding, showTopic = false, draftable = true }: { finding: Finding; showTopic?: boolean; draftable?: boolean }) {
  const evidence = displayableEvidence(finding.body.evidence);
  const known = aliasesOf(evidence);
  const plainTitle = stripRefs(finding.title);
  const summary = finding.summary && stripRefs(finding.summary) !== plainTitle ? finding.summary : null;
  const standout = finding.body.kind === "standout_post";
  const voice = finding.body.kind === "audience_voice";
  // Audience voices show their first two posts as quotes; the rest sit behind "See the evidence".
  const inline = standout ? evidence.slice(0, 1) : voice ? evidence.slice(0, 2) : [];
  const rest = evidence.filter((item) => !inline.includes(item));

  return (
    <FindingShell findingId={finding.id} title={plainTitle} saved={finding.saved ?? false} seen={finding.seen ?? true}>
      <CardHeader finding={finding} showTopic={showTopic} />
      <FindingText as="h3" text={finding.title} findingId={finding.id} aliases={known} className="mt-3 text-item text-fg" />
      {summary ? <FindingText text={summary} findingId={finding.id} aliases={known} className="mt-1.5 text-[0.9375rem] leading-6 text-muted" /> : null}
      <KindBody finding={finding} known={known} draftable={draftable} shown={summary} />
      {inline.length > 0 ? (
        <div className="mt-4 space-y-3">
          <EvidenceList findingId={finding.id} items={inline} />
        </div>
      ) : null}
      {rest.length > 0 ? (
        <EvidenceDisclosure
          className="mt-4"
          findingId={finding.id}
          label={inline.length > 0 ? `${rest.length} more ${rest.length === 1 ? "post" : "posts"}` : postsFromCreators(rest)}
        >
          <EvidenceList findingId={finding.id} items={rest} />
        </EvidenceDisclosure>
      ) : evidence.length === 0 ? (
        <p className="mt-4 text-small text-subtle">The posts behind this finding are no longer available to show.</p>
      ) : null}
      <CardFooter finding={finding} />
    </FindingShell>
  );
}

/** A short reference to a finding elsewhere on the page ("See the finding"). */
export function FindingLink({ findingId, children, className }: { findingId: string; children: ReactNode; className?: string }) {
  return (
    <a href={`#${findingAnchor(findingId)}`} className={cn("font-medium text-accent hover:underline", className)}>
      {children}
    </a>
  );
}
