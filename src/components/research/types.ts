/**
 * Shapes the Research workspace's server actions return, and the small event the page uses to
 * fill the follow-up composer from a suggestion. Pure: shared by the actions and the client
 * components that call them.
 */

/** A one-shot action (save, share, stop …): whether it worked and a line the customer can read. */
export type ActionResult = { ok: boolean; message?: string };

/** Share: the public link when there is one. */
export type ShareResult = { ok: boolean; message?: string; url?: string; token?: string };

/** A form's state for `useActionState`: the outcome line and what to put back in the fields. */
export type ResearchFormState = {
  status: "idle" | "ok" | "error";
  message: string;
  /** The text the customer typed, given back after a refusal so nothing is lost. */
  value: string;
  /** A second field (the post link of "Investigate a post"). */
  extra?: string;
};

export const IDLE_FORM: ResearchFormState = { status: "idle", message: "", value: "" };

/** What the follow-up composer can be asked to show. */
export type ComposeMode = "ask" | "create";

export type ComposeRequest = { mode: ComposeMode; text: string };

export const COMPOSE_EVENT = "research:compose";
