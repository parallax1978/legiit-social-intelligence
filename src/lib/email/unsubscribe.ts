import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { logEvent } from "@/lib/events";
import { svc } from "@/lib/supabase/service";
import type { TablesUpdate } from "@/lib/supabase/database.types";

/**
 * Signed unsubscribe links. A token names one customer and one kind of email, is signed with the
 * application secret, and never expires (an unsubscribe link in an old email must keep working).
 * It grants nothing except changing that customer's email preferences.
 */

export const UNSUBSCRIBE_CATEGORIES = ["research_complete", "digest", "content_alerts", "product_updates", "all"] as const;
export type UnsubscribeCategory = (typeof UNSUBSCRIBE_CATEGORIES)[number];

export type UnsubscribeClaim = { userId: string; category: UnsubscribeCategory; issuedAt: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

function isCategory(value: string): value is UnsubscribeCategory {
  return (UNSUBSCRIBE_CATEGORIES as readonly string[]).includes(value);
}

/** HMAC-SHA256 over "<userId>.<category>.<issuedAt>", with a key derived from the application secret for this purpose only. */
function signature(payload: string): Buffer {
  const key = createHmac("sha256", env.appSecret()).update("li.unsubscribe.v1").digest();
  return createHmac("sha256", key).update(payload).digest();
}

export function signUnsubscribeToken(userId: string, category: UnsubscribeCategory, issuedAt: number = Math.floor(Date.now() / 1000)): string {
  const payload = `${userId}.${category}.${Math.floor(issuedAt)}`;
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${signature(payload).toString("base64url")}`;
}

/** The claim inside a token, or null when the token is malformed, altered or signed with another secret. */
export function verifyUnsubscribeToken(token: unknown): UnsubscribeClaim | null {
  if (typeof token !== "string" || token.length < 40 || token.length > 400) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload = "", encodedSignature = ""] = parts;
  if (!BASE64URL.test(encodedPayload) || !BASE64URL.test(encodedSignature)) return null;

  const payloadBytes = Buffer.from(encodedPayload, "base64url");
  const given = Buffer.from(encodedSignature, "base64url");
  // One token, one spelling: refuse encodings that decode to the same bytes.
  if (payloadBytes.toString("base64url") !== encodedPayload || given.toString("base64url") !== encodedSignature) return null;

  const payload = payloadBytes.toString("utf8");
  const expected = signature(payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  const fields = payload.split(".");
  if (fields.length !== 3) return null;
  const [userId = "", category = "", issued = ""] = fields;
  if (!UUID.test(userId) || !isCategory(category) || !/^\d{1,12}$/.test(issued)) return null;
  return { userId: userId.toLowerCase(), category, issuedAt: Number(issued) };
}

/** The address behind "Unsubscribe" in an email, and in its List-Unsubscribe header. */
export function unsubscribeUrl(userId: string, category: UnsubscribeCategory): string {
  return `${env.linkSiteUrl()}/email/unsubscribe?token=${signUnsubscribeToken(userId, category)}`;
}

function patchFor(category: UnsubscribeCategory): TablesUpdate<"email_preferences"> {
  switch (category) {
    case "research_complete":
      return { research_complete: false };
    case "digest":
      return { digest: "off" };
    case "content_alerts":
      return { content_alerts: false };
    case "product_updates":
      return { product_updates: false };
    case "all":
      return { unsubscribed_all: true };
  }
}

/**
 * Stop the kind of email named in a verified claim. Idempotent. Returns false only when the
 * change could not be saved. Pass nothing but the result of `verifyUnsubscribeToken`.
 */
export async function applyUnsubscribe(claim: Pick<UnsubscribeClaim, "userId" | "category">): Promise<boolean> {
  if (!UUID.test(claim.userId) || !isCategory(claim.category)) return false;
  const { error } = await svc()
    .from("email_preferences")
    .upsert({ user_id: claim.userId, ...patchFor(claim.category) }, { onConflict: "user_id" });
  if (!error) return true;
  // The account no longer exists: there is nobody left to email, which is what was asked for.
  if (error.code === "23503") return true;
  await logEvent("error", "email", "Could not save an unsubscribe request", { category: claim.category, error: error.message }, "unsubscribe_failed");
  return false;
}
