import "server-only";
import { cleanTopicName, identifyingReference, uniqueIds } from "@/lib/corpus";
import { RetryableError } from "@/lib/errors";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import type { AgentTickContext, AgentTickResult } from "./index";

/**
 * Topic Explorer: promotes candidate topics to active, so the library widens on its own without
 * anyone maintaining a list. No provider calls and no new topics: it only decides which of the
 * candidates that customers and sweeps have surfaced are worth researching.
 *
 * Order: candidates a customer follows (always, outside the budget) → candidates customers
 * researched in the last 14 days → discovered candidates linked by active topics, ordered by how
 * many different topics link to them and by those topics' demand. The last two share the daily
 * budget `discovery.maxNewTopicsPerDay`, counted in intel.settings "explorer_day".
 */

const DAY_MS = 86_400_000;
const RESEARCHED_WINDOW_DAYS = 14;
const MAX_ROWS = 500;
/** A discovered topic starts with this share of its strongest parent's demand. */
export const INHERITED_DEMAND_SHARE = 0.3;
export const EXPLORER_BUDGET_KEY = "explorer_day";

/* ------------------------------------------------------------------------------------------------
 * Settings rows changed with a compare-and-set (shared with housekeeping)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Change one intel.settings row safely when two ticks overlap: read it, compute the next value,
 * and write only if nobody wrote in between (compare-and-set on updated_at, which every write
 * moves strictly forward). `change` returns the next value, or null to leave the row as it is.
 * Returns what was written (or null when nothing was).
 */
export async function casSetting<T>(key: string, now: Date, change: (current: Json | null) => { value: NonNullable<Json>; result: T } | null): Promise<T | null> {
  const db = svc();
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = unwrap(await db.from("settings").select("value, updated_at").eq("key", key).maybeSingle(), "load setting");
    const next = change(row ? row.value : null);
    if (next === null) return null;
    if (!row) {
      const inserted = await db.from("settings").insert({ key, value: next.value, updated_at: now.toISOString() });
      if (inserted.error?.code === "23505") continue; // written a moment ago by another tick
      unwrap(inserted, "store setting");
      return next.result;
    }
    const previous = new Date(row.updated_at).getTime();
    const stamp = new Date(Math.max(now.getTime(), Number.isFinite(previous) ? previous + 1 : now.getTime())).toISOString();
    const written = unwrapRows(
      await db.from("settings").update({ value: next.value, updated_at: stamp }).eq("key", key).eq("updated_at", row.updated_at).select("key"),
      "update setting",
    );
    if (written.length === 1) return next.result;
  }
  throw new RetryableError("A setting is being changed by something else; try again", { code: "setting_busy" });
}

/* ------------------------------------------------------------------------------------------------
 * The daily budget
 * ---------------------------------------------------------------------------------------------- */

export type BudgetState = { date: string; used: number };

/** Read a stored budget row; anything unreadable counts as an unused day. Pure. */
export function readBudget(value: Json | null, today: string): BudgetState {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const date = value["date"];
    const used = value["used"];
    if (date === today && typeof used === "number" && Number.isFinite(used) && used > 0) return { date: today, used: Math.floor(used) };
  }
  return { date: today, used: 0 };
}

/** How many of `wanted` may still be granted today. Pure. */
export function grantable(max: number, state: BudgetState, wanted: number): number {
  const cap = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  const want = Number.isFinite(wanted) ? Math.max(0, Math.floor(wanted)) : 0;
  return Math.max(0, Math.min(want, cap - state.used));
}

/** Reserve up to `wanted` activations from today's budget. Returns how many were granted. */
export async function reserveBudget(key: string, max: number, wanted: number, now: Date): Promise<number> {
  const today = now.toISOString().slice(0, 10);
  const granted = await casSetting(key, now, (current) => {
    const state = readBudget(current, today);
    const grant = grantable(max, state, wanted);
    if (grant === 0) return null;
    return { value: { date: today, used: state.used + grant }, result: grant };
  });
  return granted ?? 0;
}

/** Give back reservations that were not used (only while it is still the same day). */
export async function releaseBudget(key: string, unused: number, now: Date): Promise<void> {
  if (unused <= 0) return;
  const today = now.toISOString().slice(0, 10);
  await casSetting(key, now, (current) => {
    const state = readBudget(current, today);
    if (state.used === 0) return null;
    return { value: { date: today, used: Math.max(0, state.used - unused) }, result: true };
  });
}

/* ------------------------------------------------------------------------------------------------
 * Choosing candidates
 * ---------------------------------------------------------------------------------------------- */

/** True when a stored name is a generic subject name the library may activate. Pure. */
export function nameAllowed(name: string): boolean {
  try {
    const clean = cleanTopicName(name);
    return identifyingReference(clean) === null;
  } catch {
    return false;
  }
}

export type DiscoveredCandidate = { id: string; name: string; demand: number };
export type TopicLink = { from: string; to: string };
export type ParentTopic = { id: string; demand: number };
export type RankedDiscovered = DiscoveredCandidate & { linkingTopics: number; parentDemand: number; strongestParent: number };

/**
 * Discovered candidates that active topics link to, ordered by how many different active topics
 * link to them, then by the total demand of those topics, then their own demand. A candidate no
 * active topic links to is left out. Links count in either direction. Pure.
 */
export function rankDiscovered(candidates: readonly DiscoveredCandidate[], links: readonly TopicLink[], activeParents: readonly ParentTopic[]): RankedDiscovered[] {
  const parents = new Map(activeParents.map((p) => [p.id, Number.isFinite(p.demand) ? p.demand : 0]));
  const linking = new Map<string, Set<string>>();
  const ids = new Set(candidates.map((c) => c.id));
  for (const link of links) {
    const pairs: [string, string][] = [
      [link.to, link.from],
      [link.from, link.to],
    ];
    for (const [candidate, parent] of pairs) {
      if (!ids.has(candidate) || !parents.has(parent) || candidate === parent) continue;
      const set = linking.get(candidate) ?? new Set<string>();
      set.add(parent);
      linking.set(candidate, set);
    }
  }
  const ranked: RankedDiscovered[] = [];
  for (const candidate of candidates) {
    const set = linking.get(candidate.id);
    if (!set || set.size === 0) continue;
    let total = 0;
    let strongest = 0;
    for (const parent of set) {
      const demand = parents.get(parent) ?? 0;
      total += demand;
      strongest = Math.max(strongest, demand);
    }
    ranked.push({ ...candidate, linkingTopics: set.size, parentDemand: total, strongestParent: strongest });
  }
  ranked.sort((a, b) => b.linkingTopics - a.linkingTopics || b.parentDemand - a.parentDemand || b.demand - a.demand || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return ranked;
}

/** The demand a newly activated discovered topic starts with. Pure. */
export function inheritedDemand(current: number, strongestParent: number, minDemand: number): number {
  const base = Math.max(Number.isFinite(minDemand) ? minDemand : 0, INHERITED_DEMAND_SHARE * (Number.isFinite(strongestParent) ? strongestParent : 0));
  return Math.round(Math.max(Number.isFinite(current) ? current : 0, base) * 10_000) / 10_000;
}

/* ------------------------------------------------------------------------------------------------
 * The tick
 * ---------------------------------------------------------------------------------------------- */

/** Tests: restrict the tick to these topics, and keep the day's count under another settings key. */
export type ExplorerScope = { topicIds?: readonly string[]; budgetKey?: string };

type CandidateRow = { id: string; name: string; demand_score: number };

/** Activate one candidate (only while it is still a candidate). True when this call activated it. */
async function activate(topicId: string, demand: number | null): Promise<boolean> {
  const patch = demand === null ? { status: "active" } : { status: "active", demand_score: demand };
  const rows = unwrapRows(await svc().from("topics").update(patch).eq("id", topicId).eq("status", "candidate").select("id"), "activate topic");
  return rows.length === 1;
}

async function followedCandidates(scope: ExplorerScope): Promise<CandidateRow[]> {
  let query = svc().from("topics").select("id, name, demand_score, user_topics!inner(topic_id)").eq("status", "candidate");
  if (scope.topicIds) query = query.in("id", uniqueIds(scope.topicIds));
  const rows = unwrapRows(await query.order("demand_score", { ascending: false }).order("id", { ascending: true }).limit(MAX_ROWS), "load followed candidate topics");
  return rows.map((r) => ({ id: r.id, name: r.name, demand_score: Number(r.demand_score) || 0 }));
}

async function researchedCandidates(now: Date, scope: ExplorerScope): Promise<CandidateRow[]> {
  const since = new Date(now.getTime() - RESEARCHED_WINDOW_DAYS * DAY_MS).toISOString();
  let query = svc().from("topics").select("id, name, demand_score").eq("status", "candidate").gt("research_count", 0).gte("last_demand_at", since);
  if (scope.topicIds) query = query.in("id", uniqueIds(scope.topicIds));
  const rows = unwrapRows(await query.order("demand_score", { ascending: false }).order("id", { ascending: true }).limit(MAX_ROWS), "load researched candidate topics");
  return rows.map((r) => ({ id: r.id, name: r.name, demand_score: Number(r.demand_score) || 0 }));
}

async function discoveredCandidates(scope: ExplorerScope): Promise<RankedDiscovered[]> {
  let query = svc().from("topics").select("id, name, demand_score").eq("status", "candidate").eq("origin", "discovered");
  if (scope.topicIds) query = query.in("id", uniqueIds(scope.topicIds));
  const rows = unwrapRows(await query.order("demand_score", { ascending: false }).order("id", { ascending: true }).limit(MAX_ROWS), "load discovered candidate topics");
  if (rows.length === 0) return [];
  const candidates = rows.map((r) => ({ id: r.id, name: r.name, demand: Number(r.demand_score) || 0 }));
  const ids = candidates.map((c) => c.id);
  const links: TopicLink[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const [into, outOf] = await Promise.all([
      svc().from("topic_relations").select("topic_id, related_topic_id").in("related_topic_id", part).limit(5000),
      svc().from("topic_relations").select("topic_id, related_topic_id").in("topic_id", part).limit(5000),
    ]);
    for (const row of [...unwrapRows(into, "load topic links"), ...unwrapRows(outOf, "load topic links")]) links.push({ from: row.topic_id, to: row.related_topic_id });
  }
  const candidateIds = new Set(ids);
  const parentIds = [...new Set(links.flatMap((l) => [l.from, l.to]).filter((id) => !candidateIds.has(id)))];
  const parents: ParentTopic[] = [];
  for (let i = 0; i < parentIds.length; i += 100) {
    const found = unwrapRows(await svc().from("topics").select("id, demand_score").in("id", parentIds.slice(i, i + 100)).eq("status", "active"), "load linking topics");
    for (const row of found) parents.push({ id: row.id, demand: Number(row.demand_score) || 0 });
  }
  return rankDiscovered(candidates, links, parents);
}

export async function tick(ctx: AgentTickContext, scope: ExplorerScope = {}): Promise<AgentTickResult> {
  const { policy, now } = ctx;
  const budgetKey = scope.budgetKey ?? EXPLORER_BUDGET_KEY;
  const summary = { followed: 0, researched: 0, discovered: 0, refused_names: 0, budget_left: 0 };
  const done = new Set<string>();

  // 1. Followed candidates: always activated, outside the budget.
  for (const topic of await followedCandidates(scope)) {
    done.add(topic.id);
    if (!nameAllowed(topic.name)) {
      summary.refused_names++;
      continue;
    }
    if (await activate(topic.id, null)) summary.followed++;
  }
  ctx.signal.throwIfAborted();

  // 2 and 3 share the daily budget.
  const researched = (await researchedCandidates(now, scope)).filter((t) => !done.has(t.id));
  for (const t of researched) done.add(t.id);
  const discovered = (await discoveredCandidates(scope)).filter((t) => !done.has(t.id));
  const queue: { id: string; name: string; demand: number | null }[] = [
    ...researched.map((t) => ({ id: t.id, name: t.name, demand: null })),
    ...discovered.map((t) => ({ id: t.id, name: t.name, demand: inheritedDemand(t.demand, t.strongestParent, policy.background.minDemand) })),
  ];
  const allowed = queue.filter((t) => {
    const ok = nameAllowed(t.name);
    if (!ok) summary.refused_names++;
    return ok;
  });

  const granted = allowed.length > 0 ? await reserveBudget(budgetKey, policy.discovery.maxNewTopicsPerDay, allowed.length, now) : 0;
  let used = 0;
  try {
    for (const topic of allowed) {
      if (used >= granted) break;
      if (!(await activate(topic.id, topic.demand))) continue;
      used++;
      if (topic.demand === null) summary.researched++;
      else summary.discovered++;
    }
  } finally {
    await releaseBudget(budgetKey, granted - used, now);
  }
  const state = unwrap(await svc().from("settings").select("value").eq("key", budgetKey).maybeSingle(), "load explorer budget");
  summary.budget_left = Math.max(0, policy.discovery.maxNewTopicsPerDay - readBudget(state ? state.value : null, now.toISOString().slice(0, 10)).used);

  const activated = summary.followed + summary.researched + summary.discovered;
  return { status: activated > 0 ? "ok" : "empty", summary };
}
