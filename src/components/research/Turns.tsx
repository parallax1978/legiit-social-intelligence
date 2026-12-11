import type { ReactNode } from "react";
import { EvidenceRefs, Prose } from "@/components/evidence/Prose";
import { Notice, Tag } from "@/components/ui/Basics";
import { CopyButton, TimeAgo } from "@/components/ui/Small";
import { DRAFT_KIND_LABEL, DRAFT_PLATFORM_LABEL } from "@/lib/research/types";
import type { DraftView, MessageView, RunView, SessionView } from "@/lib/research/views";
import { DEPTH_LABEL } from "@/lib/research/views";
import { cn } from "@/lib/ui/cn";
import { ComposeButton, RetryButton, SuggestionChip } from "./Buttons";
import { Chevron, CompactEvidence, displayable } from "./Evidence";
import { HowWeDidIt, ReportView, type FinishedRun } from "./Report";
import { LiveRunProgress } from "./RunProgress";
import { isFinished, isLiveStatus, questionParts } from "./wording";

/**
 * A conversation as a document: each question, then what answered it — research in progress, a
 * report, an answer from the evidence in hand, drafts, or a short notice — in the order they
 * happened. Drafts created from the composer are not conversation messages; they are placed by
 * the time they were asked for.
 */

type Turn =
  | { kind: "question"; at: string; message: MessageView; run: RunView | null; thinking: boolean }
  | { kind: "run"; at: string; run: RunView }
  | { kind: "answer"; at: string; message: MessageView }
  | { kind: "content"; at: string; message: MessageView; draft: DraftView | null }
  | { kind: "draft"; at: string; draft: DraftView }
  | { kind: "notice"; at: string; message: MessageView };

export function buildTurns(view: SessionView, drafts: readonly DraftView[]): Turn[] {
  const runs = new Map(view.runs.map((r) => [r.id, r]));
  const placed = new Set<string>();
  const turns: Turn[] = [];
  for (const m of view.messages) {
    if (m.role === "user") {
      const run = m.runId ? (runs.get(m.runId) ?? null) : null;
      if (run) placed.add(run.id);
      const thinking = !run && m.status === "pending" && view.busy?.messageId === m.id;
      turns.push({ kind: "question", at: m.createdAt, message: m, run, thinking });
    } else if (m.kind === "report") {
      const run = m.runId ? runs.get(m.runId) : undefined;
      if (run && !placed.has(run.id)) {
        placed.add(run.id);
        turns.push({ kind: "run", at: m.createdAt, run });
      }
    } else if (m.kind === "answer") {
      turns.push({ kind: "answer", at: m.createdAt, message: m });
    } else if (m.kind === "content") {
      turns.push({ kind: "content", at: m.createdAt, message: m, draft: m.draft });
    } else {
      turns.push({ kind: "notice", at: m.createdAt, message: m });
    }
  }
  const inMessages = new Set(view.messages.flatMap((m) => (m.draft ? [m.draft.id] : [])));
  for (const d of drafts) if (!inMessages.has(d.id)) turns.push({ kind: "draft", at: d.createdAt, draft: d });
  return turns
    .map((turn, index) => ({ turn, index, t: Date.parse(turn.at) || 0 }))
    .sort((a, b) => a.t - b.t || a.index - b.index)
    .map((x) => x.turn);
}

function short(id: string): string {
  return id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
}

export function Turns({
  view,
  drafts,
  latestReportId,
  canCreate,
  savedPosts,
}: {
  view: SessionView;
  drafts: readonly DraftView[];
  latestReportId: string | null;
  canCreate: boolean;
  savedPosts: Readonly<Record<string, string>>;
}) {
  const turns = buildTurns(view, drafts);
  const lastIndex = turns.length - 1;
  const idle = view.busy === null;
  return (
    <ol className="flex flex-col gap-12">
      {turns.map((turn, i) => (
        <li key={`${turn.kind}-${"message" in turn ? turn.message.id : "run" in turn ? turn.run.id : turn.draft.id}`} className="min-w-0">
          {turn.kind === "question" ? (
            <div className="flex flex-col gap-6">
              <QuestionBlock message={turn.message} run={turn.run} />
              {turn.run ? <RunBlock run={turn.run} latestReportId={latestReportId} canCreate={canCreate} savedPosts={savedPosts} /> : null}
              {turn.thinking ? <Thinking /> : null}
            </div>
          ) : turn.kind === "run" ? (
            <RunBlock run={turn.run} latestReportId={latestReportId} canCreate={canCreate} savedPosts={savedPosts} />
          ) : turn.kind === "answer" ? (
            <AnswerBlock message={turn.message} last={i === lastIndex && idle} />
          ) : turn.kind === "content" ? (
            <DraftBlock draft={turn.draft} note={turn.message.status === "failed" ? turn.message.text : null} at={turn.at} />
          ) : turn.kind === "draft" ? (
            <DraftBlock draft={turn.draft} note={null} at={turn.at} />
          ) : (
            <Notice tone="neutral">
              <span className="[overflow-wrap:anywhere]">{turn.message.text}</span>
            </Notice>
          )}
        </li>
      ))}
    </ol>
  );
}

function Label({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("text-label uppercase text-subtle", className)}>{children}</p>;
}

function QuestionBlock({ message, run }: { message: MessageView; run: RunView | null }) {
  const { text, postUrl } = questionParts(message.text);
  return (
    <div className="rounded-lg bg-sunken px-4 py-3.5 sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <Label>You asked</Label>
        <p className="flex items-center gap-2 text-small text-subtle">
          {run ? <span>{DEPTH_LABEL[run.depth]}</span> : null}
          <TimeAgo value={message.createdAt} />
        </p>
      </div>
      <p className="mt-1.5 whitespace-pre-wrap text-[1rem] leading-7 text-fg [overflow-wrap:anywhere]">{text}</p>
      {postUrl ? (
        <p className="mt-2 text-small">
          <a href={postUrl} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-accent hover:underline [overflow-wrap:anywhere]">
            The post you asked about<span className="sr-only"> (opens in a new tab)</span>
          </a>
        </p>
      ) : null}
    </div>
  );
}

function Thinking() {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-line bg-surface px-5 py-4">
      <span aria-hidden="true" className="inline-block size-2 shrink-0 animate-pulse-dot rounded-full bg-accent" />
      <div>
        <p className="font-medium text-fg">Working on your answer</p>
        <p className="text-small text-muted">We check the posts already found first. If it needs new research, you&apos;ll see it start here.</p>
      </div>
    </div>
  );
}

function RunBlock({
  run,
  latestReportId,
  canCreate,
  savedPosts,
}: {
  run: RunView;
  latestReportId: string | null;
  canCreate: boolean;
  savedPosts: Readonly<Record<string, string>>;
}) {
  if (isLiveStatus(run.status)) {
    return (
      <LiveRunProgress
        depth={run.depth}
        initial={{ id: run.id, status: run.status, phase: run.phase, round: run.round, progress: run.progress, startedAt: run.startedAt, createdAt: run.createdAt }}
      />
    );
  }
  if (run.status === "failed") {
    const timeLimit = run.error?.code === "time_limit";
    return (
      <div className="flex flex-col gap-4">
        <Notice tone="danger" title="This research didn't finish" action={<RetryButton runId={run.id}>Try again</RetryButton>}>
          <span className="[overflow-wrap:anywhere]">{run.error?.message ?? "We couldn't finish this research. Please try again in a few minutes."}</span>
          {timeLimit ? " A narrower question usually finishes faster." : " Nothing was lost: trying again starts the same question afresh."}
        </Notice>
        <HowWeDidIt run={run} />
      </div>
    );
  }
  if (run.status === "cancelled") {
    return (
      <Notice tone="neutral" title="You stopped this research" action={<RetryButton runId={run.id}>Start it again</RetryButton>}>
        Nothing more will be searched for it.
      </Notice>
    );
  }
  if (!isFinished(run.status) || !run.report) {
    return (
      <Notice tone="caution" title="This report isn't available">
        Ask the question again to start fresh research.
      </Notice>
    );
  }
  const finished: FinishedRun = { ...run, report: run.report };
  const latest = run.id === latestReportId;
  const scope = `r${short(run.id)}`;
  const body = <ReportView run={finished} scope={scope} latest={latest} canCreate={latest && canCreate} savedPosts={savedPosts} />;
  if (latest) return body;
  return (
    <details className="group/more rounded-lg border border-line px-4 py-3 sm:px-5">
      <summary className="flex cursor-pointer list-none items-start gap-2 rounded-xs">
        <Chevron className="mt-1.5" />
        <span className="min-w-0">
          <span className="block text-small text-muted">Earlier report</span>
          <span className="block font-medium text-fg [overflow-wrap:anywhere]">{run.report.headline}</span>
        </span>
      </summary>
      <div className="mt-6">{body}</div>
    </details>
  );
}

function AnswerBlock({ message, last }: { message: MessageView; last: boolean }) {
  const answer = message.answer;
  const scope = `a${short(message.id)}`;
  if (!answer) {
    return (
      <section aria-label="Answer" className="flex flex-col gap-3">
        <Label>Answer</Label>
        <Prose text={message.text} className="[overflow-wrap:anywhere]" />
      </section>
    );
  }
  const known = new Set(displayable(answer.evidence).map((e) => e.alias));
  return (
    <section aria-label="Answer" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <Label>Answer</Label>
        <TimeAgo value={message.createdAt} className="text-small text-subtle" />
      </div>
      <Prose text={answer.text} knownRefs={known} scope={scope} className="[overflow-wrap:anywhere]" />
      {answer.from_existing_evidence ? <p className="text-small text-subtle">Answered from the posts this research had already found.</p> : null}
      <CompactEvidence items={answer.evidence} scope={scope} title="The posts behind this answer" />
      {last && answer.followups.length > 0 ? (
        <div className="flex flex-col gap-2">
          <p className="text-small font-medium text-fg">You could ask next</p>
          <div className="flex flex-col items-start gap-2">
            {answer.followups.map((q, i) => (
              <SuggestionChip key={i} text={q} />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function DraftBlock({ draft, note, at }: { draft: DraftView | null; note: string | null; at: string }) {
  if (!draft) {
    return <Notice tone="neutral">{note ?? "These drafts are no longer available."}</Notice>;
  }
  const kind = DRAFT_KIND_LABEL[draft.kind];
  const platform = draft.platform ? DRAFT_PLATFORM_LABEL[draft.platform] : null;
  const scope = `d${short(draft.id)}`;
  return (
    <section aria-label={kind} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Tag tone="accent">{kind}</Tag>
        {platform ? <span className="text-small text-muted">For {platform}</span> : null}
        <TimeAgo value={at} className="text-small text-subtle" />
      </div>
      {draft.status === "pending" ? (
        <div className="flex items-center gap-3 rounded-lg border border-line bg-surface px-5 py-4">
          <span aria-hidden="true" className="inline-block size-2 shrink-0 animate-pulse-dot rounded-full bg-accent" />
          <div>
            <p className="font-medium text-fg">Writing your {kind.toLowerCase()}</p>
            <p className="text-small text-muted">They build on the posts behind this research. They&apos;ll appear here when ready.</p>
          </div>
        </div>
      ) : draft.status === "ready" && draft.content ? (
        <DraftReady draft={draft} content={draft.content} scope={scope} />
      ) : (
        <Notice
          tone="caution"
          title="We couldn't write these drafts"
          action={
            <ComposeButton mode="create" text="">
              Try again
            </ComposeButton>
          }
        >
          <span className="[overflow-wrap:anywhere]">{note ?? "Something went wrong while writing them. Please try again; a different request often helps."}</span>
        </Notice>
      )}
    </section>
  );
}

function DraftReady({ draft, content, scope }: { draft: DraftView; content: NonNullable<DraftView["content"]>; scope: string }) {
  const evidence = displayable(content.evidence);
  const known = new Set(evidence.map((e) => e.alias));
  const all = content.items.map((item) => item.body).join("\n\n");
  return (
    <div className="flex flex-col gap-4">
      {content.items.length > 1 && (draft.kind === "thread" || draft.kind === "script") ? (
        <div className="flex justify-end">
          <CopyButton value={all} label="Copy all" />
        </div>
      ) : null}
      {content.items.map((item, i) => (
        <article key={i} className="rounded-lg border border-line bg-surface p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-label uppercase text-muted">{item.label || `Option ${i + 1}`}</h3>
            <CopyButton value={item.body} label="Copy" />
          </div>
          <p className="mt-3 whitespace-pre-wrap break-words text-[1rem] leading-7 text-fg [overflow-wrap:anywhere]">{item.body}</p>
          {item.notes ? (
            <div className="mt-4 border-l-2 border-line pl-3.5">
              <p className="text-small font-medium text-subtle">Notes</p>
              <Prose text={item.notes} knownRefs={known} scope={scope} className="mt-0.5 text-[0.9375rem] leading-6 text-muted [overflow-wrap:anywhere]" />
            </div>
          ) : null}
          {item.evidence.length > 0 ? <EvidenceRefs refs={item.evidence} knownRefs={known} scope={scope} className="mt-4" /> : null}
        </article>
      ))}
      <p className="text-small text-muted">Check every claim before you post: drafts don&apos;t know your own results, numbers or clients.</p>
      {content.rationale ? (
        <div>
          <p className="text-small font-medium text-fg">How this uses what we found</p>
          <Prose text={content.rationale} knownRefs={known} scope={scope} className="mt-1 text-[0.9375rem] leading-6 text-muted [overflow-wrap:anywhere]" />
        </div>
      ) : null}
      <CompactEvidence items={content.evidence} scope={scope} title="The posts it draws on" note="Make it your own: these drafts build on the posts, they don't copy them." />
    </div>
  );
}
