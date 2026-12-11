import "server-only";
import { z } from "zod";
import { lookupAccount } from "@/lib/auth/admin";
import { isUuid, listUserTopics } from "@/lib/corpus";
import { contentAlert, digest, researchComplete, sendEmail, type EmailContent, type SendEmailResult } from "@/lib/email";
import type { UnsubscribeCategory } from "@/lib/email";
import { env } from "@/lib/env";
import { FatalError, RetryableError } from "@/lib/errors";
import { listFindings } from "@/lib/feed/store";
import { DailyBriefContentSchema, type DailyBriefContent, type Finding } from "@/lib/feed/types";
import type { JobPayloads } from "@/lib/jobs/types";
import { isLive, loadRun } from "@/lib/research/runs";
import type { Policy } from "@/lib/settings/policy";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";

/**
 * Notification emails (job `email.send`): research finished, the daily/weekly digest, and content
 * alerts. Payloads carry ids only; everything is looked up — and every condition checked again —
 * when the email is about to go out, because preferences and state may have changed since the
 * job was queued. All of these are non-essential: the email layer applies the customer's
 * preferences and adds the unsubscribe link.
 *
 * A send that fails is retried by the job system; a "skipped" outcome is a success.
 */

export const EMAIL_TEMPLATES = ["researchComplete", "digest", "contentAlert"] as const;
export type EmailTemplate = (typeof EMAIL_TEMPLATES)[number];

const DAY_MS = 86_400_000;
/** A brief this old (in days) can still carry a digest when there is none for the day itself. */
const DIGEST_BRIEF_DAYS = 2;
const DIGEST_NEW_FINDINGS = 3;
/** A content alert needs a finding at least this strong. */
export const ALERT_MIN_SCORE = 80;

export function researchEmailKey(runId: string): string {
  return `email:research:${runId}`;
}
export function digestEmailKey(userId: string, date: string): string {
  return `email:digest:${userId}:${date}`;
}
export function alertEmailKey(userId: string, findingId: string): string {
  return `email:alert:${userId}:${findingId}`;
}

const ResearchData = z.object({ runId: z.string().refine(isUuid) });
const DigestData = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), period: z.enum(["daily", "weekly"]) });
const AlertData = z.object({ findingId: z.string().refine(isUuid) });

export type NotifyContext = { policy: Policy; now: Date };

export type NotifyResult =
  | { status: "sent"; template: EmailTemplate }
  | { status: "skipped"; template: EmailTemplate; reason: string };

function skipped(template: EmailTemplate, reason: string): NotifyResult {
  return { status: "skipped", template, reason };
}

function isTemplate(value: string): value is EmailTemplate {
  return (EMAIL_TEMPLATES as readonly string[]).includes(value);
}

type Preferences = { research_complete: boolean; digest: string; content_alerts: boolean; unsubscribed_all: boolean; last_digest_at: string | null; last_alert_at: string | null };

const DEFAULT_PREFERENCES: Preferences = { research_complete: true, digest: "off", content_alerts: false, unsubscribed_all: false, last_digest_at: null, last_alert_at: null };

async function loadPreferences(userId: string): Promise<{ prefs: Preferences; stored: boolean }> {
  const row = unwrap(
    await svc().from("email_preferences").select("research_complete, digest, content_alerts, unsubscribed_all, last_digest_at, last_alert_at").eq("user_id", userId).maybeSingle(),
    "load email preferences",
  );
  return row ? { prefs: row, stored: true } : { prefs: DEFAULT_PREFERENCES, stored: false };
}

function link(path: string): string {
  return `${env.siteUrl()}${path}`;
}

/** Send one non-essential email and translate the outcome for the job system. */
async function deliver(
  template: EmailTemplate,
  to: string,
  userId: string,
  content: EmailContent,
  kind: string,
  category: UnsubscribeCategory,
  dedupeKey: string,
  undo: () => Promise<void>,
): Promise<NotifyResult> {
  let sent: SendEmailResult;
  try {
    sent = await sendEmail({ to, subject: content.subject, html: content.html, text: content.text, kind, userId, essential: false, unsubscribe: { userId, category }, dedupeKey });
  } catch (err) {
    await undo();
    throw err;
  }
  if (sent.status === "sent") return { status: "sent", template };
  if (sent.status === "skipped") return skipped(template, sent.reason);
  await undo();
  throw new RetryableError("The email could not be sent", { code: "email_failed" });
}

/* ------------------------------------------------------------------------------------------------
 * Research finished
 * ---------------------------------------------------------------------------------------------- */

async function sendResearchComplete(userId: string, to: string, data: z.infer<typeof ResearchData>, ctx: NotifyContext): Promise<NotifyResult> {
  const t = "researchComplete";
  const run = await loadRun(data.runId);
  if (!run || run.userId !== userId) return skipped(t, "not_found");
  if (isLive(run)) throw new RetryableError("The research has not finished yet", { code: "run_not_finished", delaySeconds: 120 });
  if (run.status !== "complete" && run.status !== "partial") return skipped(t, "not_finished");
  if (run.viewedAt) return skipped(t, "already_viewed");
  if (run.notifiedAt) return skipped(t, "already_notified");
  const { prefs } = await loadPreferences(userId);
  if (prefs.unsubscribed_all || !prefs.research_complete) return skipped(t, "preferences");

  // Claim the notification so that two jobs can never both send it.
  const stamp = ctx.now.toISOString();
  const db = svc();
  const claimed = unwrapRows(
    await db.from("research_runs").update({ notified_at: stamp }).eq("id", run.id).eq("user_id", userId).is("notified_at", null).is("viewed_at", null).select("id"),
    "claim research notification",
  );
  if (claimed.length === 0) return skipped(t, "already_notified");
  const undo = async () => {
    unwrap(await db.from("research_runs").update({ notified_at: null }).eq("id", run.id).eq("user_id", userId).eq("notified_at", stamp), "release research notification");
  };

  let title = "Your research";
  if (run.sessionId) {
    const session = unwrap(await db.from("research_sessions").select("title").eq("id", run.sessionId).eq("user_id", userId).maybeSingle(), "load research session");
    if (session?.title?.trim()) title = session.title.trim();
  }
  const content = researchComplete({
    title,
    headline: run.report?.headline ?? "",
    summaryLines: (run.report?.key_findings ?? []).slice(0, 3).map((k) => k.title),
    url: link(run.sessionId ? `/research/${run.sessionId}` : "/research"),
  });
  return deliver(t, to, userId, content, "research_complete", "research_complete", researchEmailKey(run.id), undo);
}

/* ------------------------------------------------------------------------------------------------
 * Digest
 * ---------------------------------------------------------------------------------------------- */

type BriefRow = { brief_date: string; generated_at: string | null; content: DailyBriefContent };

async function digestBrief(userId: string, date: string): Promise<BriefRow | null> {
  const earliest = new Date(Date.parse(`${date}T00:00:00Z`) - DIGEST_BRIEF_DAYS * DAY_MS).toISOString().slice(0, 10);
  const rows = unwrapRows(
    await svc().from("daily_briefs").select("brief_date, generated_at, content").eq("user_id", userId).eq("status", "ready").lte("brief_date", date).gte("brief_date", earliest).order("brief_date", { ascending: false }).limit(3),
    "load brief for digest",
  );
  for (const row of rows) {
    const content = DailyBriefContentSchema.safeParse(row.content);
    if (content.success) return { brief_date: row.brief_date, generated_at: row.generated_at, content: content.data };
  }
  return null;
}

async function dismissedAmong(userId: string, findingIds: readonly string[]): Promise<Set<string>> {
  if (findingIds.length === 0) return new Set();
  const rows = unwrapRows(
    await svc().from("user_finding_state").select("finding_id").eq("user_id", userId).in("finding_id", [...findingIds]).not("dismissed_at", "is", null),
    "load dismissed findings",
  );
  return new Set(rows.map((r) => r.finding_id));
}

/** What a digest says: the brief's lines (when the brief is new) and the strongest new findings. Pure. */
export function composeDigest(input: {
  brief: { content: DailyBriefContent; isNew: boolean } | null;
  newFindings: readonly Finding[];
  url: (path: string) => string;
}): { headline: string; know: { line: string; url: string }[]; create: { title: string; idea: string }[] } | null {
  const know: { line: string; url: string }[] = [];
  const create: { title: string; idea: string }[] = [];
  const mentioned = new Set<string>();
  const brief = input.brief?.isNew ? input.brief.content : null;
  if (brief) {
    for (const item of brief.know.slice(0, 6)) {
      know.push({ line: item.line, url: input.url(`/today?finding=${item.finding_id}`) });
      mentioned.add(item.finding_id);
    }
    for (const idea of brief.create.slice(0, 4)) create.push({ title: idea.title, idea: idea.idea });
  }
  for (const finding of input.newFindings) {
    if (know.length >= 6) break;
    if (mentioned.has(finding.id)) continue;
    mentioned.add(finding.id);
    know.push({ line: finding.topic ? `${finding.title} (${finding.topic.name})` : finding.title, url: input.url(`/today?finding=${finding.id}`) });
  }
  if (know.length === 0 && create.length === 0) return null;
  const headline = brief?.headline ?? input.newFindings[0]?.title ?? "";
  return { headline, know, create };
}

async function sendDigest(userId: string, to: string, data: z.infer<typeof DigestData>, ctx: NotifyContext): Promise<NotifyResult> {
  const t = "digest";
  const { prefs, stored } = await loadPreferences(userId);
  if (!stored || prefs.unsubscribed_all || prefs.digest !== data.period) return skipped(t, "preferences");
  const dayStart = Date.parse(`${data.date}T00:00:00Z`);
  const last = prefs.last_digest_at ? Date.parse(prefs.last_digest_at) : null;
  if (last !== null && last >= dayStart) return skipped(t, "already_sent");

  const since = new Date(last ?? ctx.now.getTime() - (data.period === "weekly" ? 7 : 1) * DAY_MS);
  const brief = await digestBrief(userId, data.date);
  const briefIsNew = brief !== null && brief.generated_at !== null && Date.parse(brief.generated_at) > since.getTime();

  const topics = await listUserTopics(userId);
  const fresh = topics.length > 0 ? await listFindings({ topicIds: topics.map((x) => x.id), firstSeenSince: since, order: "score", limit: 20 }, ctx.now) : [];
  const dismissed = await dismissedAmong(
    userId,
    fresh.map((f) => f.id),
  );
  const newFindings = fresh.filter((f) => !dismissed.has(f.id)).slice(0, DIGEST_NEW_FINDINGS + 6);
  const composed = composeDigest({ brief: brief ? { content: brief.content, isNew: briefIsNew } : null, newFindings: newFindings.slice(0, briefIsNew ? DIGEST_NEW_FINDINGS : 6), url: link });
  if (!composed) return skipped(t, "nothing_new");

  // Claim this digest: only the job that moves last_digest_at sends it.
  const stamp = ctx.now.toISOString();
  const db = svc();
  const claim = db.from("email_preferences").update({ last_digest_at: stamp }).eq("user_id", userId);
  const claimed = unwrapRows(await (prefs.last_digest_at ? claim.eq("last_digest_at", prefs.last_digest_at) : claim.is("last_digest_at", null)).select("user_id"), "claim digest");
  if (claimed.length === 0) return skipped(t, "already_sent");
  const undo = async () => {
    unwrap(await db.from("email_preferences").update({ last_digest_at: prefs.last_digest_at }).eq("user_id", userId).eq("last_digest_at", stamp), "release digest");
  };
  const content = digest({ period: data.period, headline: composed.headline, know: composed.know, create: composed.create, url: link("/today") });
  return deliver(t, to, userId, content, "digest", "digest", digestEmailKey(userId, data.date), undo);
}

/* ------------------------------------------------------------------------------------------------
 * Content alert
 * ---------------------------------------------------------------------------------------------- */

/** Content alerts sent to one customer since the start of the UTC day. */
export async function alertsSentToday(userId: string, now: Date): Promise<number> {
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const counted = await svc().from("email_log").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("kind", "content_alert").eq("status", "sent").gte("created_at", dayStart);
  unwrap(counted, "count alerts sent today");
  return counted.count ?? 0;
}

function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const match = /^(.{20,300}?[.!?])(\s|$)/.exec(clean);
  return (match ? match[1] : clean).slice(0, 300);
}

async function sendContentAlert(userId: string, to: string, data: z.infer<typeof AlertData>, ctx: NotifyContext): Promise<NotifyResult> {
  const t = "contentAlert";
  const { prefs, stored } = await loadPreferences(userId);
  if (!stored || prefs.unsubscribed_all || !prefs.content_alerts) return skipped(t, "preferences");
  const db = svc();
  const finding = unwrap(await db.from("findings").select("id, title, summary, status, valid_until, topic_id").eq("id", data.findingId).maybeSingle(), "load finding");
  const current = finding !== null && finding.status === "active" && (finding.valid_until === null || Date.parse(finding.valid_until) > ctx.now.getTime());
  if (!finding || !current || !finding.topic_id) return skipped(t, "not_current");
  // Followed directly, or through a topic that was later merged into this one (listUserTopics follows merges).
  const [direct, followed] = await Promise.all([
    db.from("user_topics").select("topic_id").eq("user_id", userId).eq("topic_id", finding.topic_id).limit(1),
    listUserTopics(userId),
  ]);
  if (unwrapRows(direct, "check followed topic").length === 0 && !followed.some((topic) => topic.id === finding.topic_id)) return skipped(t, "not_followed");
  if ((await dismissedAmong(userId, [finding.id])).size > 0) return skipped(t, "dismissed");
  if ((await alertsSentToday(userId, ctx.now)) >= ctx.policy.email.alertsPerDay) return skipped(t, "daily_limit");

  const stamp = ctx.now.toISOString();
  const claim = db.from("email_preferences").update({ last_alert_at: stamp }).eq("user_id", userId);
  const claimed = unwrapRows(await (prefs.last_alert_at ? claim.eq("last_alert_at", prefs.last_alert_at) : claim.is("last_alert_at", null)).select("user_id"), "claim alert");
  // Another alert went out at the same moment: try again, when the daily limit is checked afresh.
  if (claimed.length === 0) throw new RetryableError("Another alert is being sent to this customer", { code: "alert_busy", delaySeconds: 30 });
  const undo = async () => {
    unwrap(await db.from("email_preferences").update({ last_alert_at: prefs.last_alert_at }).eq("user_id", userId).eq("last_alert_at", stamp), "release alert");
  };
  const content = contentAlert({ title: finding.title, line: firstSentence(finding.summary), url: link(`/today?finding=${finding.id}`) });
  return deliver(t, to, userId, content, "content_alert", "content_alerts", alertEmailKey(userId, finding.id), undo);
}

/* ------------------------------------------------------------------------------------------------
 * Entry point
 * ---------------------------------------------------------------------------------------------- */

/** Send the email one `email.send` job describes. */
export async function sendNotification(payload: JobPayloads["email.send"], ctx: NotifyContext): Promise<NotifyResult> {
  const template = payload.template;
  if (!isTemplate(template)) throw new FatalError("Unknown email template", { code: "unknown_template" });
  // Every template here is about one customer's account: an address alone is not enough.
  if (payload.userId === null || !isUuid(payload.userId)) throw new FatalError("This email needs a customer account", { code: "no_recipient" });
  const userId = payload.userId;

  const parsed =
    template === "researchComplete" ? ResearchData.safeParse(payload.data) : template === "digest" ? DigestData.safeParse(payload.data) : AlertData.safeParse(payload.data);
  if (!parsed.success) throw new FatalError("The email job is missing what it refers to", { code: "invalid_email_data" });

  // "Could not be read right now" is not "no such account": the job is tried again later.
  const lookup = await lookupAccount(userId);
  if (lookup.status === "error") throw new RetryableError("The account could not be checked; try again", { code: "account_unavailable", delaySeconds: 120 });
  const account = lookup.status === "found" ? lookup.account : null;
  if (!account || account.disabled) return skipped(template, "no_account");
  if (!account.emailVerified || !account.email) return skipped(template, "email_not_confirmed");

  if (template === "researchComplete") return sendResearchComplete(userId, account.email, ResearchData.parse(payload.data), ctx);
  if (template === "digest") return sendDigest(userId, account.email, DigestData.parse(payload.data), ctx);
  return sendContentAlert(userId, account.email, AlertData.parse(payload.data), ctx);
}
