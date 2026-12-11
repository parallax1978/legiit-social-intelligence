/**
 * The state a form receives back from a Server Action (React `useActionState`).
 *
 * Pure: no server code, safe to import from Client Components.
 */
export type FormState = {
  status: "idle" | "error" | "success";
  /** One plain-English line for the whole form. */
  message?: string;
  /** Per-field messages, keyed by the input's `name`. */
  fieldErrors?: Record<string, string>;
  /** Submitted values to put back into the form. Never contains a password. */
  values?: Record<string, string>;
  /**
   * Optional machine-readable reason, for the cases where the page offers a next step:
   * `email_not_confirmed` (offer "send the confirmation email again"), `rate_limited`,
   * `invalid_credentials`, `signups_closed`, `recovery_required`.
   */
  code?: string;
};

/** The state every form starts with. */
export const IDLE_FORM_STATE: FormState = { status: "idle" };

/** Shortest password the sign-up and reset forms accept. */
export const PASSWORD_MIN_LENGTH = 10;
/** Longest password the account system can store (bytes). */
export const PASSWORD_MAX_BYTES = 72;
/** One line to show under a "new password" field. */
export const PASSWORD_HINT = "At least 10 characters. Mix letters with numbers or symbols, or use 16 or more characters.";

const TOO_COMMON = ["password", "passw0rd", "qwerty", "letmein", "iloveyou", "12345678", "abcdefgh", "11111111", "00000000"];

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * The password rule, shared by the forms and the server. Returns what is wrong in plain English,
 * or null when the password is acceptable. Pass the email so a password built from it is refused.
 */
export function passwordProblem(password: string, email?: string | null): string | null {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) return `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
  if (byteLength(password) > PASSWORD_MAX_BYTES) return "That password is too long. Use 72 characters or fewer.";
  if (new Set(password).size < 5) return "Use more different characters.";

  const lower = password.toLowerCase();
  if (TOO_COMMON.some((word) => lower.includes(word))) return "That password is too easy to guess. Choose something less common.";

  const local = (email ?? "").trim().toLowerCase().split("@")[0] ?? "";
  if (local.length >= 4 && lower.includes(local)) return "Do not use your email address in your password.";

  const kinds = [/\p{L}/u, /\p{N}/u, /[^\p{L}\p{N}]/u].filter((kind) => kind.test(password)).length;
  if (kinds < 2 && password.length < 16) return "Add a number or a symbol, or make it at least 16 characters long.";
  return null;
}
