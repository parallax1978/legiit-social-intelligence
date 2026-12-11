import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { svc, unwrap } from "@/lib/supabase/service";
import { withFocusSummary } from "@/components/settings/copy";

/**
 * The one profile write the accounts layer does not offer yet: the private focus summary inside
 * `profiles.focus` (used to tailor research, briefings and drafts). `updateProfile` refuses the
 * field, so it is written here, for the signed-in customer's own row only, keeping every other
 * field of the focus object.
 *
 * The text is private: it is never logged, never copied anywhere else, and errors carry no text.
 */
export async function saveFocusSummary(actor: Actor, summary: string | null): Promise<void> {
  if (actor.via !== "session") throw new Error("save focus: only the signed-in customer can change it");
  const row = unwrap(await actor.db.from("profiles").select("focus").eq("user_id", actor.userId).maybeSingle(), "load focus");
  if (!row) throw new Error("save focus: no profile");
  unwrap(
    await svc().from("profiles").update({ focus: withFocusSummary(row.focus, summary) }).eq("user_id", actor.userId).select("user_id").single(),
    "save focus",
  );
}
