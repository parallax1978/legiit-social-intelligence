"use client";

import { useId, type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { controlClass } from "@/components/ui/Field";
import { CopyButton } from "@/components/ui/Small";
import { cn } from "@/lib/ui/cn";
import { scopeList, type KeyScope } from "./copy";

/**
 * A key that was just created, shown this one time with a copy button. The key exists only in
 * this response: after "I've copied it" or leaving the page it cannot be shown again.
 */
export function KeyReveal({
  keyValue,
  name,
  scopes,
  onDone,
  children,
}: {
  keyValue: string;
  name: string;
  scopes: readonly KeyScope[];
  onDone: () => void;
  /** Next steps shown under the key (for example how to connect the extension). */
  children?: ReactNode;
}) {
  const inputId = useId();
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-lg border border-[color-mix(in_srgb,var(--positive)_30%,transparent)] bg-positive-soft px-4 py-4 sm:px-5"
    >
      <div>
        <p className="font-medium text-fg">Your new key &ldquo;{name}&rdquo; is ready</p>
        <p className="mt-0.5 text-[0.9375rem] text-muted">
          Copy it now and keep it somewhere safe. For your security we can&rsquo;t show it again. It can {scopeList(scopes)}.
        </p>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <label htmlFor={inputId} className="sr-only">
          Your new key
        </label>
        <input
          id={inputId}
          data-testid="new-api-key"
          readOnly
          value={keyValue}
          spellCheck={false}
          autoComplete="off"
          onFocus={(event) => event.currentTarget.select()}
          className={cn(controlClass, "h-11 w-full min-w-0 font-mono text-small sm:flex-1")}
        />
        <CopyButton value={keyValue} label="Copy key" copiedLabel="Copied" className="h-11 justify-center px-4" />
      </div>
      {children}
      <div>
        <Button variant="ghost" size="sm" onClick={onDone}>
          I&rsquo;ve copied it
        </Button>
      </div>
    </div>
  );
}
