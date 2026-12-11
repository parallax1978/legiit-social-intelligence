import "server-only";
import { cookies, headers } from "next/headers";
import { clientIp } from "@/lib/limits/rate";
import { REFERRAL_COOKIE, normalizeReferralCode } from "@/lib/referrals/record";
import type { RequestMeta } from "./flows";

/**
 * What the account flows may know about the request a server action is answering: the visitor's
 * address (for per-address limits; see `clientIp` for which headers are trusted), the browser,
 * and the referral code remembered in the "li_ref" cookie.
 */
export async function currentRequestMeta(): Promise<RequestMeta> {
  const headerList = await headers();
  const store = await cookies();
  return {
    ip: clientIp(headerList),
    userAgent: headerList.get("user-agent"),
    referralCode: normalizeReferralCode(store.get(REFERRAL_COOKIE)?.value),
  };
}
