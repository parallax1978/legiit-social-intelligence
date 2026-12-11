import "server-only";
import type { FindingDraft } from "@/lib/feed/store";
import { FindingBodySchema } from "@/lib/feed/types";
import { toEvidenceItems, type EvidenceRow } from "@/lib/research/evidence";
import type { EvidenceItem } from "@/lib/research/types";
import { svc, unwrapRows } from "@/lib/supabase/service";
import {
  assembleDraft,
  callLens,
  currentFindings,
  emptyOutcome,
  guardSummary,
  guardText,
  guardTitle,
  isProven,
  loadLensEvidence,
  makeGuard,
  retargetReference,
  selectStandouts,
  standoutLevel,
  standoutsGate,
  titlesContext,
  type LensContext,
  type LensOutcome,
} from "./shared";

/**
 * Standout Scout: one finding per proven post of the last week — the strongest first, at most two
 * per creator and six per pass, chosen by code before the model is asked anything. The model only
 * writes a title and a takeaway. A post that already has a standout keeps its wording and costs
 * nothing: only new posts go to the model. A post whose standout the operator hid is left out
 * altogether (it would stay hidden anyway), so it neither costs a call nor takes another post's slot.
 */

type Wording = { title: string; takeaway: string };
type Stored = { hidden: boolean; wording: Wording | null };

/** The alias stored standouts use for their single post. */
const OWN_ALIAS = "P1";
const KEY_CHUNK = 100;

function postKey(postId: string): string {
  return `post:${postId}`;
}

/** Every standout already stored for these posts (whatever its state), by library post id. */
async function storedStandouts(topicId: string, postIds: readonly string[]): Promise<Map<string, Stored>> {
  const out = new Map<string, Stored>();
  const keys = [...new Set(postIds)].map(postKey);
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const rows = unwrapRows(
      await svc().from("findings").select("novelty_key, status, title, body").eq("kind", "standout_post").eq("topic_id", topicId).in("novelty_key", keys.slice(i, i + KEY_CHUNK)),
      "load stored standouts",
    );
    for (const row of rows) {
      const body = FindingBodySchema.safeParse(row.body);
      const wording = body.success && body.data.kind === "standout_post" && row.title.trim() !== "" ? { title: row.title, takeaway: body.data.takeaway } : null;
      out.set(row.novelty_key.slice("post:".length), { hidden: row.status === "hidden", wording });
    }
  }
  return out;
}

/**
 * `sourceAlias` is the alias the wording was written against (the post's alias in the model call,
 * or P1 for stored wording); it becomes P1, the post's alias in the finding, and references to any
 * other post are removed.
 */
function draftFor(ctx: LensContext, item: EvidenceItem, wording: Wording, sourceAlias: string): FindingDraft | null {
  const evidence = [{ ...item, alias: OWN_ALIAS }];
  const guard = makeGuard(evidence, ctx.topic);
  const title = guardTitle(wording.title, guard, { keepHandles: true });
  const takeaway = guardText(retargetReference(wording.takeaway, sourceAlias, OWN_ALIAS), guard);
  // The summary is the qualification engine's own sentence about the post's performance.
  const summary = guardSummary(item.performance, guard);
  return assembleDraft({
    kind: "standout_post",
    lens: "standouts",
    topicId: ctx.topic.id,
    runId: ctx.runId,
    now: ctx.now,
    title,
    summary,
    body: { kind: "standout_post", takeaway, evidence },
    level: standoutLevel(item),
    noveltyKey: postKey(item.post_id),
  });
}

export async function analyse(ctx: LensContext): Promise<LensOutcome> {
  const rows = await loadLensEvidence(ctx, "standouts");
  const proven = rows.filter(isProven);
  const stored = proven.length > 0 ? await storedStandouts(ctx.topic.id, proven.map((row) => row.post.id)) : new Map<string, Stored>();
  const chosen = selectStandouts(proven.filter((row) => !stored.get(row.post.id)?.hidden));
  const gate = standoutsGate(chosen);
  if (!gate.ok) return emptyOutcome(rows.length, gate.note);

  const fresh: EvidenceRow[] = chosen.filter((row) => !stored.get(row.post.id)?.wording);
  const items = toEvidenceItems(chosen);
  const byPost = new Map(items.map((item) => [item.post_id, item]));

  const drafts: FindingDraft[] = [];
  let costUsd = 0;

  // Posts already standing as findings: confirmed with their stored wording, no model call.
  for (const row of chosen) {
    const wording = stored.get(row.post.id)?.wording;
    const item = byPost.get(row.post.id);
    if (!wording || !item) continue;
    const draft = draftFor(ctx, item, wording, OWN_ALIAS);
    if (draft) drafts.push(draft);
  }

  if (fresh.length > 0) {
    const freshItems = toEvidenceItems(fresh);
    const current = await currentFindings(ctx, ["standout_post"], 100);
    const { draft, costUsd: cost } = await callLens(ctx, "standouts", freshItems, {
      context: titlesContext(current.map((f) => f.title)),
      max: freshItems.length,
    });
    costUsd += cost;
    if (draft.lens === "standouts") {
      const byAlias = new Map(freshItems.map((item) => [item.alias, item]));
      const done = new Set<string>();
      for (const entry of draft.items) {
        const item = byAlias.get(entry.alias);
        if (!item || done.has(item.post_id)) continue;
        done.add(item.post_id);
        const built = draftFor(ctx, item, { title: entry.title, takeaway: entry.takeaway }, item.alias);
        if (built) drafts.push(built);
      }
    }
  }

  const skipped = chosen.length - drafts.length;
  return {
    drafts,
    evidenceCount: rows.length,
    costUsd,
    note: skipped > 0 ? `${skipped} proven ${skipped === 1 ? "post was" : "posts were"} left without a usable write-up.` : null,
  };
}
