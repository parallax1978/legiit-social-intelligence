"use client";

import { Bookmark, BookmarkCheck, MoreHorizontal, Share2 } from "lucide-react";
import { useId, useState, useTransition } from "react";
import { deleteSessionAction, renameSessionAction, revokeShareAction, saveSessionAction, shareRunAction, unsaveSessionAction } from "@/app/(app)/research/actions";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Input } from "@/components/ui/Field";
import { Menu, MenuButton } from "@/components/ui/Menu";
import { CopyButton } from "@/components/ui/Small";

/**
 * The conversation's explicit actions: Save, Share (a public link to the latest finished report,
 * with copy and turn-off), and a menu with Rename and Delete.
 */
export function SessionActions({
  sessionId,
  title,
  isSaved,
  shareRunId,
  initialShare,
}: {
  sessionId: string;
  title: string;
  isSaved: boolean;
  /** The latest finished report, which a link would share. Null while there is none. */
  shareRunId: string | null;
  initialShare: { url: string; token: string } | null;
}) {
  const [saved, setSaved] = useState(isSaved);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();
  const [dialog, setDialog] = useState<"share" | "rename" | "delete" | null>(null);

  const toggleSave = () => {
    const next = !saved;
    setSaved(next);
    setSaveMessage(null);
    startSaving(async () => {
      const result = next ? await saveSessionAction(sessionId) : await unsaveSessionAction(sessionId);
      if (!result.ok) {
        setSaved(!next);
        setSaveMessage(result.message ?? "That did not work just now.");
      }
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span aria-live="polite" className="text-small text-danger">
        {saveMessage ?? ""}
      </span>
      <Button
        variant="secondary"
        size="sm"
        onClick={toggleSave}
        disabled={saving}
        aria-pressed={saved}
        iconLeft={saved ? <BookmarkCheck className="size-4 text-accent" aria-hidden="true" /> : <Bookmark className="size-4" aria-hidden="true" />}
      >
        {saved ? "Saved" : "Save"}
      </Button>
      <Button variant="secondary" size="sm" onClick={() => setDialog("share")} iconLeft={<Share2 className="size-4" aria-hidden="true" />}>
        Share
      </Button>
      <Menu
        label="More actions"
        triggerClassName="h-8 w-8 justify-center text-muted hover:bg-[color-mix(in_srgb,var(--text)_6%,transparent)] hover:text-fg"
        trigger={<MoreHorizontal className="size-4" aria-hidden="true" />}
      >
        <MenuButton onSelect={() => setDialog("rename")}>Rename</MenuButton>
        <MenuButton tone="danger" onSelect={() => setDialog("delete")}>
          Delete research
        </MenuButton>
      </Menu>

      <ShareDialog key={shareRunId ?? "none"} open={dialog === "share"} onClose={() => setDialog(null)} runId={shareRunId} initial={initialShare} />
      <RenameDialog open={dialog === "rename"} onClose={() => setDialog(null)} sessionId={sessionId} title={title} />
      <DeleteDialog open={dialog === "delete"} onClose={() => setDialog(null)} sessionId={sessionId} title={title} leave />
    </div>
  );
}

function ShareDialog({ open, onClose, runId, initial }: { open: boolean; onClose: () => void; runId: string | null; initial: { url: string; token: string } | null }) {
  const [share, setShare] = useState(initial);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const fieldId = useId();

  const create = () => {
    if (!runId) return;
    setMessage(null);
    startTransition(async () => {
      const result = await shareRunAction(runId);
      if (result.ok && result.url && result.token) setShare({ url: result.url, token: result.token });
      else setMessage(result.message ?? "We couldn't create a link just now.");
    });
  };

  const revoke = () => {
    if (!share) return;
    setMessage(null);
    startTransition(async () => {
      const result = await revokeShareAction(share.token);
      if (result.ok) {
        setShare(null);
        setMessage("The link is off. Anyone who opens it now sees that it is no longer available.");
      } else setMessage(result.message ?? "We couldn't turn the link off just now.");
    });
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Share this report"
      description="Anyone with the link can read the report and the posts behind it, as it is now. Your question and follow-ups stay private."
      footer={
        <Button variant="secondary" onClick={onClose}>
          Done
        </Button>
      }
    >
      {!runId ? (
        <p className="text-[0.9375rem] text-muted">You can share once the report is ready.</p>
      ) : share ? (
        <div className="flex flex-col gap-4">
          <Field label="Public link" htmlFor={fieldId}>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input id={fieldId} readOnly value={share.url} onFocus={(e) => e.currentTarget.select()} className="min-w-0 flex-1" />
              <CopyButton value={share.url} label="Copy link" className="h-11 justify-center" />
            </div>
          </Field>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <a href={share.url} target="_blank" rel="noopener noreferrer" className="text-small font-medium text-accent hover:underline">
              Open the shared page<span className="sr-only"> (opens in a new tab)</span>
            </a>
            <Button variant="danger" size="sm" onClick={revoke} pending={pending}>
              Turn off link
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-start gap-3">
          <p className="text-[0.9375rem] text-muted">The link shows a frozen copy of this report. Later follow-ups are not added to it, and you can turn it off at any time.</p>
          <Button variant="primary" onClick={create} pending={pending}>
            Create link
          </Button>
        </div>
      )}
      {message ? (
        <p role="status" className="mt-4 text-small text-muted">
          {message}
        </p>
      ) : null}
    </Dialog>
  );
}

function RenameDialog({ open, onClose, sessionId, title }: { open: boolean; onClose: () => void; sessionId: string; title: string }) {
  const [value, setValue] = useState(title);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const fieldId = useId();
  const save = () => {
    setMessage(null);
    startTransition(async () => {
      const result = await renameSessionAction(sessionId, value);
      if (result.ok) onClose();
      else setMessage(result.message ?? "That did not work just now.");
    });
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Rename research"
      size="sm"
      footer={
        <>
          <Button variant="quiet" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} pending={pending} disabled={value.trim() === ""}>
            Save name
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!pending && value.trim() !== "") save();
        }}
      >
        <Field label="Name" htmlFor={fieldId} error={message}>
          <Input id={fieldId} value={value} maxLength={120} onChange={(e) => setValue(e.target.value)} aria-invalid={message ? true : undefined} />
        </Field>
      </form>
    </Dialog>
  );
}

/** Confirm before deleting a conversation. From inside it, the page goes back to the list. */
export function DeleteDialog({ open, onClose, sessionId, title, leave = false }: { open: boolean; onClose: () => void; sessionId: string; title: string; leave?: boolean }) {
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const remove = () => {
    setMessage(null);
    startTransition(async () => {
      const result = await deleteSessionAction(sessionId, { leave });
      if (result.ok) onClose();
      else setMessage(result.message ?? "That did not work just now.");
    });
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Delete this research?"
      size="sm"
      description={
        <>
          &ldquo;<span className="[overflow-wrap:anywhere]">{title}</span>&rdquo; and its follow-ups will be deleted for good, and any link you shared to it will stop working.
          Drafts you created from it are kept.
        </>
      }
      footer={
        <>
          <Button variant="quiet" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button variant="danger" onClick={remove} pending={pending}>
            Delete
          </Button>
        </>
      }
    >
      {message ? (
        <p role="alert" className="text-small text-danger">
          {message}
        </p>
      ) : null}
    </Dialog>
  );
}

/** "Delete" in the list of past research. */
export function DeleteResearchButton({ sessionId, title }: { sessionId: string; title: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="quiet" size="sm" onClick={() => setOpen(true)}>
        Delete<span className="sr-only"> “{title}”</span>
      </Button>
      <DeleteDialog open={open} onClose={() => setOpen(false)} sessionId={sessionId} title={title} />
    </>
  );
}
