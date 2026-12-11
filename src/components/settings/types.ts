import type { KeyScope } from "./copy";

/**
 * What the settings server actions return to their forms (React `useActionState`).
 * Pure: shared by the actions and the client components.
 */

/** A key as the settings page shows it. Never the key itself or its hash. */
export type KeyView = {
  id: string;
  name: string;
  /** The visible start of the key ("li_AB12cd34"). */
  prefix: string;
  scopes: KeyScope[];
  createdVia: "app" | "extension";
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};

export type CreateKeyState =
  | { status: "idle" }
  | {
      status: "error";
      message: string;
      code?: string;
      fieldErrors?: Record<string, string>;
      /** What was submitted, to put back into the form. */
      values?: { name: string; scopes: KeyScope[] };
    }
  | {
      status: "created";
      /** The full key. Shown once, in this response only; it cannot be recovered later. */
      key: string;
      name: string;
      prefix: string;
      scopes: KeyScope[];
      forExtension: boolean;
    };

export const IDLE_CREATE_KEY: CreateKeyState = { status: "idle" };

export type RevokeKeyState = { status: "idle" } | { status: "error"; message: string } | { status: "revoked"; message: string };

export const IDLE_REVOKE_KEY: RevokeKeyState = { status: "idle" };
