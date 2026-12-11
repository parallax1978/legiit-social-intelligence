import "server-only";
import { isAuthError, type User } from "@supabase/supabase-js";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { RetryableError } from "@/lib/errors";
import { sessionClient } from "@/lib/supabase/server";
import type { Db } from "@/lib/supabase/service";
import { accountState, mustChoosePassword } from "./accounts";
import { operatorAccess } from "./admin";
import { REQUEST_PATH_HEADER, RESET_PASSWORD_PATH, loginPath, safeNextPath } from "./redirects";

/**
 * Who is making this request. Every data function that touches private rows takes an Actor and
 * filters by `actor.userId` explicitly (docs/ARCHITECTURE.md, section 6).
 */
export type Actor = {
  userId: string;
  email: string | null;
  emailVerified: boolean;
  isAdmin: boolean;
  via: "session" | "api_key";
  /** API-key scopes; a browser session has ["*"]. */
  scopes: string[];
  /**
   * Database handle for READING this customer's private rows.
   * Session: the cookie-bound client, so row-level security applies. API key: the service client.
   */
  db: Db;
};

/**
 * Build the Actor of a browser session.
 *
 * `user` must come straight from the auth server (`getUser`, `verifyOtp`, `signInWithPassword`),
 * never from `getSession()`, which only repeats what the browser sent. The confirmed-email flag is
 * the server's `email_confirmed_at`; the token's own `email_verified` metadata can be edited by the
 * customer and is ignored. Operator access needs the role row AND a listed, confirmed address
 * (`operatorAccess`); nothing is granted here.
 */
export function actorFromUser(db: Db, user: User, hasRoleRow: boolean): Actor {
  const email = user.email ?? null;
  const emailVerified = Boolean(user.email_confirmed_at);
  return {
    userId: user.id,
    email,
    emailVerified,
    isAdmin: operatorAccess({ hasRoleRow, email, emailVerified }),
    via: "session",
    scopes: ["*"],
    db,
  };
}

/**
 * The browser session of this request, as the auth server and this application see it:
 * - signed_in: a usable account;
 * - choose_password: signed in from an emailed link, but no password chosen yet (the account
 *   cannot be used until then);
 * - signed_out: no session, an ended session, a closed account, or an account that has never
 *   signed in to this product (it gets its profile through the sign-in form). For the last kind,
 *   `newcomer` carries its session: an account of the other Legiit service that opened a password
 *   email from us may choose its new password (`passwordFormMode`), and is admitted when it does;
 *   nothing else may treat it as signed in;
 * - unavailable: the auth server was busy or unreachable, so nothing can be said either way.
 */
export type SessionState =
  | { status: "signed_in"; actor: Actor; user: User }
  | { status: "choose_password"; user: User; db: Db }
  | { status: "signed_out"; newcomer?: { user: User; db: Db } }
  | { status: "unavailable" };

function isOutage(error: unknown): boolean {
  if (!isAuthError(error)) return true;
  const status = error.status ?? 0;
  return status === 0 || status === 429 || status >= 500;
}

/**
 * Memoised per render with React `cache()`. Never throws for auth or database failures (those are
 * "unavailable"); reading the request's cookies happens first and outside any try/catch, so a
 * prerender can still stop here as Next expects (docs/notes/NEXT_CONVENTIONS.md, section 3d).
 */
export const getSessionState = cache(async (): Promise<SessionState> => {
  const { db, authCalls } = await sessionClient();
  try {
    const { data, error } = await db.auth.getUser();
    if (error || !data.user) {
      // No session at all is a normal visitor; anything the auth server could not answer is not.
      if (error && error.name === "AuthSessionMissingError") return { status: "signed_out" };
      if (authCalls.troubled() || (error && isOutage(error))) return { status: "unavailable" };
      return { status: "signed_out" };
    }
    const user = data.user;
    if (mustChoosePassword(user.app_metadata)) return { status: "choose_password", user, db };
    const state = await accountState(user.id);
    if (state.closedAt) return { status: "signed_out" };
    if (!state.hasProfile) return { status: "signed_out", newcomer: { user, db } };
    return { status: "signed_in", actor: actorFromUser(db, user, state.isAdminRole), user };
  } catch {
    return { status: "unavailable" };
  }
});

/**
 * The signed-in customer of this request, or null.
 *
 * The session is checked with the auth server on every request (`getUser`), so a session that was
 * signed out, replaced after a password change, or whose account was deleted stops working at once.
 * When the auth server cannot answer, this returns null (public pages show their signed-out view);
 * pages that need a customer use `requireActor`, which says "busy" instead.
 */
export const getActor = cache(async (): Promise<Actor | null> => {
  const state = await getSessionState();
  return state.status === "signed_in" ? state.actor : null;
});

/** Thrown when the sign-in service cannot say who is signed in right now. Customer-safe message. */
export class AuthUnavailableError extends RetryableError {
  constructor() {
    super("We're busy, please try again in a minute.", { code: "auth_unavailable", delaySeconds: 60 });
    this.name = "AuthUnavailableError";
  }
}

async function requestedPath(): Promise<string | null> {
  return safeNextPath((await headers()).get(REQUEST_PATH_HEADER), "") || null;
}

/**
 * The signed-in customer. Signed-out visitors are sent to the sign-in page and return afterwards;
 * an account that has not chosen its password yet is sent to choose one; when the auth server
 * cannot answer, `AuthUnavailableError` is thrown (the nearest error page asks to try again)
 * rather than sending a signed-in customer to the sign-in page.
 */
export async function requireActor(): Promise<Actor> {
  const state = await getSessionState();
  if (state.status === "signed_in") return state.actor;
  if (state.status === "unavailable") throw new AuthUnavailableError();
  const next = await requestedPath();
  if (state.status === "choose_password") redirect(next ? `${RESET_PASSWORD_PATH}?next=${encodeURIComponent(next)}` : RESET_PASSWORD_PATH);
  redirect(loginPath({ next }));
}

/** As `requireActor`, and the account's email address must be confirmed. */
export async function requireVerifiedActor(): Promise<Actor> {
  const actor = await requireActor();
  if (!actor.emailVerified) redirect(loginPath({ notice: "confirm_email" }));
  return actor;
}

/** An operator. Everyone else, signed in or not, gets the ordinary "not found" page. */
export async function requireAdmin(): Promise<Actor> {
  const actor = await getActor();
  if (!actor || !actor.isAdmin || !actor.emailVerified) notFound();
  return actor;
}
