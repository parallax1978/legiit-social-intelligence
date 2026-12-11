"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { clsx as cn } from "clsx";
import { evidenceAnchor } from "./wording";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function readHash(): string {
  return window.location.hash;
}

function serverHash(): string {
  return "";
}

/**
 * "See the N posts" under a finding. The posts are rendered on the server and passed in; this only
 * shows and hides them. Following one of the finding's references ([P1]) opens the list and
 * scrolls to that post.
 */
export function EvidenceDisclosure({
  findingId,
  label,
  children,
  className,
}: {
  findingId: string;
  /** e.g. "3 posts from 2 creators" */
  label: string;
  children: ReactNode;
  className?: string;
}) {
  const hash = useSyncExternalStore(subscribe, readHash, serverHash);
  const prefix = `#${evidenceAnchor(findingId, "")}`;
  const targeted = hash.startsWith(prefix);
  const [choice, setChoice] = useState<{ open: boolean; hash: string } | null>(null);
  // The customer's own choice wins until they follow a reference again.
  const open = choice !== null && choice.hash === hash ? choice.open : targeted || (choice?.open ?? false);
  const panelId = `evidence-${findingId}`;

  useEffect(() => {
    if (!targeted) return;
    const target = document.getElementById(hash.slice(1));
    target?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [targeted, hash]);

  return (
    <div className={className}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setChoice({ open: !open, hash })}
        className="inline-flex items-center gap-1.5 rounded-sm text-small font-medium text-accent hover:underline"
      >
        {open ? "Hide the evidence" : `See the evidence: ${label}`}
        <ChevronDown aria-hidden="true" className={cn("size-4 transition-transform duration-150", open && "rotate-180")} />
      </button>
      <div id={panelId} hidden={!open} className="mt-4 space-y-3">
        {children}
      </div>
    </div>
  );
}
