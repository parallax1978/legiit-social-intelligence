import "server-only";
import { z } from "zod";
import { svc, unwrap, unwrapOne, type Db } from "@/lib/supabase/service";
import type { Tables, TablesUpdate } from "@/lib/supabase/database.types";
import type { Actor } from "./actor";

/**
 * The customer's profile (intel.profiles) and email preferences (intel.email_preferences).
 * Sign-up creates both rows; an account that existed before this product gets them on its first
 * sign-in here (after the sign-up checks in flows.ts). There is no trigger on auth.users.
 * Customers cannot write these tables with their own token (supabase/migrations/0010): every
 * change goes through `updateProfile`, which validates it first.
 */

export type Profile = Tables<"profiles">;

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Empty text means "nothing": stored as NULL. */
function emptyToNull(value: string): string | null {
  return value === "" ? null : value;
}

/** What a customer may change about their own profile. Unknown fields are refused. */
export const profilePatchSchema = z
  .strictObject({
    display_name: z
      .string()
      .trim()
      .max(80, "Use 80 characters or fewer.")
      .refine((value) => !CONTROL.test(value) && !/[\r\n]/.test(value), "Use letters, numbers and ordinary punctuation only.")
      .transform(emptyToNull)
      .nullable(),
    business_context: z
      .string()
      .trim()
      .max(2000, "Use 2,000 characters or fewer.")
      .refine((value) => !CONTROL.test(value), "Remove the unusual characters and try again.")
      .transform(emptyToNull)
      .nullable(),
    x_handle: z
      .string()
      .trim()
      .transform((value) => value.replace(/^@/, ""))
      .refine((value) => value === "" || /^[A-Za-z0-9_]{1,15}$/.test(value), "Enter an X handle: up to 15 letters, numbers or underscores.")
      .transform(emptyToNull)
      .nullable(),
    timezone: z
      .string()
      .trim()
      .max(64, "Choose a time zone from the list.")
      .refine((value) => value === "" || isTimeZone(value), "Choose a time zone from the list.")
      .transform(emptyToNull)
      .nullable(),
    theme: z.enum(["system", "light", "dark"], { error: "Choose system, light or dark." }),
    onboarding_status: z.enum(["pending", "completed", "skipped"], { error: "That is not a valid choice." }),
  })
  .partial();

export type ProfilePatch = z.input<typeof profilePatchSchema>;

export type UpdateProfileResult =
  | { ok: true; profile: Profile }
  | { ok: false; code: "invalid" | "forbidden"; message: string; fieldErrors?: Record<string, string> };

async function insertProfile(db: Db, userId: string, displayName: string | null): Promise<Profile> {
  const referral = unwrap(await db.from("referrals").select("referrer_user_id").eq("referred_user_id", userId).maybeSingle(), "load referral");
  const referredBy = referral && referral.referrer_user_id !== userId ? referral.referrer_user_id : null;
  // Two attempts: the generated referral code is unique, and a clash (one in billions) just needs a second draw.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { error } = await db
      .from("profiles")
      .upsert({ user_id: userId, referred_by: referredBy, display_name: displayName }, { onConflict: "user_id", ignoreDuplicates: true });
    if (!error) break;
    if (error.code !== "23505" || attempt === 1) unwrap({ data: null, error }, "create profile");
  }
  return unwrapOne(await db.from("profiles").select("*").eq("user_id", userId).single(), "load profile");
}

/**
 * Make sure the profile and email-preference rows exist for an account id that came from the auth
 * server (sign-up happens before there is a session, so there is no Actor yet). Never overwrites
 * an existing row. Internal to the accounts layer: everything else calls `ensureProfile(actor)`.
 */
export async function ensureProfileForAccount(userId: string, opts: { displayName?: string | null } = {}): Promise<Profile> {
  const db = svc();
  const [profileResult, preferencesResult] = await Promise.all([
    db.from("profiles").select("*").eq("user_id", userId).maybeSingle(),
    db.from("email_preferences").select("user_id").eq("user_id", userId).maybeSingle(),
  ]);
  const existing = unwrap(profileResult, "load profile");
  const hasPreferences = unwrap(preferencesResult, "load email preferences") !== null;
  const profile = existing ?? (await insertProfile(db, userId, opts.displayName ?? null));
  if (!hasPreferences) {
    unwrap(await db.from("email_preferences").upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true }), "create email preferences");
  }
  return profile;
}

/**
 * The first name given at sign-up, for an account that has not been confirmed yet. Every new
 * sign-up for the same unconfirmed address replaces it (the person who confirms decides).
 */
export async function setSignUpName(userId: string, displayName: string | null): Promise<void> {
  unwrap(await svc().from("profiles").update({ display_name: displayName }).eq("user_id", userId), "save first name");
}

/** The customer's profile, created on first use together with their email preferences. Idempotent. */
export async function ensureProfile(actor: Actor): Promise<Profile> {
  return ensureProfileForAccount(actor.userId);
}

/** The customer's own profile, or null when it has not been created yet. */
export async function getProfile(actor: Actor): Promise<Profile | null> {
  return unwrap(await actor.db.from("profiles").select("*").eq("user_id", actor.userId).maybeSingle(), "load profile");
}

/** Change the customer's own profile. Only the fields in `profilePatchSchema` can be changed. */
export async function updateProfile(actor: Actor, patch: unknown): Promise<UpdateProfileResult> {
  if (actor.via === "api_key" && !actor.scopes.includes("write")) {
    return { ok: false, code: "forbidden", message: "This API key is not allowed to change the profile." };
  }
  const parsed = profilePatchSchema.safeParse(patch);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const field = typeof issue.path[0] === "string" ? issue.path[0] : "form";
      if (!(field in fieldErrors)) fieldErrors[field] = issue.code === "unrecognized_keys" ? "That setting cannot be changed here." : issue.message;
    }
    return { ok: false, code: "invalid", message: "Please check the highlighted fields.", fieldErrors };
  }

  const current = await ensureProfile(actor);
  const changes: TablesUpdate<"profiles"> = {};
  const data = parsed.data;
  if (data.display_name !== undefined) changes.display_name = data.display_name;
  if (data.business_context !== undefined) changes.business_context = data.business_context;
  if (data.x_handle !== undefined) changes.x_handle = data.x_handle;
  if (data.timezone !== undefined) changes.timezone = data.timezone;
  if (data.theme !== undefined) changes.theme = data.theme;
  if (data.onboarding_status !== undefined) changes.onboarding_status = data.onboarding_status;
  if (Object.keys(changes).length === 0) return { ok: true, profile: current };

  const profile = unwrapOne(await svc().from("profiles").update(changes).eq("user_id", actor.userId).select("*").single(), "save profile");
  return { ok: true, profile };
}
