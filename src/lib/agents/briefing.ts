import "server-only";
import { lookupAccount } from "@/lib/auth/admin";
import { isUuid, listUserTopics } from "@/lib/corpus";
import { RetryableError } from "@/lib/errors";
import { DailyBriefContentSchema, type DailyBriefContent, type Finding, type FindingKind } from "@/lib/feed/types";
import { listFindings } from "@/lib/feed/store";
import { checkOriginality } from "@/lib/intel/originality";
import { enqueue } from "@/lib/jobs/queue";
import { PRIORITY } from "@/lib/jobs/types";
import { emptySupport, removeUnsupported, supportFromEvidence, type FigureSupport } from "@/lib/research/figures";
import { loadFocus } from "@/lib/research/runs";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import { writeBrief, type BriefDraft } from "@/lib/xai";

/**
 * The Daily Briefing Writer: one private brief per customer per day answering "What should I know
 * and create today?" from the findings on the topics they follow. The writing model only words
 * it; code decides what it may say: every line points at a supplied finding, ideas rest on
 * findings and do not copy the posts behind them, and figures without support are removed.
 *
 * Briefs are private rows (intel.daily_briefs): every read and write here is filtered by the
 * customer's own id, and nothing about the customer is written anywhere else.
 */

const DAY_MS = 86_400_000;
/** Findings must have been confirmed this recently to be offered to the brief. */
const CONFIRMED_WITHIN_DAYS = 3;
/** Findings offered to the writing model. */
const MAX_BRIEF_FINDINGS = 30;
/** Fewer current findings than this on a customer's topics: no brief is requested. */
export const MIN_FINDINGS_FOR_BRIEF = 3;
const MAX_KNOW = 6;
const MAX_CREATE = 4;
const MAX_IDEA_FINDINGS = 4;
/** No more than this many "know" lines about the same kind of finding in a row. */
const MAX_KIND_RUN = 2;

export function briefJobKey(userId: string, date: string): string {
  return `brief:${userId}:${date}`;
}

function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function isDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/* ------------------------------------------------------------------------------------------------
 * Choosing findings (pure)
 * ---------------------------------------------------------------------------------------------- */

export type PreviousBrief = { date: string; generatedAt: Date | null; findingIds: readonly string[] };
export type BriefCandidate = { finding: Finding; isNew: boolean };

function time(value: string): number {
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Which findings a brief may use, strongest first:
 *   - a finding from the previous brief comes back only if it was confirmed again since;
 *   - "new" means first seen after the previous brief was written (everything is new without one);
 *   - when every remaining finding was already in one of the previous two briefs and nothing is
 *     new, there is nothing worth a brief: the result is empty.
 * Pure.
 */
export function selectBriefFindings(findings: readonly Finding[], previous: readonly PreviousBrief[], max: number = MAX_BRIEF_FINDINGS): BriefCandidate[] {
  const [last, beforeLast] = previous;
  const lastAt = last?.generatedAt?.getTime() ?? null;
  const inLast = new Set(last?.findingIds ?? []);
  const inEither = new Set([...(last?.findingIds ?? []), ...(beforeLast?.findingIds ?? [])]);
  const out: BriefCandidate[] = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    if (inLast.has(finding.id) && (lastAt === null || time(finding.lastConfirmedAt) <= lastAt)) continue;
    const isNew = lastAt === null || time(finding.firstSeenAt) > lastAt;
    out.push({ finding, isNew });
  }
  if (out.length > 0 && out.every((c) => !c.isNew && inEither.has(c.finding.id))) return [];
  return out.slice(0, Math.max(0, max));
}

/* ------------------------------------------------------------------------------------------------
 * Enforcing the draft (pure)
 * ---------------------------------------------------------------------------------------------- */

export type AliasedFinding = { alias: string; finding: Finding };

export type EnforceReport = { droppedKnow: number; droppedCreate: number; figuresRemoved: number; copied: number };

function oneLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max).trim();
}

function supportFor(findings: readonly Finding[]): FigureSupport {
  const support = emptySupport();
  for (const finding of findings) supportFromEvidence(finding.body.evidence, support);
  return support;
}

function guarded(text: string, support: FigureSupport, report: EnforceReport): string {
  const result = removeUnsupported(text, support);
  report.figuresRemoved += result.removed;
  return oneLine(result.text, 600);
}

/**
 * Turn the writing model's draft into a brief the product may show, or null when nothing survives.
 *   know   — only lines about supplied findings (alias → id), one per finding, at most 6, and never
 *            more than 2 about the same kind of finding in a row;
 *   create — only ideas grounded in at least one supplied finding, not a near-copy of any evidence
 *            post (title, hook and idea are checked), at most 4;
 *   every text — sentences with figures the referenced evidence does not support are removed.
 * Pure.
 */
export function enforceBrief(draft: BriefDraft, supplied: readonly AliasedFinding[]): { content: DailyBriefContent; findingIds: string[]; report: EnforceReport } | null {
  const report: EnforceReport = { droppedKnow: 0, droppedCreate: 0, figuresRemoved: 0, copied: 0 };
  const byAlias = new Map<string, Finding>();
  for (const item of supplied) byAlias.set(item.alias.trim().toUpperCase(), item.finding);
  const resolve = (alias: unknown): Finding | null => (typeof alias === "string" ? (byAlias.get(alias.trim().toUpperCase()) ?? null) : null);
  const evidenceTexts = supplied.flatMap((item) => item.finding.body.evidence.map((e) => e.text)).filter((text) => text.trim() !== "");

  const know: DailyBriefContent["know"] = [];
  const knowFindings: Finding[] = [];
  const kinds: FindingKind[] = [];
  for (const item of Array.isArray(draft.know) ? draft.know : []) {
    const finding = resolve(item.finding);
    if (!finding || knowFindings.some((f) => f.id === finding.id) || know.length >= MAX_KNOW) {
      report.droppedKnow++;
      continue;
    }
    const run = kinds.slice(-MAX_KIND_RUN);
    if (run.length === MAX_KIND_RUN && run.every((kind) => kind === finding.kind)) {
      report.droppedKnow++;
      continue;
    }
    const line = guarded(oneLine(item.line, 600), supportFor([finding]), report);
    if (line === "") {
      report.droppedKnow++;
      continue;
    }
    know.push({ finding_id: finding.id, line });
    knowFindings.push(finding);
    kinds.push(finding.kind);
  }

  const create: DailyBriefContent["create"] = [];
  const createFindings: Finding[] = [];
  for (const idea of Array.isArray(draft.create) ? draft.create : []) {
    if (create.length >= MAX_CREATE) {
      report.droppedCreate++;
      continue;
    }
    const grounded: Finding[] = [];
    for (const alias of Array.isArray(idea.findings) ? idea.findings : []) {
      const finding = resolve(alias);
      if (finding && !grounded.some((f) => f.id === finding.id) && grounded.length < MAX_IDEA_FINDINGS) grounded.push(finding);
    }
    if (grounded.length === 0) {
      report.droppedCreate++;
      continue;
    }
    const support = supportFor(grounded);
    const title = guarded(oneLine(idea.title, 140), support, report);
    const text = guarded(oneLine(idea.idea, 600), support, report);
    const hook = guarded(oneLine(idea.hook, 300), support, report);
    const format = guarded(oneLine(idea.format, 120), support, report) || "One post";
    if (title === "" || text === "" || hook === "" || create.some((c) => c.title.toLowerCase() === title.toLowerCase())) {
      report.droppedCreate++;
      continue;
    }
    if ([title, hook, text].some((part) => !checkOriginality(part, evidenceTexts).original)) {
      report.copied++;
      report.droppedCreate++;
      continue;
    }
    create.push({ title, idea: text, hook, format, finding_ids: grounded.map((f) => f.id) });
    for (const f of grounded) if (!createFindings.some((g) => g.id === f.id)) createFindings.push(f);
  }

  if (know.length === 0 && create.length === 0) return null;

  const findingIds: string[] = [];
  for (const id of [...know.map((k) => k.finding_id), ...create.flatMap((c) => c.finding_ids)]) if (!findingIds.includes(id)) findingIds.push(id);
  const referenced = [...knowFindings, ...createFindings];
  let headline = guarded(oneLine(draft.headline, 300), supportFor(referenced), report);
  if (headline === "" || !checkOriginality(headline, evidenceTexts).original) {
    const lead = knowFindings[0] ?? createFindings[0];
    headline = oneLine(`Start with: ${lead.title}`, 300);
  }
  const content = DailyBriefContentSchema.parse({ headline, know, create });
  return { content, findingIds, report };
}

/* ------------------------------------------------------------------------------------------------
 * Requesting a brief
 * ---------------------------------------------------------------------------------------------- */

export type BriefRequest = { queued: boolean; reason?: "invalid" | "exists" | "attempted" | "no_topics" | "not_enough_findings" | "paused" };

/**
 * Ask for today's brief for one customer (the dashboard calls this when a customer opens it; the
 * Daily Briefing Writer calls it for recently active customers). Nothing is queued when a brief
 * for today exists, today's brief was already attempted, the customer follows no topics, or
 * their topics have fewer than three current findings.
 */
export async function requestBrief(userId: string, now: Date): Promise<BriefRequest> {
  if (!isUuid(userId)) return { queued: false, reason: "invalid" };
  const date = utcDate(now);
  const db = svc();
  const existing = unwrapRows(await db.from("daily_briefs").select("id").eq("user_id", userId).eq("brief_date", date).eq("status", "ready").limit(1), "check today's brief");
  if (existing.length > 0) return { queued: false, reason: "exists" };

  const key = briefJobKey(userId, date);
  const dayStart = `${date}T00:00:00.000Z`;
  const attempted = unwrapRows(
    await db.from("jobs").select("id").eq("kind", "brief.generate").gte("created_at", dayStart).eq("dedupe_key", key).in("status", ["done", "failed", "dead"]).limit(1),
    "check earlier brief attempts",
  );
  if (attempted.length > 0) return { queued: false, reason: "attempted" };

  const topics = await listUserTopics(userId);
  if (topics.length === 0) return { queued: false, reason: "no_topics" };
  const current = await listFindings({ topicIds: topics.map((t) => t.id), order: "score", limit: MIN_FINDINGS_FOR_BRIEF }, now);
  if (current.length < MIN_FINDINGS_FOR_BRIEF) return { queued: false, reason: "not_enough_findings" };

  const policy = await getPolicy();
  if (policy.pauses.allBackground || policy.pauses.allPaidBackground) return { queued: false, reason: "paused" };

  await enqueue(
    "brief.generate",
    { userId, date },
    { dedupeKey: key, lens: "briefings", background: true, paid: true, priority: PRIORITY.onboarding, userId, maxAttempts: 2 },
  );
  return { queued: true };
}

/* ------------------------------------------------------------------------------------------------
 * Writing a brief (job brief.generate)
 * ---------------------------------------------------------------------------------------------- */

export type BriefContext = { policy: Policy; now: Date; jobId?: string | null; signal?: AbortSignal };

export type BriefResult = {
  status: "ok" | "exists" | "empty" | "skipped";
  reason?: string;
  findings: number;
  know: number;
  create: number;
  costUsd: number;
};

function result(status: BriefResult["status"], extra: Partial<BriefResult> = {}): BriefResult {
  return { status, findings: 0, know: 0, create: 0, costUsd: 0, ...extra };
}

async function dismissedIds(userId: string, findingIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < findingIds.length; i += 100) {
    const rows = unwrapRows(
      await svc().from("user_finding_state").select("finding_id").eq("user_id", userId).in("finding_id", findingIds.slice(i, i + 100)).not("dismissed_at", "is", null),
      "load dismissed findings",
    );
    for (const row of rows) out.add(row.finding_id);
  }
  return out;
}

async function previousBriefs(userId: string, date: string): Promise<PreviousBrief[]> {
  const rows = unwrapRows(
    await svc().from("daily_briefs").select("brief_date, generated_at, finding_ids").eq("user_id", userId).eq("status", "ready").lt("brief_date", date).order("brief_date", { ascending: false }).limit(2),
    "load previous briefs",
  );
  return rows.map((row) => ({ date: row.brief_date, generatedAt: row.generated_at ? new Date(row.generated_at) : null, findingIds: row.finding_ids ?? [] }));
}

/**
 * Write one customer's brief for one date. Idempotent: a ready brief for that date is left alone
 * and no provider call is made. Only today's and yesterday's dates are written.
 */
export async function writeBriefFor(userId: string, date: string, ctx: BriefContext): Promise<BriefResult> {
  const { policy, now } = ctx;
  if (!isUuid(userId) || !isDate(date)) return result("skipped", { reason: "invalid" });
  const today = utcDate(now);
  const yesterday = utcDate(new Date(now.getTime() - DAY_MS));
  if (date !== today && date !== yesterday) return result("skipped", { reason: "stale" });

  const db = svc();
  const existing = unwrap(await db.from("daily_briefs").select("id, status").eq("user_id", userId).eq("brief_date", date).maybeSingle(), "load brief");
  if (existing?.status === "ready") return result("exists");

  // An account that cannot be read right now is not a missing account: try again later.
  const lookup = await lookupAccount(userId);
  if (lookup.status === "error") throw new RetryableError("The account could not be checked; try again", { code: "account_unavailable", delaySeconds: 120 });
  if (lookup.status === "missing" || lookup.account.disabled) return result("skipped", { reason: "no_account" });

  const topics = await listUserTopics(userId);
  if (topics.length === 0) return result("empty", { reason: "no_topics" });
  const recent = await listFindings(
    { topicIds: topics.map((t) => t.id), confirmedSince: new Date(now.getTime() - CONFIRMED_WITHIN_DAYS * DAY_MS), order: "score", limit: 200 },
    now,
  );
  const dismissed = await dismissedIds(
    userId,
    recent.map((f) => f.id),
  );
  const offered = recent.filter((f) => !dismissed.has(f.id));
  const chosen = selectBriefFindings(offered, await previousBriefs(userId, date));
  if (chosen.length === 0) return result("empty", { reason: offered.length === 0 ? "no_findings" : "nothing_new" });

  const aliased: AliasedFinding[] = chosen.map((c, i) => ({ alias: `F${i + 1}`, finding: c.finding }));
  ctx.signal?.throwIfAborted();
  const response = await writeBrief(
    { origin: "agent", lens: "briefings", userId, jobId: ctx.jobId ?? null, signal: ctx.signal },
    {
      model: policy.models.synthesis,
      today: date,
      focus: await loadFocus(userId),
      findings: aliased.map((a, i) => ({
        alias: a.alias,
        kind: a.finding.kind,
        topic: a.finding.topic?.name ?? "",
        title: a.finding.title,
        summary: a.finding.summary,
        isNew: chosen[i].isNew,
      })),
    },
  );

  const enforced = enforceBrief(response.data, aliased);
  if (!enforced) return result("empty", { reason: "nothing_usable", findings: chosen.length, costUsd: response.costUsd });

  const row = {
    user_id: userId,
    brief_date: date,
    status: "ready",
    content: enforced.content,
    finding_ids: enforced.findingIds,
    generated_at: now.toISOString(),
  };
  const inserted = await db.from("daily_briefs").insert(row);
  if (inserted.error?.code === "23505") {
    // A row for the date appeared meanwhile. Complete it only if it is not a finished brief.
    unwrap(await db.from("daily_briefs").update(row).eq("user_id", userId).eq("brief_date", date).neq("status", "ready"), "complete brief");
  } else {
    unwrap(inserted, "store brief");
  }
  return result("ok", { findings: chosen.length, know: enforced.content.know.length, create: enforced.content.create.length, costUsd: response.costUsd });
}
