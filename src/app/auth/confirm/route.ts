import { redirect } from "next/navigation";
import { after, type NextRequest } from "next/server";
import { confirmLink } from "@/lib/auth/flows";
import { clientIp } from "@/lib/limits/rate";

/**
 * The address behind every link this application emails for an account:
 *
 *   GET /auth/confirm?token_hash=<one-time token>&type=signup|magiclink|email|recovery|email_change&next=/path
 *
 * The token is checked on the cookie-bound client, which signs the customer in. The browser is then
 * sent to `next` when that is a path on this site (default /today; a password link always goes to
 * /reset-password). A link that is missing, used or expired goes to /login?notice=link_expired.
 */
export async function GET(request: NextRequest) {
  // Request data is read first and outside any try/catch (docs/notes/NEXT_CONVENTIONS.md, section 3d).
  const params = request.nextUrl.searchParams;
  const input = { tokenHash: params.get("token_hash"), type: params.get("type"), next: params.get("next") };
  const meta = { ip: clientIp(request.headers), userAgent: request.headers.get("user-agent") };

  // Never throws: every failure becomes the "link expired" destination. The welcome email of a
  // first sign-in is sent after the response, so the redirect does not wait for the mail service.
  const result = await confirmLink(input, meta, {
    defer: (task) => {
      after(task);
    },
  });

  // 307 with a relative Location; the session cookies written above travel with it.
  redirect(result.redirectTo);
}

/**
 * Mail scanners and link previewers sometimes probe a link with HEAD before the customer opens it.
 * Without this, Next would answer HEAD by running GET, and the probe would use up the one-time link.
 */
export function HEAD() {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}
