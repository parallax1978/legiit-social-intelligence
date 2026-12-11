import { describe, expect, it } from "vitest";
import { signInFirst } from "@/lib/auth/proxy-helpers";
import { loginPath } from "@/lib/auth/redirects";

describe("signed-out visitors on signed-in pages", () => {
  it("sends only signed-in pages to the sign-in page", () => {
    for (const path of ["/today", "/today/drafts/abc", "/welcome", "/research", "/research/123", "/saved", "/watchlists/9", "/settings/profile", "/referrals", "/creators"]) {
      expect(signInFirst(path)).toBe(true);
    }
    for (const path of ["/", "/creators/someone", "/rankings", "/topics/seo", "/r/token", "/login", "/signup", "/developers", "/todays-news", "/researchers", "/admin"]) {
      expect(signInFirst(path)).toBe(false);
    }
  });

  it("remembers where the visitor was going", () => {
    expect(loginPath({ next: "/research/123?tab=evidence" })).toBe("/login?next=%2Fresearch%2F123%3Ftab%3Devidence");
    expect(loginPath({ next: "/today" })).toBe("/login");
  });
});
