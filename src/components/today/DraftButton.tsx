"use client";

import { useState, useTransition } from "react";
import { PenLine } from "lucide-react";
import { draftAction } from "@/app/(app)/today/actions";
import { Button } from "@/components/ui/Button";
import { clsx as cn } from "clsx";
import type { ActionResult } from "./action-types";

/** The wording of a briefing idea, handed over when a draft starts from one. */
export type DraftIdea = { title: string; summary: string | null; hook: string | null; format: string | null };

/**
 * "Draft this": asks for content built on an idea and opens the draft, which is written in the
 * background. Refusals (for example today's allowance is used up) are shown under the button.
 */
export function DraftButton({ findingId, idea = null, className }: { findingId: string; idea?: DraftIdea | null; className?: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const onClick = () => {
    setError(null);
    start(async () => {
      // On success the action opens the draft; a result only comes back when it could not start.
      const result: ActionResult | undefined = await draftAction(findingId, idea);
      if (result && !result.ok) setError(result.message ?? "That did not work just now. Please try again in a moment.");
    });
  };

  return (
    <div className={cn("flex flex-col items-start gap-2", className)}>
      <Button variant="primary" size="sm" onClick={onClick} pending={pending} iconLeft={<PenLine className="size-4" aria-hidden="true" />}>
        {pending ? "Starting your draft…" : "Draft this"}
      </Button>
      {error ? (
        <p role="alert" className="text-small text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
