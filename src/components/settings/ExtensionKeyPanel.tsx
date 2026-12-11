"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { createExtensionKeyAction } from "@/app/(app)/settings/actions";
import { Notice } from "@/components/ui/Basics";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { KeyReveal } from "./KeyReveal";
import { IDLE_CREATE_KEY } from "./types";

const LINK = "font-medium text-accent underline-offset-4 hover:underline";

/**
 * The shortcut for the browser extension: one button creates a key with exactly the permissions
 * the extension needs (read, research and write), then shows it once with the connect steps.
 */
export function ExtensionKeyPanel({ disabled = false, hasExtensionKey = false }: { disabled?: boolean; hasExtensionKey?: boolean }) {
  const [state, formAction] = useActionState(createExtensionKeyAction, IDLE_CREATE_KEY);
  const [dismissed, setDismissed] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-4 rounded-lg border border-line bg-sunken px-4 py-5 sm:px-6">
      <div>
        <h3 className="text-item text-fg">Connect the browser extension</h3>
        <p className="mt-1 text-[0.9375rem] text-muted">
          Save posts, investigate them and start creator reports while you browse X. The extension needs a key that can read, research and write: this button
          makes one for you.
        </p>
        {hasExtensionKey ? (
          <p className="mt-2 text-small text-muted">
            You already have an extension key. Make one for each browser you use, and revoke any you no longer need.
          </p>
        ) : null}
      </div>
      <form action={formAction} className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <SubmitButton variant="primary" disabled={disabled}>
          Create extension key
        </SubmitButton>
        <Link href="/developers#extension" className={`text-small ${LINK}`}>
          Get the extension
        </Link>
      </form>
      {state.status === "error" ? (
        <Notice tone="danger" role="alert">
          {state.message}
        </Notice>
      ) : null}
      {state.status === "created" && state.key !== dismissed ? (
        <KeyReveal keyValue={state.key} name={state.name} scopes={state.scopes} onDone={() => setDismissed(state.key)}>
          <ol className="flex list-decimal flex-col gap-1 pl-5 text-[0.9375rem] text-muted">
            <li>Open the extension&rsquo;s settings: click its button in your browser&rsquo;s toolbar, then Settings.</li>
            <li>Paste this key and choose Connect.</li>
            <li>The extension shows your account and what you have left today. You&rsquo;re ready.</li>
          </ol>
        </KeyReveal>
      ) : null}
    </div>
  );
}
