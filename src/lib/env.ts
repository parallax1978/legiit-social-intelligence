import "server-only";

/**
 * Typed access to environment variables.
 *
 * Everything is optional at build time: a missing value disables only the feature that needs it.
 * Read values through this module, at call time (never at module top level), and only on the server.
 */

function read(name: string): string | null {
  const v = process.env[name];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export class MissingConfigError extends Error {
  constructor(public readonly variable: string) {
    super(`Missing configuration: ${variable}`);
    this.name = "MissingConfigError";
  }
}

function need(name: string): string {
  const v = read(name);
  if (!v) throw new MissingConfigError(name);
  return v;
}

export const env = {
  /** Canonical public address of this deployment, without a trailing slash. */
  siteUrl(): string {
    const explicit = read("NEXT_PUBLIC_SITE_URL");
    if (explicit) return stripTrailingSlash(explicit);
    const vercel = read("VERCEL_PROJECT_PRODUCTION_URL") ?? read("VERCEL_URL");
    if (vercel) return `https://${stripTrailingSlash(vercel)}`;
    return "http://localhost:3000";
  },
  supabaseUrl: () => need("NEXT_PUBLIC_SUPABASE_URL"),
  supabaseAnonKey: () => need("NEXT_PUBLIC_SUPABASE_ANON_KEY"),
  supabaseServiceKey: () => need("SUPABASE_SERVICE_ROLE_KEY"),
  xaiApiKey: () => read("XAI_API_KEY"),
  resendApiKey: () => read("RESEND_API_KEY"),
  emailFrom: () => read("EMAIL_FROM") ?? "Legiit Intelligence <onboarding@resend.dev>",
  cronSecret: () => read("CRON_SECRET"),
  adminEmails(): string[] {
    return (read("ADMIN_EMAILS") ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
  },
  /** Secret for signing links (unsubscribe). Falls back to a value derived from the service key. */
  appSecret(): string {
    return read("APP_SECRET") ?? `derived:${need("SUPABASE_SERVICE_ROLE_KEY")}`;
  },
  isProduction: () => process.env.VERCEL_ENV === "production" || (process.env.NODE_ENV === "production" && !process.env.VERCEL_ENV && read("INTEL_LOCAL") !== "1"),
  isVercelProduction: () => process.env.VERCEL_ENV === "production",
  /**
   * The deterministic fake research provider, for local end-to-end tests only.
   * It can never be enabled on the production deployment.
   */
  fakeProvider: () => read("INTEL_FAKE_PROVIDER") === "1" && process.env.VERCEL_ENV !== "production",
  /** Local email capture (Mailpit) instead of Resend. Never on the production deployment. */
  emailTransport(): "resend" | "mailpit" | "none" {
    if (read("EMAIL_TRANSPORT") === "mailpit" && process.env.VERCEL_ENV !== "production") return "mailpit";
    return read("RESEND_API_KEY") ? "resend" : "none";
  },
  mailpitUrl: () => read("MAILPIT_URL") ?? "http://127.0.0.1:54324",
  /** Which pieces of configuration are present (for the admin health page). Never returns values. */
  status(): Record<string, boolean> {
    return {
      site_url: read("NEXT_PUBLIC_SITE_URL") !== null,
      supabase_url: read("NEXT_PUBLIC_SUPABASE_URL") !== null,
      supabase_anon_key: read("NEXT_PUBLIC_SUPABASE_ANON_KEY") !== null,
      supabase_service_key: read("SUPABASE_SERVICE_ROLE_KEY") !== null,
      xai_api_key: read("XAI_API_KEY") !== null,
      resend_api_key: read("RESEND_API_KEY") !== null,
      email_from: read("EMAIL_FROM") !== null,
      cron_secret: read("CRON_SECRET") !== null,
      admin_emails: read("ADMIN_EMAILS") !== null,
    };
  },
};
