import "server-only";
import type { User } from "@supabase/supabase-js";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { userClient } from "@/lib/supabase/server";
import type { Db } from "@/lib/supabase/service";
import { grantAdminIfListed, isAdmin, isListedAdminEmail } from "./admin";
import { REQUEST_PATH_HEADER, loginPath } from "./redirects";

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
 * customer and is ignored.
 */
export async function actorFromUser(db: Db, user: User): Promise<Actor> {
  const email = user.email ?? null;
  const emailVerified = Boolean(user.email_confirmed_at);
  let admin = await isAdmin(user.id);
  if (!admin && emailVerified && isListedAdminEmail(email)) {
    admin = await grantAdminIfListed({ userId: user.id, email, emailVerified });
  }
  return { userId: user.id, email, emailVerified, isAdmin: admin, via: "session", scopes: ["*"], db };
}

/**
 * The signed-in customer of this request, or null.
 *
 * The session is checked with the auth server on every request (`getUser`), so a session that was
 * signed out, replaced after a password change, or whose account was deleted stops working at once.
 * Memoised per render with React `cache()`.
 */
export const getActor = cache(async (): Promise<Actor | null> => {
  const db = await userClient();
  const { data, error } = await db.auth.getUser();
  if (error || !data.user) return null;
  return actorFromUser(db, data.user);
});

/** The signed-in customer; signed-out visitors are sent to the sign-in page and return afterwards. */
export async function requireActor(): Promise<Actor> {
  const actor = await getActor();
  if (actor) return actor;
  const requested = (await headers()).get(REQUEST_PATH_HEADER);
  redirect(loginPath({ next: requested }));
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
