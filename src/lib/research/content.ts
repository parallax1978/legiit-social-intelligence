import "server-only";
import { z } from "zod";
import type { Actor } from "@/lib/auth/actor";
import { isUuid } from "@/lib/corpus";
import { env } from "@/lib/env";
import { isRetryable } from "@/lib/errors";
import { logEvent } from "@/lib/events";
import { getFinding } from "@/lib/feed/store";
import type { Finding } from "@/lib/feed/types";
import { checkOriginality } from "@/lib/intel/originality";
import { cleanText } from "@/lib/intel/validate";
import { enqueue } from "@/lib/jobs/queue";
import { PRIORITY, type JobContext } from "@/lib/jobs/types";
import { consumeAllowance, refundAllowance } from "@/lib/limits";
import type { Database } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapOne, unwrapRows } from "@/lib/supabase/service";
import { writeContent, type CallContext, type CallOrigin, type ContentDraft } from "@/lib/xai";
import { actorForUser } from "./allowance";
import { CODE_SENTENCE, clip } from "./engine/fallback";
import { referencesIn, stripUnknownRefs } from "./engine/enforce";
import { ResearchError } from "./errors";
import { addTextSupport, checkFigures, findFigures, isSupported, removeUnsupported, supportFromEvidence, type FigureSupport } from "./figures";
import { loadFocus } from "./runs";
import {
  BriefSchema,
  DRAFT_KIND_LABEL,
  DRAFT_PLATFORM_LABEL,
  DraftContentSchema,
  DraftItemSchema,
  DraftKindSchema,
  DraftPlatformSchema,
  ReportSchema,
  type Brief,
  type DraftItem,
  type DraftKind,
  type DraftPlatform,
  type EvidenceItem,
  type Report,
} from "./types";
import type { DraftView } from "./views";

/**
 * Original content written from research: posts, threads, hooks, angles, video and image
 * concepts, scripts and calendars, grounded in a conversation's latest report or in one finding.
 *
 * Rules: the drafts never copy the posts they learn from (originality check, one regeneration of
 * what was too close), and a number the research does not support is never presented as fact —
 * the draft carries a "Check before posting" note instead.
 *
 * Drafts are private to the customer who asked for them.
 */

type DraftRow = Database["intel"]["Tables"]["content_drafts"]["Row"];
type SessionOrigin = "app" | "api" | "mcp" | "extension";

const REQUEST_MAX = 1000;
const MAX_COUNT = 31;
const EVIDENCE_MAX = 12;
const LIST_MAX = 50;

export const DEFAULT_DRAFT_COUNT: Record<DraftKind, number> = {
  post: 3,
  thread: 1,
  hooks: 8,
  angles: 6,
  video_concept: 3,
  script: 1,
  image_concept: 4,
  calendar: 7,
};

const CALL_ORIGIN: Record<SessionOrigin, CallOrigin> = { app: "user", api: "api", mcp: "mcp", extension: "extension" };

const NEEDS_SOURCE = "Choose a research result or an idea to build on.";
const FAILED_NOTE = "We couldn't write these drafts just now. Please try again in a moment.";
const TOO_CLOSE_NOTE = "We couldn't write drafts different enough from the posts they are based on. Try asking for a different format or angle.";
const SOURCE_GONE_NOTE = "The research these drafts were based on is no longer available.";
const DELETED_NOTE = "These drafts were deleted before they were finished.";

const DraftSourceSchema = z.object({
  session_id: z.string().nullable().default(null),
  run_id: z.string().nullable().default(null),
  finding_id: z.string().nullable().default(null),
  request: z.string().default(""),
  count: z.number().int().min(1).max(MAX_COUNT).nullable().default(null),
  origin: z.enum(["app", "api", "mcp", "extension"]).default("app"),
});
type DraftSource = z.infer<typeof DraftSourceSchema>;

function providerConfigured(): boolean {
  return env.fakeProvider() || env.xaiApiKey() !== null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function utcDay(date: Date): number {
  return Math.floor(date.getTime() / 86_400_000);
}

/* ------------------------------------------------------------------------------------------------
 * Views
 * ---------------------------------------------------------------------------------------------- */

const DRAFT_COLUMNS = "id, session_id, kind, platform, title, status, content, created_at";
type DraftViewRow = Pick<DraftRow, "id" | "session_id" | "kind" | "platform" | "title" | "status" | "content" | "created_at">;

export function draftView(row: DraftViewRow): DraftView {
  const kind = DraftKindSchema.safeParse(row.kind);
  const platform = DraftPlatformSchema.safeParse(row.platform);
  const status = row.status === "ready" || row.status === "failed" ? row.status : "pending";
  const content = status === "ready" ? DraftContentSchema.safeParse(row.content) : null;
  return {
    id: row.id,
    sessionId: row.session_id,
    kind: kind.success ? kind.data : "post",
    platform: platform.success ? platform.data : null,
    title: row.title,
    status,
    content: content?.success ? content.data : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** Several drafts of this customer at once (for a conversation's view). */
export async function loadDraftViews(actor: Actor, ids: readonly string[]): Promise<Map<string, DraftView>> {
  const wanted = [...new Set(ids.filter(isUuid))];
  const out = new Map<string, DraftView>();
  if (wanted.length === 0) return out;
  const rows = unwrapRows(await actor.db.from("content_drafts").select(DRAFT_COLUMNS).eq("user_id", actor.userId).in("id", wanted), "load drafts");
  for (const row of rows) out.set(row.id, draftView(row));
  return out;
}

export async function getDraft(actor: Actor, draftId: string): Promise<DraftView | null> {
  if (!isUuid(draftId)) return null;
  const row = unwrap(await actor.db.from("content_drafts").select(DRAFT_COLUMNS).eq("id", draftId).eq("user_id", actor.userId).maybeSingle(), "load draft");
  return row ? draftView(row) : null;
}

type Cursor = { at: string; id: string };

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id]), "utf8").toString("base64url");
}

export function decodeCursor(raw: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (Array.isArray(parsed) && parsed.length === 2) {
      const [at, id] = parsed as unknown[];
      if (typeof at === "string" && /^\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}(?::?\d{2})?)?$/.test(at) && isUuid(id)) return { at, id };
    }
  } catch {
    // fall through
  }
  throw new ResearchError("invalid_input", "That page of results is no longer available. Please start again from the first page.");
}

export async function listDrafts(
  actor: Actor,
  opts: { limit?: number; cursor?: string | null; sessionId?: string } = {},
): Promise<{ items: DraftView[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 20), 1), LIST_MAX);
  if (opts.sessionId !== undefined && !isUuid(opts.sessionId)) return { items: [], nextCursor: null };
  let query = actor.db.from("content_drafts").select(DRAFT_COLUMNS).eq("user_id", actor.userId);
  if (opts.sessionId !== undefined) query = query.eq("session_id", opts.sessionId);
  if (opts.cursor) {
    const c = decodeCursor(opts.cursor);
    query = query.or(`created_at.lt."${c.at}",and(created_at.eq."${c.at}",id.lt.${c.id})`);
  }
  const rows = unwrapRows(await query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1), "list drafts");
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page.map(draftView), nextCursor: rows.length > limit && last ? encodeCursor({ at: last.created_at, id: last.id }) : null };
}

export async function deleteDraft(actor: Actor, draftId: string): Promise<boolean> {
  if (!isUuid(draftId)) return false;
  const rows = unwrapRows(await svc().from("content_drafts").delete().eq("id", draftId).eq("user_id", actor.userId).select("id, status"), "delete draft");
  if (rows.length === 0) return false;
  // A draft deleted while it was still being written would otherwise leave the conversation turn
  // that asked for it waiting for ever (and the conversation refusing new messages).
  if (rows[0].status === "pending") await releaseDraftMessages(actor.userId, draftId);
  return true;
}

async function releaseDraftMessages(userId: string, draftId: string): Promise<void> {
  const messages = unwrapRows(
    await svc().from("research_messages").select("id, data").eq("user_id", userId).eq("role", "assistant").eq("kind", "content").eq("status", "pending").eq("data->>draft_id", draftId),
    "load draft messages",
  );
  for (const message of messages) {
    unwrap(
      await svc().from("research_messages").update({ status: "failed", content: DELETED_NOTE }).eq("id", message.id).eq("user_id", userId).eq("status", "pending").select("id"),
      "close draft message",
    );
    const replyTo = replyToOf(message.data);
    if (replyTo) {
      unwrap(
        await svc().from("research_messages").update({ status: "complete" }).eq("id", replyTo).eq("user_id", userId).eq("status", "pending").select("id"),
        "complete draft request",
      );
    }
  }
}

function replyToOf(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const value = (data as Record<string, unknown>)["reply_to"];
  return typeof value === "string" && isUuid(value) ? value : null;
}

/* ------------------------------------------------------------------------------------------------
 * Asking for a draft
 * ---------------------------------------------------------------------------------------------- */

export type CreateDraftInput = {
  kind: DraftKind;
  platform?: DraftPlatform;
  /** What the customer wants, in their words (at most 1,000 characters). */
  request: string;
  count?: number;
  /** Build on this conversation's latest report… */
  sessionId?: string;
  /** …or on this finding. */
  findingId?: string;
  /** Where the request came from, for cost attribution of drafts made from a finding (a conversation's own origin wins). */
  origin?: "app" | "api" | "mcp" | "extension";
};

/**
 * Queue a draft. Needs evidence to stand on: a conversation of this customer with a report, or a
 * finding. Uses one unit of today's drafts allowance unless the caller already took it.
 */
export async function createDraft(actor: Actor, input: CreateDraftInput, opts: { allowanceTaken?: boolean; now?: Date } = {}): Promise<{ draftId: string }> {
  const kind = DraftKindSchema.safeParse(input.kind);
  if (!kind.success) throw new ResearchError("invalid_input", "Choose what to create: posts, a thread, hooks, angles, video concepts, a script, image concepts or a content calendar.");
  const platform = input.platform === undefined ? null : DraftPlatformSchema.safeParse(input.platform);
  if (platform && !platform.success) throw new ResearchError("invalid_input", "Choose a platform for the drafts.");
  const request = cleanText(input.request ?? "", REQUEST_MAX * 2);
  if (request.length > REQUEST_MAX) throw new ResearchError("invalid_input", "Please keep the request to 1,000 characters or fewer.");
  if (input.count !== undefined && (!Number.isInteger(input.count) || input.count < 1 || input.count > MAX_COUNT)) {
    throw new ResearchError("invalid_input", "Ask for between 1 and 31 items.");
  }
  if (!actor.emailVerified) throw new ResearchError("not_verified", "Please confirm your email address before creating drafts.");
  if (!providerConfigured()) throw new ResearchError("unavailable", "Drafting isn't available right now. Please try again later.");

  const source: DraftSource = { session_id: null, run_id: null, finding_id: null, request, count: input.count ?? null, origin: input.origin ?? "app" };
  if (input.sessionId !== undefined) {
    if (!isUuid(input.sessionId)) throw new ResearchError("not_found", "We couldn't find that conversation.");
    const session = unwrap(
      await actor.db.from("research_sessions").select("id, origin, context").eq("id", input.sessionId).eq("user_id", actor.userId).maybeSingle(),
      "load conversation",
    );
    if (!session) throw new ResearchError("not_found", "We couldn't find that conversation.");
    const lastRunId = lastRunOf(session.context);
    const report = lastRunId ? await ownReport(actor, lastRunId) : null;
    if (!report || report.evidence.length === 0) throw new ResearchError("invalid_input", NEEDS_SOURCE);
    source.session_id = session.id;
    source.run_id = lastRunId;
    source.origin = (["app", "api", "mcp", "extension"] as const).find((o) => o === session.origin) ?? "app";
  } else if (input.findingId !== undefined) {
    const finding = isUuid(input.findingId) ? await getFinding(input.findingId) : null;
    if (!finding || finding.body.evidence.length === 0) throw new ResearchError("invalid_input", NEEDS_SOURCE);
    source.finding_id = finding.id;
  } else {
    throw new ResearchError("invalid_input", NEEDS_SOURCE);
  }

  let took = false;
  if (!opts.allowanceTaken) {
    const allowance = await consumeAllowance(actor, "drafts");
    if (!allowance.allowed) throw new ResearchError("allowance_reached", allowance.message ?? "You have used today's drafts. They reset at midnight UTC.");
    took = true;
  }
  let draftId: string | null = null;
  try {
    draftId = unwrapOne(
      await svc()
        .from("content_drafts")
        .insert({
          user_id: actor.userId,
          session_id: source.session_id,
          kind: kind.data,
          platform: platform?.success ? platform.data : null,
          title: DRAFT_KIND_LABEL[kind.data],
          status: "pending",
          content: {},
          source,
        })
        .select("id")
        .single(),
      "create draft",
    ).id;
    await enqueue("content.generate", { draftId }, { priority: PRIORITY.interactive, userId: actor.userId, dedupeKey: `draft:${draftId}`, paid: true });
    return { draftId };
  } catch (err) {
    if (took) await refundQuietly(actor);
    if (draftId) await svc().from("content_drafts").delete().eq("id", draftId).eq("user_id", actor.userId);
    throw err;
  }
}

function lastRunOf(context: unknown): string | null {
  if (!context || typeof context !== "object" || Array.isArray(context)) return null;
  const value = (context as Record<string, unknown>)["last_run_id"];
  return typeof value === "string" && isUuid(value) ? value : null;
}

async function ownReport(actor: Actor, runId: string): Promise<Report | null> {
  const row = unwrap(await actor.db.from("research_runs").select("report").eq("id", runId).eq("user_id", actor.userId).maybeSingle(), "load report");
  const parsed = ReportSchema.safeParse(row?.report);
  return parsed.success ? parsed.data : null;
}

async function refundQuietly(actor: Actor): Promise<void> {
  try {
    await refundAllowance(actor, "drafts");
  } catch (err) {
    await logEvent("warn", "research.content", "A drafts allowance unit could not be returned", { code: err instanceof Error ? err.name : "error" });
  }
}

/* ------------------------------------------------------------------------------------------------
 * Writing the draft (job content.generate)
 * ---------------------------------------------------------------------------------------------- */

export type ContentSummary = { skipped: "not_found" | "not_pending" } | { status: "ready" | "failed"; items: number; regenerated: boolean; flagged: number };

type Material = { evidence: EvidenceItem[]; insights: string; brief: Brief | null; subject: string };

const ROLE_ORDER: Record<EvidenceItem["role"], number> = { example: 0, emerging: 1, discussion: 2 };

function reportDigest(report: Report): string {
  const lines = [`Headline: ${report.headline}`, `Answer: ${clip(report.answer, 700)}`];
  if (report.key_findings.length > 0) lines.push(`Key findings: ${report.key_findings.map((k) => k.title).join("; ")}`);
  if (report.patterns.length > 0) lines.push(`Patterns: ${report.patterns.map((p) => `${p.name} (${p.strength === "repeated" ? "seen across creators" : "single example"})`).join("; ")}`);
  if (report.opportunities.length > 0) lines.push(`Opportunities: ${report.opportunities.map((o) => `${o.title}: ${o.original_angle}`).join("; ")}`);
  if (report.audience.length > 0) lines.push(`Audience: ${report.audience.map((a) => a.insight).join("; ")}`);
  return clip(lines.join("\n"), 2500).replace(/…$/, "");
}

function findingDigest(finding: Finding): string {
  const lines = [`Idea: ${finding.title}`, finding.summary ? `Summary: ${finding.summary}` : ""];
  for (const [key, value] of Object.entries(finding.body)) {
    if (key === "evidence" || key === "kind") continue;
    if (typeof value === "string" && value.trim()) lines.push(`${key.replace(/_/g, " ")}: ${value}`);
    else if (Array.isArray(value) && value.every((v) => typeof v === "string")) lines.push(`${key.replace(/_/g, " ")}: ${value.join("; ")}`);
  }
  return lines.filter(Boolean).join("\n").slice(0, 2500);
}

async function loadMaterial(userId: string, source: DraftSource): Promise<Material | null> {
  if (source.run_id) {
    const row = unwrap(await svc().from("research_runs").select("report, brief").eq("id", source.run_id).eq("user_id", userId).maybeSingle(), "load draft research");
    const report = ReportSchema.safeParse(row?.report);
    if (!report.success) return null;
    const brief = BriefSchema.safeParse(row?.brief);
    const evidence = [...report.data.evidence]
      .filter((e) => e.classification !== "unqualified")
      .map((e, i) => ({ e, i }))
      .sort((a, b) => ROLE_ORDER[a.e.role] - ROLE_ORDER[b.e.role] || a.i - b.i)
      .map(({ e }) => e)
      .slice(0, EVIDENCE_MAX);
    if (evidence.length === 0) return null;
    return { evidence, insights: reportDigest(report.data), brief: brief.success ? brief.data : null, subject: brief.success ? brief.data.topic.name : report.data.headline };
  }
  if (source.finding_id) {
    const finding = await getFinding(source.finding_id);
    if (!finding || finding.body.evidence.length === 0) return null;
    // A Low reach post is never something to learn from, whatever a stored finding holds.
    const evidence = finding.body.evidence.filter((e) => e.classification !== "unqualified").slice(0, EVIDENCE_MAX);
    if (evidence.length === 0) return null;
    return { evidence, insights: findingDigest(finding), brief: null, subject: finding.topic?.name ?? finding.title };
  }
  return null;
}

/** Items as the writer returned them, made valid: known references only, non-empty bodies. */
function validItems(items: readonly DraftItem[], known: ReadonlySet<string>): DraftItem[] {
  const out: DraftItem[] = [];
  for (const item of items) {
    const body = stripUnknownRefs(item.body ?? "", known).trim();
    if (!body) continue;
    const evidence = [...new Set([...item.evidence.map((a) => a.trim().toUpperCase()), ...referencesIn(item.body)])].filter((a) => known.has(a)).slice(0, 12);
    const parsed = DraftItemSchema.safeParse({
      label: clip(item.label || "Option", 80),
      body,
      notes: item.notes ? stripUnknownRefs(item.notes, known).trim() || null : null,
      evidence,
    });
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

const FIRST_PERSON_RESULT =
  /\b(?:i|we|my|our|us)\b[^.!?\n]{0,80}?\b(?:grew|grow|got|gained|gain|made|earned|increased|doubled|tripled|hit|reached|saw|generated|landed|booked|added|went from|jumped|boosted|drove|cut|saved|won)\b[^.!?\n]*/gi;
const ANY_NUMBER = /(?<![\w.])\d[\d,]*(?:\.\d+)?/g;

/**
 * Numbers in first-person result claims ("we doubled sign-ups in 30 days", "I got 40 clients")
 * that the research does not support. Small counting numbers count here: a personal result is a
 * claim whatever its size.
 */
function inventedResults(text: string, support: FigureSupport): string[] {
  const out: string[] = [];
  for (const claim of text.matchAll(FIRST_PERSON_RESULT)) {
    const sentence = claim[0];
    const figures = findFigures(sentence);
    for (const f of figures) if (!isSupported(f, support)) out.push(f.raw);
    const covered = new Set(figures.map((f) => f.index));
    for (const m of sentence.matchAll(ANY_NUMBER)) {
      const index = m.index ?? 0;
      if ([...covered].some((c) => Math.abs(c - index) <= 1)) continue;
      const value = Number(m[0].replace(/,/g, ""));
      if (!Number.isFinite(value) || support.amounts.some((a) => a === value)) continue;
      out.push(m[0]);
    }
  }
  return out;
}

function checkNote(raws: readonly string[]): string {
  return `Check before posting: ${[...new Set(raws)].slice(0, 8).join(", ")} — these numbers do not come from the research.`;
}

/** Mark the conversation turn that asked for this draft as done (or failed). */
async function settleMessages(userId: string, draftId: string, status: "complete" | "failed", text: string, now: Date): Promise<void> {
  const messages = unwrapRows(
    await svc().from("research_messages").select("id, session_id, data").eq("user_id", userId).eq("role", "assistant").eq("kind", "content").eq("data->>draft_id", draftId),
    "load draft messages",
  );
  for (const message of messages) {
    unwrap(await svc().from("research_messages").update({ status, content: text }).eq("id", message.id).eq("user_id", userId).select("id"), "settle draft message");
    const replyTo = replyToOf(message.data);
    if (replyTo) {
      unwrap(
        await svc().from("research_messages").update({ status: "complete" }).eq("id", replyTo).eq("user_id", userId).eq("status", "pending").select("id"),
        "complete draft request",
      );
    }
    unwrap(
      await svc().from("research_sessions").update({ last_message_at: now.toISOString() }).eq("id", message.session_id).eq("user_id", userId).select("id"),
      "touch conversation",
    );
  }
}

async function failDraft(row: DraftRow, note: string, now: Date, opts: { refund: boolean }): Promise<ContentSummary> {
  const updated = unwrapRows(
    await svc().from("content_drafts").update({ status: "failed", content: { note } }).eq("id", row.id).eq("status", "pending").select("id"),
    "fail draft",
  );
  if (updated.length === 0) return { skipped: "not_pending" };
  if (opts.refund && utcDay(new Date(row.created_at)) === utcDay(now)) {
    const actor = await actorForUser(row.user_id);
    if (actor) await refundQuietly(actor);
  }
  await settleMessages(row.user_id, row.id, "failed", note, now);
  return { status: "failed", items: 0, regenerated: false, flagged: 0 };
}

/** Write the drafts of one queued request. Idempotent: a draft that is no longer pending is left alone. */
export async function runContent(draftId: string, ctx: JobContext, now: Date): Promise<ContentSummary> {
  if (!isUuid(draftId)) return { skipped: "not_found" };
  const row = unwrap(await svc().from("content_drafts").select("*").eq("id", draftId).maybeSingle(), "load draft");
  if (!row) return { skipped: "not_found" };
  if (row.status !== "pending") return { skipped: "not_pending" };

  try {
    return await writeDraft(row, ctx, now);
  } catch (err) {
    // Retried while attempts remain; after the last one (or an error no retry can fix) the draft is
    // closed as failed and the unit given back, so the conversation that asked for it moves on.
    if (isRetryable(err) && !ctx.isLastAttempt) throw err;
    const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "error";
    await logEvent("warn", "research.content", "A draft could not be written", { draftId, code }, code);
    const summary = await failDraft(row, FAILED_NOTE, now, { refund: true });
    if (!isRetryable(err)) throw err;
    return summary;
  }
}

async function writeDraft(row: DraftRow, ctx: JobContext, now: Date): Promise<ContentSummary> {
  const draftId = row.id;
  const actor = await actorForUser(row.user_id);
  if (!actor) return failDraft(row, SOURCE_GONE_NOTE, now, { refund: false });
  const source = DraftSourceSchema.safeParse(row.source);
  const material = source.success ? await loadMaterial(row.user_id, source.data) : null;
  if (!source.success || !material) return failDraft(row, SOURCE_GONE_NOTE, now, { refund: true });

  const kind = DraftKindSchema.catch("post").parse(row.kind);
  const platform = DraftPlatformSchema.catch("any").parse(row.platform ?? "any");
  const count = source.data.count ?? DEFAULT_DRAFT_COUNT[kind];
  const request = source.data.request.trim() || `Write ${DRAFT_KIND_LABEL[kind].toLowerCase()} for ${DRAFT_PLATFORM_LABEL[platform]} that build on this research.`;
  const call: CallContext = { origin: CALL_ORIGIN[source.data.origin], userId: row.user_id, runId: null, jobId: ctx.job.id, signal: ctx.signal };
  const base = {
    model: ctx.policy.models.writer,
    today: now.toISOString().slice(0, 10),
    request,
    kind,
    platform,
    brief: material.brief,
    insights: material.insights,
    evidence: material.evidence,
    focus: await loadFocus(row.user_id),
  };

  const first: ContentDraft = (await writeContent(call, { ...base, count, avoid: [] })).data;

  const known = new Set(material.evidence.map((e) => e.alias));
  const sources = material.evidence.map((e) => e.text);
  const original = (body: string) => checkOriginality(body, sources).original;
  let slots = validItems(first.items, known).slice(0, count);
  const rejected = slots.filter((s) => !original(s.body));
  let regenerated = false;
  if (rejected.length > 0) {
    let fresh: DraftItem[] = [];
    try {
      const second = await writeContent(call, { ...base, count: rejected.length, avoid: rejected.map((s) => s.body) });
      fresh = validItems(second.data.items, known).filter((i) => original(i.body));
    } catch (err) {
      const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "error";
      await logEvent("info", "research.content", "A draft's regeneration did not complete", { draftId, code }, code);
    }
    regenerated = true;
    let next = 0;
    slots = slots.flatMap((slot) => {
      if (original(slot.body)) return [slot];
      const replacement = fresh[next++];
      return replacement ? [{ ...replacement, label: slot.label }] : [];
    });
  }
  if (slots.length === 0) return failDraft(row, TOO_CLOSE_NOTE, now, { refund: true });

  // Figures and invented results: flagged for the customer, never presented as fact.
  const support = supportFromEvidence(material.evidence);
  addTextSupport(support, source.data.request);
  let flagged = 0;
  const items = slots.map((slot) => {
    const raws = [...checkFigures(`${slot.label}\n${slot.body}\n${slot.notes ?? ""}`, support).unsupported.map((f) => f.raw), ...inventedResults(slot.body, support)];
    if (raws.length === 0) return slot;
    flagged++;
    const note = checkNote(raws);
    return { ...slot, notes: slot.notes ? `${slot.notes}\n${note}` : note };
  });

  const referenced = new Set(items.flatMap((i) => i.evidence));
  const evidence = referenced.size > 0 ? material.evidence.filter((e) => referenced.has(e.alias)) : material.evidence;
  const rationale = removeUnsupported(stripUnknownRefs(first.rationale ?? "", known), support).text.trim() || CODE_SENTENCE.rationale;
  const proposed = oneLine(first.title ?? "");
  const title = clip(proposed && checkFigures(proposed, support).ok ? proposed : `${DRAFT_KIND_LABEL[kind]} on ${material.subject}`, 120);
  const content = DraftContentSchema.parse({ items, rationale, evidence });

  const saved = unwrapRows(
    await svc().from("content_drafts").update({ status: "ready", title, content: JSON.parse(JSON.stringify(content)) }).eq("id", row.id).eq("status", "pending").select("id"),
    "save draft",
  );
  if (saved.length === 0) return { skipped: "not_pending" };
  await settleMessages(row.user_id, row.id, "complete", title, now);
  return { status: "ready", items: items.length, regenerated, flagged };
}
