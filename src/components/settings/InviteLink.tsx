"use client";

import { useId } from "react";
import { controlClass } from "@/components/ui/Field";
import { CopyButton } from "@/components/ui/Small";
import { cn } from "@/lib/ui/cn";

/** The customer's invite link in a read-only field, with a copy button. */
export function InviteLink({ link }: { link: string }) {
  const inputId = useId();
  const hintId = useId();
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={inputId} className="text-small font-medium text-fg">
        Your invite link
      </label>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          id={inputId}
          data-testid="invite-link"
          readOnly
          value={link}
          spellCheck={false}
          autoComplete="off"
          aria-describedby={hintId}
          onFocus={(event) => event.currentTarget.select()}
          className={cn(controlClass, "h-11 w-full min-w-0 font-mono text-small sm:flex-1")}
        />
        <CopyButton value={link} label="Copy link" copiedLabel="Copied" className="h-11 justify-center px-4" />
      </div>
      <p id={hintId} className="text-small text-subtle">
        It opens the Legiit Intelligence home page. Share it wherever you like: in a post, a newsletter or a message.
      </p>
    </div>
  );
}
