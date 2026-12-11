/**
 * Typed access to environment variables.
 *
 * Everything is optional at build time: a missing value disables only the feature that needs it,
 * and nothing here throws while the application is being built. Read values through this module,
 * at call time (never at module top level), and only on the server.
 *
 * No `import "server-only"` on purpose: `src/proxy.ts` imports this module, and a file the proxy
 * imports must not carry it (docs/notes/NEXT_CONVENTIONS.md, section 2). The module holds no
 * secret itself; it only reads the process environment when called, and server-only variables are
 * never present in a browser bundle.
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

function positiveInteger(name: string, fallback: number): number {
  const raw = read(name);
  if (raw === null || !/^\d{1,6}$/.test(raw)) return fallback;
  const value = Number(raw);
  return value > 0 ? value : fallback;
}

/** The live production deployment: built for production and deployed as Vercel's production environment. */
function isDeployedProduction(): boolean {
  return process.env.NODE_ENV === "production" && process.env.VERCEL_ENV === "production";
}

function siteUrl(): string {
  const explicit = read("NEXT_PUBLIC_SITE_URL");
  if (explicit) return stripTrailingSlash(explicit);
  // A preview deployment is a site of its own: its links and its calls to itself must never go to
  // the production domain (which, before the switch-over, is still the previous app).
  const vercel = process.env.VERCEL_ENV === "production" ? (read("VERCEL_PROJECT_PRODUCTION_URL") ?? read("VERCEL_URL")) : read("VERCEL_URL");
  if (vercel) return `https://${stripTrailingSlash(vercel)}`;
  return "http://localhost:3000";
}

/** A configuration problem that switches features off, in plain English for the operator. */
export type ConfigProblem = { variable: string; problem: string; disables: string };

export const env = {
  /** Canonical public address of this deployment, without a trailing slash. Never throws. */
  siteUrl,
  /**
   * The site address for links in emails. On the production deployment it must be an https address
   * (NEXT_PUBLIC_SITE_URL, or the Vercel production domain); otherwise this throws
   * `MissingConfigError("NEXT_PUBLIC_SITE_URL")` and the feature that wanted to send a link refuses
   * to run, instead of emailing links to the wrong place.
   */
  linkSiteUrl(): string {
    const url = siteUrl();
    if (isDeployedProduction() && !url.startsWith("https://")) throw new MissingConfigError("NEXT_PUBLIC_SITE_URL");
    return url;
  },
  /** Whether session cookies must carry the Secure flag: always on the production deployment. */
  secureCookies(): boolean {
    return isDeployedProduction() || siteUrl().startsWith("https://");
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
  /**
   * Secret for signing links (email links, unsubscribe) and hashing rate-limit buckets.
   * Required on the production deployment: without APP_SECRET this throws
   * `MissingConfigError("APP_SECRET")` there, and sign-up, sign-in and email links refuse to run.
   * Elsewhere (local development, previews, tests) a value derived from the service key is used.
   */
  appSecret(): string {
    const secret = read("APP_SECRET");
    if (secret) return secret;
    if (isDeployedProduction()) throw new MissingConfigError("APP_SECRET");
    return `derived:${need("SUPABASE_SERVICE_ROLE_KEY")}`;
  },
  isProduction: () => process.env.VERCEL_ENV === "production" || (process.env.NODE_ENV === "production" && !process.env.VERCEL_ENV && read("INTEL_LOCAL") !== "1"),
  isVercelProduction: () => process.env.VERCEL_ENV === "production",
  /** Running on Vercel (any environment): the platform's own client-address headers can be trusted. */
  onVercel: () => read("VERCEL") === "1" || read("VERCEL_ENV") !== null,
  /** NODE_ENV=production and VERCEL_ENV=production: the live deployment customers use. */
  isDeployedProduction,
  /**
   * App-wide caps on calls to the auth server, per minute, kept below its per-address budget
   * (all calls come from this application's servers). Raise them once the auth project counts
   * customers separately (see the production settings in docs/build/reports/accounts-security-fixes.md).
   */
  authBudget(): { passwordSignInsPerMinute: number; linkVerificationsPerMinute: number } {
    return {
      passwordSignInsPerMinute: positiveInteger("AUTH_PASSWORD_SIGNINS_PER_MINUTE", 5),
      linkVerificationsPerMinute: positiveInteger("AUTH_LINK_VERIFICATIONS_PER_MINUTE", 5),
    };
  },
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
  /**
   * Vercel's "Protection Bypass for Automation" secret, which Vercel sets on its own once the owner
   * turns that on. Lets a protected preview deployment wake its own worker. Null when not set.
   */
  protectionBypass: () => read("VERCEL_AUTOMATION_BYPASS_SECRET"),
  /**
   * Which pieces of configuration are present (for the admin health page). Never returns values.
   * `app_secret` and `site_url_https` are false on the production deployment when the matching
   * entry of `configProblems()` applies.
   */
  status(): Record<string, boolean> {
    return {
      site_url: read("NEXT_PUBLIC_SITE_URL") !== null,
      site_url_https: siteUrl().startsWith("https://"),
      supabase_url: read("NEXT_PUBLIC_SUPABASE_URL") !== null,
      supabase_anon_key: read("NEXT_PUBLIC_SUPABASE_ANON_KEY") !== null,
      supabase_service_key: read("SUPABASE_SERVICE_ROLE_KEY") !== null,
      app_secret: read("APP_SECRET") !== null,
      xai_api_key: read("XAI_API_KEY") !== null,
      resend_api_key: read("RESEND_API_KEY") !== null,
      email_from: read("EMAIL_FROM") !== null,
      cron_secret: read("CRON_SECRET") !== null,
      admin_emails: read("ADMIN_EMAILS") !== null,
    };
  },
  /**
   * Configuration errors that switch features off on this deployment, for the admin health page.
   * Empty when everything required is in place. Only the production deployment requires
   * APP_SECRET and an https site address; elsewhere their absence is not an error.
   */
  configProblems(): ConfigProblem[] {
    const problems: ConfigProblem[] = [];
    if (!isDeployedProduction()) return problems;
    if (!read("APP_SECRET")) {
      problems.push({
        variable: "APP_SECRET",
        problem: "APP_SECRET is not set.",
        disables: "Sign-up, sign-in, password emails and unsubscribe links are switched off until it is set.",
      });
    }
    if (!siteUrl().startsWith("https://")) {
      problems.push({
        variable: "NEXT_PUBLIC_SITE_URL",
        problem: "The site address is missing or is not an https address.",
        disables: "Emails with links (confirmation, password, unsubscribe) are switched off until it is set.",
      });
    }
    return problems;
  },
};
