"use client";

import { Bookmark, BookmarkCheck } from "lucide-react";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/Button";
import { savePostAction, unsavePostAction } from "./actions";

/**
 * Save / Saved for one post shown as evidence. The button flips straight away and flips back, with
 * the reason, if the save did not go through.
 */
export function SavePostToggle({ postId, initiallySaved = false }: { postId: string; initiallySaved?: boolean }) {
  const [saved, setSaved] = useState(initiallySaved);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const toggle = () => {
    const next = !saved;
    setSaved(next);
    setMessage(null);
    startTransition(async () => {
      const result = next ? await savePostAction(postId) : await unsavePostAction(postId);
      setSaved(result.saved);
      setMessage(result.ok ? null : result.message);
    });
  };

  return (
    <span className="inline-flex items-center gap-2">
      <span aria-live="polite" className="max-w-[16rem] text-small text-danger">
        {message ?? ""}
      </span>
      <Button
        variant="quiet"
        size="sm"
        onClick={toggle}
        disabled={pending}
        aria-pressed={saved}
        iconLeft={saved ? <BookmarkCheck className="size-4 text-accent" aria-hidden="true" /> : <Bookmark className="size-4" aria-hidden="true" />}
      >
        {saved ? "Saved" : "Save"}
      </Button>
    </span>
  );
}
