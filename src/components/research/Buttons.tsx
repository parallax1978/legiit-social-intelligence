"use client";

import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { markViewedAction, retryRunAction } from "@/app/(app)/research/actions";
import { Button } from "@/components/ui/Button";
import type { ResearchDepth } from "@/lib/research/views";
import { fillComposer } from "./compose";
import type { ComposeMode } from "./types";

/** Puts a question or content request into the composer at the bottom of the page, ready to edit. */
export function ComposeButton({
  mode,
  text,
  children,
  variant = "secondary",
  size = "sm",
  className,
  iconLeft,
}: {
  mode: ComposeMode;
  text: string;
  children: ReactNode;
  variant?: "primary" | "secondary" | "ghost" | "quiet";
  size?: "sm" | "md";
  className?: string;
  iconLeft?: ReactNode;
}) {
  return (
    <Button variant={variant} size={size} className={className} iconLeft={iconLeft} onClick={() => fillComposer({ mode, text })}>
      {children}
    </Button>
  );
}

/** A suggested follow-up question: one tap fills the composer. */
export function SuggestionChip({ text }: { text: string }) {
  return (
    <button
      type="button"
      onClick={() => fillComposer({ mode: "ask", text })}
      className="max-w-full rounded-md border border-line bg-surface px-3.5 py-2 text-left text-[0.9375rem] leading-6 text-fg shadow-xs transition-colors hover:border-line-strong hover:bg-sunken [overflow-wrap:anywhere]"
    >
      {text}
    </button>
  );
}

/** Ask the same question again (optionally deeper). The page shows the new research when it starts. */
export function RetryButton({ runId, depth, children, variant = "secondary" }: { runId: string; depth?: ResearchDepth; children: ReactNode; variant?: "primary" | "secondary" }) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const retry = () => {
    setMessage(null);
    startTransition(async () => {
      const result = await retryRunAction(runId, depth);
      if (!result.ok) setMessage(result.message ?? "That did not work just now. Please try again in a moment.");
    });
  };
  return (
    <span className="inline-flex flex-col items-start gap-2">
      <Button variant={variant} size="sm" onClick={retry} pending={pending}>
        {children}
      </Button>
      {message ? (
        <span role="alert" className="max-w-sm text-small text-danger">
          {message}
        </span>
      ) : null}
    </span>
  );
}

/** Records, once, that the customer has seen a finished report. Renders nothing. */
export function MarkViewed({ runId }: { runId: string }) {
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (done.current === runId) return;
    done.current = runId;
    void markViewedAction(runId);
  }, [runId]);
  return null;
}

/**
 * Evidence links may point into a closed disclosure (an earlier report, more posts of a group).
 * Opens whatever hides the post a link points at, then lets the browser jump to it.
 */
export function HashReveal() {
  useEffect(() => {
    const reveal = (id: string): boolean => {
      if (!id) return false;
      const target = document.getElementById(id);
      if (!target) return false;
      let el: HTMLElement | null = target.parentElement;
      let opened = false;
      while (el) {
        if (el instanceof HTMLDetailsElement && !el.open) {
          el.open = true;
          opened = true;
        }
        el = el.parentElement;
      }
      return opened;
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href^="#"]') : null;
      if (!link) return;
      reveal(decodeURIComponent(link.getAttribute("href")?.slice(1) ?? ""));
    };
    const onHash = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      if (reveal(id)) document.getElementById(id)?.scrollIntoView({ block: "start" });
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("hashchange", onHash);
    onHash();
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("hashchange", onHash);
    };
  }, []);
  return null;
}
