/**
 * Shapes the dashboard's server actions return. Pure: shared by the actions and the client
 * components that call them.
 */

/** A one-shot action (save, hide, follow …): whether it worked and a line the customer can read. */
export type ActionResult = { ok: boolean; message?: string };

/** A small form's state for `useActionState`: the outcome line and what to put back in the field. */
export type TopicFormState = { status: "idle" | "ok" | "error"; message: string; value: string };

export const IDLE_FORM: TopicFormState = { status: "idle", message: "", value: "" };
