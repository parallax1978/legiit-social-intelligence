"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { createContentAction, followUpAction } from "@/app/(app)/research/actions";
import { Button } from "@/components/ui/Button";
import { Field, Select, Textarea } from "@/components/ui/Field";
import { DRAFT_KIND_LABEL, DRAFT_PLATFORM_LABEL, type DraftKind, type DraftPlatform } from "@/lib/research/types";
import type { AllowanceLine } from "@/lib/research/views";
import { cn } from "@/lib/ui/cn";
import { isComposeRequest } from "./compose";
import { COMPOSE_EVENT, type ComposeMode } from "./types";

/**
 * The composer at the foot of a conversation: ask a follow-up question, or create original
 * content (posts, a thread, hooks …) from the latest report. Suggestions elsewhere on the page fill
 * it through a page event; nothing is sent until the customer presses the button.
 */

const KINDS: readonly DraftKind[] = ["post", "thread", "hooks", "angles", "video_concept", "script", "image_concept", "calendar"];
const PLATFORMS: readonly DraftPlatform[] = ["x", "linkedin", "instagram", "tiktok", "youtube", "facebook", "threads", "any"];
const MESSAGE_MAX = 2000;
const REQUEST_MAX = 1000;

function left(line: AllowanceLine): number | null {
  return line.limit === null ? null : Math.max(line.limit - line.used, 0);
}

function leftWords(line: AllowanceLine, one: string, many: string): string | null {
  const n = left(line);
  if (n === null) return null;
  if (n === 0) return `You have used today's ${many}.`;
  return `${n} ${n === 1 ? one : many} left today.`;
}

export function FollowUpComposer({
  sessionId,
  busy,
  canCreate,
  archived,
  followUps,
  drafts,
  resetWords,
}: {
  sessionId: string;
  /** Something in the conversation is still being worked on: a new message would be refused. */
  busy: boolean;
  /** There is a finished report with evidence to build content on. */
  canCreate: boolean;
  archived: boolean;
  followUps: AllowanceLine;
  drafts: AllowanceLine;
  /** "in about 5 hours": when today's allowances come back. */
  resetWords: string;
}) {
  const [mode, setMode] = useState<ComposeMode>("ask");
  const [question, setQuestion] = useState("");
  const [request, setRequest] = useState("");
  const [kind, setKind] = useState<DraftKind>("post");
  const [platform, setPlatform] = useState<DraftPlatform>("x");
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const root = useRef<HTMLElement>(null);
  const askRef = useRef<HTMLTextAreaElement>(null);
  const requestRef = useRef<HTMLTextAreaElement>(null);
  const base = useId();
  const askTab = `${base}-ask`;
  const createTab = `${base}-create`;

  useEffect(() => {
    const onCompose = (event: Event) => {
      const detail = event instanceof CustomEvent ? (event.detail as unknown) : null;
      if (!isComposeRequest(detail)) return;
      setMessage(null);
      setMode(detail.mode);
      if (detail.mode === "ask") setQuestion(detail.text.slice(0, MESSAGE_MAX));
      else setRequest(detail.text.slice(0, REQUEST_MAX));
      root.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      requestAnimationFrame(() => {
        const field = detail.mode === "ask" ? askRef.current : requestRef.current;
        if (!field) return;
        field.focus({ preventScroll: true });
        field.setSelectionRange(field.value.length, field.value.length);
      });
    };
    window.addEventListener(COMPOSE_EVENT, onCompose);
    return () => window.removeEventListener(COMPOSE_EVENT, onCompose);
  }, []);

  const followUpsLeft = left(followUps);
  const draftsLeft = left(drafts);
  const askBlocked = archived || followUpsLeft === 0;
  const createBlocked = archived || !canCreate || draftsLeft === 0;

  const send = () => {
    setMessage(null);
    startTransition(async () => {
      if (mode === "ask") {
        const result = await followUpAction(sessionId, question);
        if (result.ok) setQuestion("");
        setMessage({ tone: result.ok ? "ok" : "error", text: result.message ?? (result.ok ? "Sent." : "That did not work just now.") });
      } else {
        const result = await createContentAction(sessionId, { kind, platform, request });
        if (result.ok) setRequest("");
        setMessage({ tone: result.ok ? "ok" : "error", text: result.message ?? (result.ok ? "Started." : "That did not work just now.") });
      }
    });
  };

  const tabClass = (active: boolean) =>
    cn(
      "inline-flex h-9 items-center rounded-md px-3.5 text-[0.9375rem] font-medium transition-colors",
      active ? "bg-surface text-fg shadow-xs" : "text-muted hover:text-fg",
    );

  const switchTo = (next: ComposeMode) => {
    setMode(next);
    setMessage(null);
  };

  return (
    <section ref={root} aria-label="Ask a follow-up or create content" className="scroll-mt-24 rounded-lg border border-line bg-surface p-4 shadow-xs sm:p-5">
      <div role="tablist" aria-label="What to do next" className="inline-flex rounded-lg bg-sunken p-1">
        <button
          type="button"
          role="tab"
          id={askTab}
          aria-selected={mode === "ask"}
          aria-controls={`${askTab}-panel`}
          tabIndex={mode === "ask" ? 0 : -1}
          className={tabClass(mode === "ask")}
          onClick={() => switchTo("ask")}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              switchTo("create");
              document.getElementById(createTab)?.focus();
            }
          }}
        >
          Ask a follow-up
        </button>
        <button
          type="button"
          role="tab"
          id={createTab}
          aria-selected={mode === "create"}
          aria-controls={`${createTab}-panel`}
          tabIndex={mode === "create" ? 0 : -1}
          className={tabClass(mode === "create")}
          onClick={() => switchTo("create")}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              switchTo("ask");
              document.getElementById(askTab)?.focus();
            }
          }}
        >
          Create content
        </button>
      </div>

      <form
        className="mt-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!pending) send();
        }}
      >
        {mode === "ask" ? (
          <div role="tabpanel" id={`${askTab}-panel`} aria-labelledby={askTab} className="flex flex-col gap-3">
            <Field label="Your follow-up question" htmlFor={`${base}-question`} hint="We answer from the posts already found when we can, and research further when it needs more.">
              <Textarea
                ref={askRef}
                id={`${base}-question`}
                name="question"
                rows={3}
                maxLength={MESSAGE_MAX}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="For example: Which of these hooks would suit a smaller account?"
                disabled={askBlocked}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    if (!pending && !busy && question.trim() !== "") send();
                  }
                }}
              />
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-small text-muted">
                {archived
                  ? "This conversation is archived."
                  : busy
                    ? "We're still working on your last message. You can write the next one meanwhile."
                    : followUpsLeft === 0
                      ? `You have used today's follow-up questions. They come back ${resetWords}.`
                      : (leftWords(followUps, "follow-up", "follow-ups") ?? "")}
              </p>
              <Button type="submit" variant="primary" pending={pending} disabled={askBlocked || busy || question.trim() === ""}>
                Send
              </Button>
            </div>
          </div>
        ) : (
          <div role="tabpanel" id={`${createTab}-panel`} aria-labelledby={createTab} className="flex flex-col gap-3">
            {!canCreate ? (
              <p className="text-[0.9375rem] text-muted">
                Content builds on a finished report. Once your research is ready you can create posts, a thread, hooks, video concepts and more from what we found.
              </p>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="What to create" htmlFor={`${base}-kind`}>
                <Select id={`${base}-kind`} name="kind" value={kind} onChange={(e) => setKind(e.target.value as DraftKind)} disabled={createBlocked}>
                  {KINDS.map((k) => (
                    <option key={k} value={k}>
                      {DRAFT_KIND_LABEL[k]}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="For" htmlFor={`${base}-platform`}>
                <Select id={`${base}-platform`} name="platform" value={platform} onChange={(e) => setPlatform(e.target.value as DraftPlatform)} disabled={createBlocked}>
                  {PLATFORMS.map((p) => (
                    <option key={p} value={p}>
                      {DRAFT_PLATFORM_LABEL[p]}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="Anything we should know" htmlFor={`${base}-request`} optional hint="Your voice, your offer, what to focus on. We build on the evidence; we never copy the posts.">
              <Textarea
                ref={requestRef}
                id={`${base}-request`}
                name="request"
                rows={3}
                maxLength={REQUEST_MAX}
                value={request}
                onChange={(e) => setRequest(e.target.value)}
                placeholder="For example: I coach busy parents; keep it practical and warm."
                disabled={createBlocked}
              />
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-small text-muted">
                {archived
                  ? "This conversation is archived."
                  : draftsLeft === 0
                    ? `You have used today's drafts. They come back ${resetWords}.`
                    : canCreate
                      ? (leftWords(drafts, "draft", "drafts") ?? "")
                      : ""}
              </p>
              <Button type="submit" variant="primary" pending={pending} disabled={createBlocked}>
                Create
              </Button>
            </div>
          </div>
        )}
        <p aria-live="polite" className={cn("mt-3 text-small", message?.tone === "error" ? "text-danger" : "text-positive", !message && "sr-only")}>
          {message?.text ?? ""}
        </p>
      </form>
    </section>
  );
}
