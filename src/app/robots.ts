import type { MetadataRoute } from "next";
import { env } from "@/lib/env";

/**
 * Search engines may read the public site. Signed-in pages, sign-in screens, the API and operator
 * pages are kept out (they also send `noindex` themselves). Shared links (/r/…) are not listed here
 * on purpose: they answer `noindex`, which a crawler can only see if it is allowed to fetch them.
 */
const PRIVATE_PATHS = [
  "/api/",
  "/admin",
  "/today",
  "/welcome",
  "/research",
  "/saved",
  "/watchlists",
  "/settings",
  "/referrals",
  "/auth/",
  "/email/",
  "/login",
  "/signup",
  "/check-email",
  "/forgot-password",
  "/reset-password",
  "/dev/",
];

export default function robots(): MetadataRoute.Robots {
  const site = env.siteUrl();
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: PRIVATE_PATHS }],
    sitemap: `${site}/sitemap.xml`,
    host: site,
  };
}
