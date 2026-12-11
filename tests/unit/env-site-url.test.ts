import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "@/lib/env";

describe("the site address on Vercel", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("a preview deployment points at itself, never at the production domain", () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("VERCEL_URL", "legiit-intelligence-abc123.vercel.app");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "legiit-intelligence.vercel.app");
    expect(env.siteUrl()).toBe("https://legiit-intelligence-abc123.vercel.app");
  });

  it("the production deployment uses the production domain", () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_URL", "legiit-intelligence-abc123.vercel.app");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "legiit-intelligence.vercel.app");
    expect(env.siteUrl()).toBe("https://legiit-intelligence.vercel.app");
  });

  it("an explicit address wins", () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://intel.example.com/");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("VERCEL_URL", "legiit-intelligence-abc123.vercel.app");
    expect(env.siteUrl()).toBe("https://intel.example.com");
  });

  it("reads the protection bypass only when Vercel set it", () => {
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "");
    expect(env.protectionBypass()).toBeNull();
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "bypass-value");
    expect(env.protectionBypass()).toBe("bypass-value");
  });
});
