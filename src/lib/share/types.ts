/**
 * Shared snapshots: what a public share link shows, and nothing else.
 *
 * Sharing is the one place where something private becomes public, so a snapshot is built by
 * ALLOW-LIST: every field is copied by name from the finished source, and the result is checked
 * against a strict schema before it is stored. A snapshot never carries the customer's question,
 * conversation, follow-ups, research brief, business focus, progress, strategy, cost, name, email,
 * or any session, run, request or account id.
 *
 * The same rules apply when a snapshot is read back: posts that were taken out of the library
 * after sharing (quarantined or removed on request) are withdrawn from the evidence, and any
 * reference marker pointing at them ("[P3]") is stripped from the text (`withdrawEvidence`).
 *
 * Pure: no I/O, safe to import anywhere (including client components).
 */
import { z } from "zod";
import { CreatorStatsSchema, CreatorReportSchema, type CreatorAssessment, type CreatorReport } from "@/lib/creators/types";
import {
  DRAFT_KIND_LABEL,
  DRAFT_PLATFORM_LABEL,
  DraftKindSchema,
  DraftPlatformSchema,
  EvidenceItemSchema,
  ReportSchema,
  type DraftContent,
  type DraftKind,
  type DraftPlatform,
  type EvidenceItem,
  type Report,
} from "@/lib/research/types";

/* ------------------------------------------------------------------------------------------------
 * Links
 * ---------------------------------------------------------------------------------------------- */

export const SHARE_KINDS = ["research", "creator_report", "draft"] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

/** Public page of a shared snapshot (`src/app/r/[token]`). */
export const SHARE_PATH = "/r";

/** Active (not revoked) share links one customer may have at the same time. */
export const MAX_ACTIVE_SHARES = 50;

/** Random bytes behind a token: 24 bytes = 32 URL-safe characters (192 bits). */
export const SHARE_TOKEN_BYTES = 24;

/** Shape of a share token. Checked before any lookup, so junk never reaches the database. */
export const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

export function isShareToken(value: unknown): value is string {
  return typeof value === "string" && SHARE_TOKEN_PATTERN.test(value);
}

/** The public address of a share link. `siteUrl` has no trailing slash (`env.siteUrl()`). */
export function shareUrl(siteUrl: string, token: string): string {
  return `${siteUrl.replace(/\/+$/, "")}${SHARE_PATH}/${token}`;
}

/** What a customer shares: one finished piece of their own work. */
export type ShareSource = { kind: "research"; runId: string } | { kind: "creator_report"; reportId: string } | { kind: "draft"; draftId: string };

/* ------------------------------------------------------------------------------------------------
 * Snapshot schemas
 * ---------------------------------------------------------------------------------------------- */

export const SNAPSHOT_VERSION = 1;

const refs = z.array(z.string().regex(/^P\d{1,3}$/)).max(12);

/** The parts of a research report a visitor may see. Suggested follow-up questions are left out. */
export const SharedReportSchema = ReportSchema.pick({
  headline: true,
  answer: true,
  confidence: true,
  key_findings: true,
  patterns: true,
  trends: true,
  audience: true,
  debates: true,
  opportunities: true,
  creators: true,
  limitations: true,
  evidence: true,
  window: true,
  generated_at: true,
});
export type SharedReport = z.infer<typeof SharedReportSchema>;

export const SharedDraftItemSchema = z.object({
  label: z.string().max(80),
  body: z.string(),
  notes: z.string().nullable(),
  /** Which evidence below informed this item. */
  evidence: refs,
});
export type SharedDraftItem = z.infer<typeof SharedDraftItemSchema>;

/** Generated content as shared: never the request that produced it. */
export const SharedDraftSchema = z.object({
  kind: DraftKindSchema,
  platform: DraftPlatformSchema.nullable(),
  items: z.array(SharedDraftItemSchema).min(1).max(31),
  rationale: z.string(),
  evidence: z.array(EvidenceItemSchema),
});
export type SharedDraft = z.infer<typeof SharedDraftSchema>;

const title = z.string().min(1).max(200);

export const ResearchSnapshotSchema = z.strictObject({
  version: z.literal(SNAPSHOT_VERSION),
  kind: z.literal("research"),
  title,
  report: SharedReportSchema,
  shared_at: z.string(),
});
export type ResearchSnapshot = z.infer<typeof ResearchSnapshotSchema>;

export const CreatorReportSnapshotSchema = z.strictObject({
  version: z.literal(SNAPSHOT_VERSION),
  kind: z.literal("creator_report"),
  title,
  report: CreatorReportSchema,
  shared_at: z.string(),
});
export type CreatorReportSnapshot = z.infer<typeof CreatorReportSnapshotSchema>;

export const DraftSnapshotSchema = z.strictObject({
  version: z.literal(SNAPSHOT_VERSION),
  kind: z.literal("draft"),
  title,
  draft: SharedDraftSchema,
  shared_at: z.string(),
});
export type DraftSnapshot = z.infer<typeof DraftSnapshotSchema>;

export const ShareSnapshotSchema = z.discriminatedUnion("kind", [ResearchSnapshotSchema, CreatorReportSnapshotSchema, DraftSnapshotSchema]);
export type ShareSnapshot = z.infer<typeof ShareSnapshotSchema>;

/** A stored snapshot, or null when it does not (or no longer) match the schema. */
export function parseSnapshot(value: unknown): ShareSnapshot | null {
  const parsed = ShareSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/* ------------------------------------------------------------------------------------------------
 * Views
 * ---------------------------------------------------------------------------------------------- */

/** A share link as its owner sees it in their list. */
export type ShareListItem = {
  token: string;
  url: string;
  kind: ShareKind;
  title: string;
  /** What was shared (the customer's own item), when it still exists. */
  source: ShareSource | null;
  createdAt: string;
  viewCount: number;
  revoked: boolean;
  revokedAt: string | null;
};

/** What a visitor of a share link receives. */
export type SharedView = {
  kind: ShareKind;
  title: string;
  /** When the snapshot was frozen (ISO 8601). */
  sharedAt: string;
  /** The frozen snapshot, minus any post that has left the library since it was shared. */
  snapshot: ShareSnapshot;
  /** How many posts were withdrawn from the evidence since sharing (0 when none). */
  withdrawn: number;
};

/* ------------------------------------------------------------------------------------------------
 * Allow-list copies
 * ---------------------------------------------------------------------------------------------- */

function copyRefs(list: readonly string[]): string[] {
  return list.map((r) => r);
}

/** One frozen post, copied field by field. */
export function copyEvidenceItem(e: EvidenceItem): EvidenceItem {
  return {
    alias: e.alias,
    post_id: e.post_id,
    platform: e.platform,
    platform_post_id: e.platform_post_id,
    url: e.url,
    handle: e.handle,
    display_name: e.display_name,
    followers: e.followers,
    text: e.text,
    post_type: e.post_type,
    media_type: e.media_type,
    posted_at: e.posted_at,
    observed_at: e.observed_at,
    metrics: {
      views: e.metrics.views,
      likes: e.metrics.likes,
      replies: e.metrics.replies,
      reposts: e.metrics.reposts,
      quotes: e.metrics.quotes,
      bookmarks: e.metrics.bookmarks,
    },
    classification: e.classification,
    score: e.score,
    performance: e.performance,
    facts: {
      age_hours: e.facts.age_hours,
      engagement_rate: e.facts.engagement_rate,
      follower_reach: e.facts.follower_reach,
      baseline_median_views: e.facts.baseline_median_views,
      baseline_sample: e.facts.baseline_sample,
      baseline_reliability: e.facts.baseline_reliability,
      outlier_ratio: e.facts.outlier_ratio,
      niche_percentile: e.facts.niche_percentile,
      observed_velocity: e.facts.observed_velocity,
      observation_count: e.facts.observation_count,
    },
    flags: {
      typical_for_account: e.flags.typical_for_account,
      large_account_unverified: e.flags.large_account_unverified,
      still_growing: e.flags.still_growing,
      exceptional: e.flags.exceptional,
      small_account: e.flags.small_account,
      views_unavailable: e.flags.views_unavailable,
      weak_engagement: e.flags.weak_engagement,
    },
    relevance: e.relevance,
    role: e.role,
    analysis: e.analysis ? { hook: e.analysis.hook, hook_type: e.analysis.hook_type, format: e.analysis.format, angle: e.analysis.angle } : null,
    evidence_kind: e.evidence_kind,
  };
}

/** The shareable part of a research report, copied field by field (no follow-up suggestions). */
export function copySharedReport(r: Report | SharedReport): SharedReport {
  return {
    headline: r.headline,
    answer: r.answer,
    confidence: r.confidence,
    key_findings: r.key_findings.map((f) => ({ title: f.title, detail: f.detail, evidence: copyRefs(f.evidence) })),
    patterns: r.patterns.map((p) => ({
      name: p.name,
      kind: p.kind,
      observed: p.observed,
      interpretation: p.interpretation,
      evidence: copyRefs(p.evidence),
      independent_creators: p.independent_creators,
      strength: p.strength,
    })),
    trends: r.trends.map((t) => ({
      name: t.name,
      status: t.status,
      description: t.description,
      basis: t.basis,
      evidence: copyRefs(t.evidence),
      independent_creators: t.independent_creators,
    })),
    audience: r.audience.map((a) => ({ insight: a.insight, kind: a.kind, evidence: copyRefs(a.evidence) })),
    debates: r.debates.map((d) => ({ topic: d.topic, positions: d.positions.map((p) => p), evidence: copyRefs(d.evidence) })),
    opportunities: r.opportunities.map((o) => ({
      title: o.title,
      topic: o.topic,
      hook: o.hook,
      format: o.format,
      audience: o.audience,
      why: o.why,
      original_angle: o.original_angle,
      evidence: copyRefs(o.evidence),
    })),
    creators: r.creators.map((c) => ({ handle: c.handle, why: c.why, evidence: copyRefs(c.evidence) })),
    limitations: r.limitations.map((l) => l),
    evidence: r.evidence.map(copyEvidenceItem),
    window: { from: r.window.from, to: r.window.to },
    generated_at: r.generated_at,
  };
}

function copyAssessment(a: CreatorAssessment): CreatorAssessment {
  return {
    headline: a.headline,
    summary: a.summary,
    what_works: a.what_works.map((w) => ({ observation: w.observation, evidence: copyRefs(w.evidence) })),
    strengths: a.strengths.map((s) => ({ point: s.point, evidence: copyRefs(s.evidence) })),
    improvements: a.improvements.map((i) => ({ point: i.point, evidence: copyRefs(i.evidence) })),
    themes: a.themes.map((t) => t),
    recommendations: a.recommendations.map((r) => r),
  };
}

/** A stored creator report, copied field by field. Reports never say who asked for them. */
export function copyCreatorReport(r: CreatorReport): CreatorReport {
  return {
    version: r.version,
    handle: r.handle,
    profile: {
      handle: r.profile.handle,
      display_name: r.profile.display_name,
      bio: r.profile.bio,
      followers: r.profile.followers,
      following: r.profile.following,
      followers_observed_at: r.profile.followers_observed_at,
      url: r.profile.url,
    },
    grade: r.grade,
    score: r.score,
    grade_reason: r.grade_reason,
    dimensions: r.dimensions.map((d) => ({
      key: d.key,
      label: d.label,
      weight: d.weight,
      measured: d.measured,
      value: d.value,
      score: d.score,
      explanation: d.explanation,
    })),
    // Measured statistics only: the schema itself is the allow-list (unknown keys are dropped).
    stats: CreatorStatsSchema.parse(r.stats),
    top_posts: r.top_posts.map(copyEvidenceItem),
    assessment: r.assessment ? copyAssessment(r.assessment) : null,
    limitations: r.limitations.map((l) => l),
    observed_at: r.observed_at,
    generated_at: r.generated_at,
  };
}

function copySharedDraft(d: SharedDraft): SharedDraft {
  return {
    kind: d.kind,
    platform: d.platform,
    items: d.items.map((i) => ({ label: i.label, body: i.body, notes: i.notes, evidence: copyRefs(i.evidence) })),
    rationale: d.rationale,
    evidence: d.evidence.map(copyEvidenceItem),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Builders (the finished source in, a validated snapshot out)
 * ---------------------------------------------------------------------------------------------- */

/** Thrown when a source cannot be turned into a valid snapshot. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotError";
  }
}

/** Run an allow-list copy; a source too malformed to copy is refused like an invalid one. */
function copied<T>(copy: () => T, what: string): T {
  try {
    return copy();
  } catch (err) {
    if (err instanceof SnapshotError) throw err;
    throw new SnapshotError(`${what}: the source is not shaped as expected`);
  }
}

function validated<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join(".") || "(root)";
    throw new SnapshotError(`${what}: the snapshot does not validate at ${where}`);
  }
  return parsed.data;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * A finished research report as a visitor sees it. Only the report is read from `source`;
 * everything else on a run (question, brief, progress, strategy, cost, ids) is ignored.
 */
export function buildResearchSnapshot(source: { report: Report }, sharedAt: Date): ResearchSnapshot {
  const report = copied(() => copySharedReport(source.report), "research snapshot");
  return validated(
    ResearchSnapshotSchema,
    { version: SNAPSHOT_VERSION, kind: "research", title: clip(report.headline, 200) || "Research report", report, shared_at: sharedAt.toISOString() },
    "research snapshot",
  );
}

/** A complete creator report as a visitor sees it, titled "@handle". Never who requested it. */
export function buildCreatorReportSnapshot(source: { report: CreatorReport }, sharedAt: Date): CreatorReportSnapshot {
  const report = copied(() => copyCreatorReport(source.report), "creator report snapshot");
  return validated(
    CreatorReportSnapshotSchema,
    { version: SNAPSHOT_VERSION, kind: "creator_report", title: `@${report.handle.replace(/^@+/, "")}`, report, shared_at: sharedAt.toISOString() },
    "creator report snapshot",
  );
}

/**
 * The title of shared content, written by code from its kind and platform (for example
 * "Thread for LinkedIn"). The stored draft title is not used: it may repeat the request.
 */
export function draftShareTitle(kind: DraftKind, platform: DraftPlatform | null): string {
  const label = DRAFT_KIND_LABEL[kind];
  return platform && platform !== "any" ? `${label} for ${DRAFT_PLATFORM_LABEL[platform]}` : label;
}

/** Ready generated content as a visitor sees it. The request text and its source are never read. */
export function buildDraftSnapshot(source: { kind: DraftKind; platform: DraftPlatform | null; content: DraftContent }, sharedAt: Date): DraftSnapshot {
  const draft: SharedDraft = copied(
    () => ({
      kind: source.kind,
      platform: source.platform,
      items: source.content.items.map((i) => ({ label: i.label, body: i.body, notes: i.notes, evidence: copyRefs(i.evidence) })),
      rationale: source.content.rationale,
      evidence: source.content.evidence.map(copyEvidenceItem),
    }),
    "draft snapshot",
  );
  return validated(
    DraftSnapshotSchema,
    { version: SNAPSHOT_VERSION, kind: "draft", title: draftShareTitle(source.kind, source.platform), draft, shared_at: sharedAt.toISOString() },
    "draft snapshot",
  );
}

/* ------------------------------------------------------------------------------------------------
 * Withdrawing evidence that left the library after sharing
 * ---------------------------------------------------------------------------------------------- */

function normalAlias(raw: string): string | null {
  const m = /^P(\d{1,3})$/.exec(raw.trim());
  return m ? `P${Number(m[1])}` : null;
}

const SEPARATOR = /\s*(?:,|;|&|\band\b)\s*/;
const MARKER_GROUP = /([ \t]*)([[(])\s*(P\d{1,3}(?:\s*(?:,|;|&|\band\b)\s*P\d{1,3})*)\s*([\])])/g;

/**
 * Remove references to withdrawn posts from a text: "[P2]" and "(P2)" disappear, "[P1, P2]"
 * becomes "[P1]", and a bare "P2" is dropped. Text without such references is returned unchanged.
 */
export function stripMarkers(text: string, removed: ReadonlySet<string>): string {
  if (removed.size === 0 || text === "") return text;
  let changed = false;
  let out = text.replace(MARKER_GROUP, (match: string, lead: string, open: string, inner: string, close: string) => {
    const aliases = inner.split(SEPARATOR).filter((a) => a !== "");
    const kept = aliases.filter((a) => {
      const n = normalAlias(a);
      return n === null || !removed.has(n);
    });
    if (kept.length === aliases.length) return match;
    changed = true;
    return kept.length === 0 ? "" : `${lead}${open}${kept.join(", ")}${close}`;
  });
  out = out.replace(/\bP(\d{1,3})\b/g, (match: string, n: string) => {
    if (!removed.has(`P${Number(n)}`)) return match;
    changed = true;
    return "";
  });
  if (!changed) return text;
  return out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function keepRefs(list: readonly string[], removed: ReadonlySet<string>): string[] {
  return list.filter((r) => {
    const n = normalAlias(r);
    return n === null || !removed.has(n);
  });
}

/** What has left the library since a snapshot was frozen. */
export type Withdrawn = {
  /** Library ids (posts.id) of posts that are no longer shown anywhere. */
  postIds: ReadonlySet<string>;
  /** Lower-case handles of creators that were removed or set aside. */
  handles: ReadonlySet<string>;
};

function isWithdrawn(e: EvidenceItem, gone: Withdrawn): boolean {
  return gone.postIds.has(e.post_id) || gone.handles.has(e.handle.replace(/^@+/, "").toLowerCase());
}

function splitEvidence(list: readonly EvidenceItem[], gone: Withdrawn): { kept: EvidenceItem[]; removed: Set<string> } {
  const kept: EvidenceItem[] = [];
  const removed = new Set<string>();
  for (const e of list) {
    if (isWithdrawn(e, gone)) {
      const n = normalAlias(e.alias);
      if (n) removed.add(n);
    } else kept.push(e);
  }
  // An alias still carried by a kept item (should not happen: aliases are unique) stays referenced.
  for (const e of kept) {
    const n = normalAlias(e.alias);
    if (n) removed.delete(n);
  }
  return { kept, removed };
}

function withdrawFromReport(report: SharedReport, gone: Withdrawn): { report: SharedReport; count: number; removed: ReadonlySet<string> } {
  const { kept, removed } = splitEvidence(report.evidence, gone);
  const count = report.evidence.length - kept.length;
  const removedCreator = (handle: string) => gone.handles.has(handle.replace(/^@+/, "").toLowerCase());
  if (count === 0 && !report.creators.some((c) => removedCreator(c.handle))) return { report, count: 0, removed };
  const s = (text: string) => stripMarkers(text, removed);
  const r = (list: readonly string[]) => keepRefs(list, removed);
  return {
    count,
    removed,
    report: {
      headline: s(report.headline) || "Research report",
      // The answer must not be empty (ReportSchema); one that was nothing but references says so.
      answer: s(report.answer) || "The posts this answer was based on are no longer available.",
      confidence: report.confidence,
      key_findings: report.key_findings.map((f) => ({ title: s(f.title), detail: s(f.detail), evidence: r(f.evidence) })),
      patterns: report.patterns.map((p) => ({ ...copyPattern(p), observed: s(p.observed), interpretation: s(p.interpretation), evidence: r(p.evidence) })),
      trends: report.trends.map((t) => ({ ...copyTrend(t), description: s(t.description), basis: s(t.basis), evidence: r(t.evidence) })),
      audience: report.audience.map((a) => ({ insight: s(a.insight), kind: a.kind, evidence: r(a.evidence) })),
      debates: report.debates.map((d) => ({ topic: s(d.topic), positions: d.positions.map(s), evidence: r(d.evidence) })),
      opportunities: report.opportunities.map((o) => ({
        title: s(o.title),
        topic: s(o.topic),
        hook: s(o.hook),
        format: s(o.format),
        audience: s(o.audience),
        why: s(o.why),
        original_angle: s(o.original_angle),
        evidence: r(o.evidence),
      })),
      // A creator who was taken out of the library is not named on a public page any more.
      creators: report.creators.filter((c) => !removedCreator(c.handle)).map((c) => ({ handle: c.handle, why: s(c.why), evidence: r(c.evidence) })),
      limitations: report.limitations.map(s),
      evidence: kept,
      window: report.window,
      generated_at: report.generated_at,
    },
  };
}

function copyPattern(p: SharedReport["patterns"][number]): SharedReport["patterns"][number] {
  return {
    name: p.name,
    kind: p.kind,
    observed: p.observed,
    interpretation: p.interpretation,
    evidence: copyRefs(p.evidence),
    independent_creators: p.independent_creators,
    strength: p.strength,
  };
}

function copyTrend(t: SharedReport["trends"][number]): SharedReport["trends"][number] {
  return {
    name: t.name,
    status: t.status,
    description: t.description,
    basis: t.basis,
    evidence: copyRefs(t.evidence),
    independent_creators: t.independent_creators,
  };
}

function withdrawFromCreatorReport(report: CreatorReport, gone: Withdrawn): { report: CreatorReport; count: number } {
  const { kept, removed } = splitEvidence(report.top_posts, gone);
  const count = report.top_posts.length - kept.length;
  if (count === 0) return { report, count: 0 };
  const s = (text: string) => stripMarkers(text, removed);
  const r = (list: readonly string[]) => keepRefs(list, removed);
  const a = report.assessment;
  return {
    count,
    report: {
      ...copyCreatorReport(report),
      top_posts: kept,
      // CreatorAssessmentSchema: "what works" and strengths are claims that must cite at least one
      // post, and no entry may be empty. A claim whose every post was withdrawn has nothing left to
      // stand on, so it is dropped (unlike research text, whose items may carry no references).
      assessment: a
        ? {
            headline: s(a.headline),
            summary: s(a.summary),
            what_works: a.what_works.map((w) => ({ observation: s(w.observation), evidence: r(w.evidence) })).filter((w) => w.observation !== "" && w.evidence.length > 0),
            strengths: a.strengths.map((x) => ({ point: s(x.point), evidence: r(x.evidence) })).filter((x) => x.point !== "" && x.evidence.length > 0),
            improvements: a.improvements.map((x) => ({ point: s(x.point), evidence: r(x.evidence) })).filter((x) => x.point !== ""),
            themes: a.themes.map(s).filter((t) => t !== ""),
            recommendations: a.recommendations.map(s).filter((t) => t !== ""),
          }
        : null,
    },
  };
}

function withdrawFromDraft(draft: SharedDraft, gone: Withdrawn): { draft: SharedDraft; count: number } {
  const { kept, removed } = splitEvidence(draft.evidence, gone);
  const count = draft.evidence.length - kept.length;
  if (count === 0) return { draft, count: 0 };
  const s = (text: string) => stripMarkers(text, removed);
  const copy = copySharedDraft(draft);
  return {
    count,
    draft: {
      ...copy,
      items: copy.items.map((i) => ({ label: i.label, body: s(i.body), notes: i.notes === null ? null : s(i.notes) || null, evidence: keepRefs(i.evidence, removed) })),
      rationale: s(copy.rationale),
      evidence: kept,
    },
  };
}

/**
 * The snapshot minus every post that has left the library since it was frozen. Text that rested
 * on a withdrawn post is kept, with its dangling reference markers removed.
 */
export function withdrawEvidence(snapshot: ShareSnapshot, gone: Withdrawn): { snapshot: ShareSnapshot; withdrawn: number } {
  if (gone.postIds.size === 0 && gone.handles.size === 0) return { snapshot, withdrawn: 0 };
  switch (snapshot.kind) {
    case "research": {
      const { report, count, removed } = withdrawFromReport(snapshot.report, gone);
      // The title is the headline as shared: it loses the same references as the headline.
      return { snapshot: { ...snapshot, title: stripMarkers(snapshot.title, removed) || "Research report", report }, withdrawn: count };
    }
    case "creator_report": {
      const { report, count } = withdrawFromCreatorReport(snapshot.report, gone);
      return { snapshot: { ...snapshot, report }, withdrawn: count };
    }
    case "draft": {
      const { draft, count } = withdrawFromDraft(snapshot.draft, gone);
      return { snapshot: { ...snapshot, draft }, withdrawn: count };
    }
  }
}

/** Every evidence item a snapshot shows (for checking which posts are still in the library). */
export function snapshotEvidence(snapshot: ShareSnapshot): EvidenceItem[] {
  switch (snapshot.kind) {
    case "research":
      return snapshot.report.evidence;
    case "creator_report":
      return snapshot.report.top_posts;
    case "draft":
      return snapshot.draft.evidence;
  }
}

/** Every creator handle a snapshot names outside its evidence (lower case, without "@"). */
export function snapshotHandles(snapshot: ShareSnapshot): string[] {
  const handles = new Set<string>();
  const add = (h: string) => {
    const clean = h.replace(/^@+/, "").toLowerCase();
    if (/^[a-z0-9_]{1,15}$/.test(clean)) handles.add(clean);
  };
  for (const e of snapshotEvidence(snapshot)) add(e.handle);
  if (snapshot.kind === "research") for (const c of snapshot.report.creators) add(c.handle);
  if (snapshot.kind === "creator_report") add(snapshot.report.handle);
  return [...handles];
}
