"use client";

import { createContext, useContext, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { Bookmark, BookmarkCheck, EyeOff } from "lucide-react";
import { dismissFindingAction, restoreFindingAction, saveFindingAction, unsaveFindingAction } from "@/app/(app)/today/actions";
import { Button } from "@/components/ui/Button";
import { clsx as cn } from "clsx";
import type { ActionResult } from "./action-types";
import { findingAnchor } from "./wording";

/**
 * The interactive frame of one finding on the dashboard: Save and Hide, with Undo after hiding.
 * The finding's content is rendered on the server and passed in as children.
 *
 * Hiding collapses the card to one line straight away (and keeps it collapsed if the page is
 * refreshed: the finding is dismissed for this customer). Nothing on the page is re-fetched, so
 * the customer keeps their place.
 */

type FindingControl = {
  saved: boolean;
  busy: boolean;
  toggleSave: () => void;
  hide: () => void;
  message: string | null;
};

const Ctx = createContext<FindingControl | null>(null);

const FALLBACK_FAILURE = "That did not work just now. Please try again in a moment.";

function messageOf(result: ActionResult | undefined): string {
  return result?.message ?? FALLBACK_FAILURE;
}

export function FindingShell({
  findingId,
  title,
  saved: initiallySaved,
  seen,
  className,
  children,
}: {
  findingId: string;
  /** Plain title (no references), used in the "Hidden" line. */
  title: string;
  saved: boolean;
  seen: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [hidden, setHidden] = useState(false);
  const [saved, setSaved] = useState(initiallySaved);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const undoRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (hidden) undoRef.current?.focus();
  }, [hidden]);

  const toggleSave = () => {
    const next = !saved;
    setSaved(next);
    setMessage(null);
    start(async () => {
      const result = next ? await saveFindingAction(findingId) : await unsaveFindingAction(findingId);
      if (!result?.ok) {
        setSaved(!next);
        setMessage(messageOf(result));
      } else {
        setMessage(result.message ?? null);
      }
    });
  };

  const hide = () => {
    setHidden(true);
    setMessage(null);
    start(async () => {
      const result = await dismissFindingAction(findingId);
      if (!result?.ok) {
        setHidden(false);
        setMessage(messageOf(result));
      }
    });
  };

  const undo = () => {
    start(async () => {
      const result = await restoreFindingAction(findingId);
      if (result?.ok) {
        setHidden(false);
        setMessage(null);
      } else {
        setMessage(messageOf(result));
      }
    });
  };

  if (hidden) {
    return (
      <div
        id={findingAnchor(findingId)}
        role="status"
        className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-dashed border-line-strong px-4 py-3 text-small text-muted", className)}
      >
        <p className="min-w-0 flex-1">
          <span className="font-medium text-fg">Hidden.</span> <span className="line-clamp-1 inline [overflow-wrap:anywhere]">{title}</span>
          {message ? <span className="mt-1 block text-danger">{message}</span> : null}
        </p>
        <Button ref={undoRef} variant="ghost" size="sm" onClick={undo} pending={busy}>
          Undo
        </Button>
      </div>
    );
  }

  return (
    <Ctx.Provider value={{ saved, busy, toggleSave, hide, message }}>
      <article
        id={findingAnchor(findingId)}
        data-finding-id={findingId}
        data-seen={seen ? "true" : "false"}
        className={cn("scroll-mt-24 rounded-lg border border-line bg-surface p-5 sm:p-6 target:border-accent target:shadow-[var(--focus-ring)]", className)}
      >
        {children}
      </article>
    </Ctx.Provider>
  );
}

/** Save and Hide for the finding around it. */
export function FindingActions({ className }: { className?: string }) {
  const ctx = useContext(Ctx);
  if (!ctx) return null;
  const { saved, busy, toggleSave, hide, message } = ctx;
  return (
    <div className={cn("flex flex-wrap items-center gap-x-1 gap-y-1", className)}>
      <p aria-live="polite" className="mr-1 text-small text-muted">
        {message ?? ""}
      </p>
      <Button
        variant="quiet"
        size="sm"
        onClick={toggleSave}
        disabled={busy}
        aria-pressed={saved}
        iconLeft={saved ? <BookmarkCheck className="size-4 text-accent" aria-hidden="true" /> : <Bookmark className="size-4" aria-hidden="true" />}
      >
        {saved ? "Saved" : "Save"}
      </Button>
      <Button variant="quiet" size="sm" onClick={hide} disabled={busy} iconLeft={<EyeOff className="size-4" aria-hidden="true" />}>
        Hide
      </Button>
    </div>
  );
}
