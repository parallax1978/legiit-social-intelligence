"use server";

import { refresh } from "next/cache";
import { getActor } from "@/lib/auth/actor";
import { createApiKey, revokeApiKey } from "@/lib/auth/api-keys";
import type { FormState } from "@/lib/auth/form-state";
import { ensureProfile, getProfile, updateProfile } from "@/lib/auth/profile";
import { AppError } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { EXTENSION_KEY_NAME, EXTENSION_SCOPES, cleanFocusSummary, focusChange, focusSummaryOf, scopesFrom, type KeyScope } from "@/components/settings/copy";
import type { CreateKeyState, RevokeKeyState } from "@/components/settings/types";
import { saveFocusSummary } from "./focus";

/**
 * Server actions of the settings pages. Every action resolves the signed-in customer itself and
 * hands only the submitted values (and, for revoking, the key id) to the accounts layer, which
 * validates them and enforces ownership. Nothing the browser sends decides whose data changes.
 *
 * Failures are logged by kind only: profile text and keys never reach a log.
 */

const SIGNED_OUT = "Your session has ended. Sign in again to continue.";
const UNEXPECTED = "That didn't work just now. Please try again in a moment.";

/** A form value as text, cut to a sane length before anything else looks at it. */
function text(formData: FormData, name: string, max: number): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.slice(0, max) : "";
}

async function logFailure(action: string, err: unknown): Promise<void> {
  const code = err instanceof AppError ? err.code : err instanceof Error ? err.name : "error";
  await logEvent("warn", "app.settings", `A settings action failed: ${action}`, { code }, "settings_action_failed");
}

/* Profile ------------------------------------------------------------------------------------ */

/**
 * Name, what the customer creates and for whom, their focus summary and time zone. The first,
 * second and last go through `updateProfile`; the focus summary is written separately (see
 * ./focus.ts). Changing the description without touching the summary removes the old summary,
 * because it was written from the old description.
 */
export async function saveProfileAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const values = {
    display_name: text(formData, "display_name", 400),
    business_context: text(formData, "business_context", 8000),
    focus_summary: text(formData, "focus_summary", 4000),
    timezone: text(formData, "timezone", 200),
  };
  const actor = await getActor();
  if (!actor) return { status: "error", code: "not_signed_in", message: SIGNED_OUT, values };

  const focus = cleanFocusSummary(values.focus_summary);
  if (!focus.ok) {
    return { status: "error", code: "invalid", message: "Please check the highlighted fields.", fieldErrors: { focus_summary: focus.message }, values };
  }

  try {
    const before = (await getProfile(actor)) ?? (await ensureProfile(actor));
    const result = await updateProfile(actor, {
      display_name: values.display_name,
      business_context: values.business_context,
      timezone: values.timezone,
    });
    if (!result.ok) return { status: "error", code: result.code, message: result.message, fieldErrors: result.fieldErrors, values };

    const previousSummary = focusSummaryOf(before.focus);
    const change = focusChange({
      previousDescription: before.business_context,
      nextDescription: result.profile.business_context,
      previousSummary,
      submittedSummary: focus.value,
    });
    let summary = previousSummary;
    let message = "Saved.";
    if (change.action === "set") {
      await saveFocusSummary(actor, change.value);
      summary = change.value ?? "";
    } else if (change.action === "reset") {
      await saveFocusSummary(actor, null);
      summary = "";
      message = "Saved. From now on we tailor your results to your new description.";
    }

    refresh();
    return {
      status: "success",
      message,
      values: {
        display_name: result.profile.display_name ?? "",
        business_context: result.profile.business_context ?? "",
        focus_summary: summary,
        timezone: result.profile.timezone ?? "",
      },
    };
  } catch (err) {
    await logFailure("save profile", err);
    return { status: "error", code: "unavailable", message: UNEXPECTED, values };
  }
}

/* Developer keys ----------------------------------------------------------------------------- */

async function createKey(input: { name: string; scopes: KeyScope[]; createdVia: "app" | "extension" }): Promise<CreateKeyState> {
  const values = { name: input.name, scopes: input.scopes };
  const actor = await getActor();
  if (!actor) return { status: "error", code: "not_signed_in", message: SIGNED_OUT, values };
  try {
    const result = await createApiKey(actor, input);
    if (!result.ok) return { status: "error", code: result.code, message: result.message, fieldErrors: result.fieldErrors, values };
    refresh();
    return {
      status: "created",
      key: result.key,
      name: result.apiKey.name,
      prefix: result.apiKey.prefix,
      scopes: scopesFrom(result.apiKey.scopes),
      forExtension: input.createdVia === "extension",
    };
  } catch (err) {
    await logFailure("create key", err);
    return { status: "error", code: "unavailable", message: UNEXPECTED, values };
  }
}

/** A key with the name and permissions chosen in the form. */
export async function createApiKeyAction(_previous: CreateKeyState, formData: FormData): Promise<CreateKeyState> {
  return createKey({ name: text(formData, "name", 200).trim(), scopes: scopesFrom(formData.getAll("scopes")), createdVia: "app" });
}

/** The "extension key" shortcut: every permission the browser extension needs, nothing to choose. */
export async function createExtensionKeyAction(_previous: CreateKeyState, _formData: FormData): Promise<CreateKeyState> {
  void _formData;
  return createKey({ name: EXTENSION_KEY_NAME, scopes: [...EXTENSION_SCOPES], createdVia: "extension" });
}

/** Revoke one of the customer's own keys. Someone else's key id behaves as "not found". */
export async function revokeApiKeyAction(_previous: RevokeKeyState, formData: FormData): Promise<RevokeKeyState> {
  const actor = await getActor();
  if (!actor) return { status: "error", message: SIGNED_OUT };
  try {
    const result = await revokeApiKey(actor, text(formData, "keyId", 100));
    if (!result.ok) return { status: "error", message: result.message };
    refresh();
    return { status: "revoked", message: "Key revoked. Anything that used it has stopped working." };
  } catch (err) {
    await logFailure("revoke key", err);
    return { status: "error", message: UNEXPECTED };
  }
}
