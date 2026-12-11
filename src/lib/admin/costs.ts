import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { getAccount } from "@/lib/auth/admin";
import { svc, unwrap, unwrapRows } from "@/lib/supabase/service";
import {
  CUSTOMER_ORIGINS,
  ORIGIN_GROUP_LABEL,
  ORIGIN_LABEL,
  addSpend,
  bySpendDesc,
  costWindow,
  fillDays,
  lastDays,
  lineFrom,
  mergeRows,
  originGroup,
  perUnit,
  projectNext30Days,
  rate,
  sumSpend,
  summariseFailed,
  toBreakdownRow,
  utcMonthStart,
  type BreakdownRow,
  type FailedCallRow,
  type OriginGroup,
} from "./cost-math";
import { assertOperator } from "./guard";
import type { CostLine, CostReport, Spend } from "./types";

export const COST_WINDOW_DAYS = 30;
/** Failed calls read one by one to split their cost by source. */
const FAILED_ROWS_CAP = 10_000;
/** Search-ledger rows summed for the whole-history reuse rate. */
const LEDGER_ROWS_CAP = 50_000;
/** Research runs looked up to group spend into sessions. */
const RUNS_CAP = 3_000;
const PAGE = 1_000;
const TOP_CUSTOMERS = 25;
const TOP_SESSIONS = 25;

type Dimension = "day" | "model" | "operation" | "origin" | "lens" | "user" | "run" | "all";

/** Buckets read per breakdown (one per run, account, model …). */
const BREAKDOWN_ROWS_CAP = 100_000;

/**
 * One call of intel.cost_breakdown, as typed rows, in no particular order. Read in pages ordered
 * by bucket: one read stops silently at 1,000 rows, and there are more runs and accounts than that.
 */
export async function breakdown(from: Date, to: Date, dimension: Dimension): Promise<BreakdownRow[]> {
  const args = { p_from: from.toISOString(), p_to: to.toISOString(), p_dimension: dimension };
  const { rows } = await readPages((a, b) => svc().rpc("cost_breakdown", args).order("bucket").range(a, b), BREAKDOWN_ROWS_CAP, `cost breakdown by ${dimension}`);
  return rows.map(toBreakdownRow);
}

/**
 * Read every page of a query up to `cap` rows. The database answers at most 1,000 rows per
 * request (PostgREST max_rows) and says nothing when it cuts a list short, so any list that can
 * grow past that is read in pages. The query must have a stable order.
 */
export async function readPages<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string; code?: string } | null }>, cap: number, what: string): Promise<{ rows: T[]; capped: boolean }> {
  const rows: T[] = [];
  for (let from = 0; from < cap; from += PAGE) {
    const batch = unwrapRows(await page(from, Math.min(from + PAGE, cap) - 1), what);
    rows.push(...batch);
    if (batch.length < PAGE) return { rows, capped: false };
  }
  return { rows, capped: true };
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function headCount(query: PromiseLike<{ count: number | null; error: { message: string; code?: string } | null; data: unknown }>, what: string): Promise<number> {
  const result = await query;
  unwrap(result, what);
  return result.count ?? 0;
}

/** Emails of these accounts (operators only ever see them on this console). */
export async function accountEmails(userIds: readonly string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const batch of chunks([...new Set(userIds)], 10)) {
    const accounts = await Promise.all(batch.map((id) => getAccount(id).catch(() => null)));
    batch.forEach((id, i) => out.set(id, accounts[i]?.email ?? null));
  }
  return out;
}

const shortId = (id: string) => id.slice(0, 8);

/* ------------------------------------------------------------------------------------------------
 * Sessions: spend of research runs, grouped by the customer's research session
 * ---------------------------------------------------------------------------------------------- */

type RunRef = { id: string; session_id: string | null; user_id: string | null; origin: string; depth: string; topic_id: string | null; status: string };

async function sessionLines(runRows: readonly BreakdownRow[]): Promise<{ lines: CostLine[]; capped: boolean }> {
  const noRun = runRows.find((r) => r.bucket === "(no run)");
  const attributed = runRows.filter((r) => r.bucket !== "(no run)").sort(bySpendDesc);
  const capped = attributed.length > RUNS_CAP;
  const considered = attributed.slice(0, RUNS_CAP);

  const refs = new Map<string, RunRef>();
  for (const batch of chunks(considered.map((r) => r.bucket), 200)) {
    const rows = unwrapRows(
      await svc().from("research_runs").select("id, session_id, user_id, origin, depth, topic_id, status").in("id", batch),
      "look up research runs for costs",
    );
    for (const row of rows) refs.set(row.id, row);
  }

  type Group = { key: string; kind: "session" | "sweep" | "run" | "missing"; userId: string | null; topicId: string | null; origin: string; runs: number; rows: BreakdownRow[] };
  const groups = new Map<string, Group>();
  for (const row of considered) {
    const ref = refs.get(row.bucket);
    const key = ref?.session_id ? `session:${ref.session_id}` : ref ? `run:${ref.id}` : "missing";
    const kind: Group["kind"] = ref?.session_id ? "session" : ref ? (ref.origin === "agent" ? "sweep" : "run") : "missing";
    const group = groups.get(key) ?? { key, kind, userId: ref?.user_id ?? null, topicId: ref?.topic_id ?? null, origin: ref?.origin ?? "unknown", runs: 0, rows: [] };
    group.runs += 1;
    group.rows.push(row);
    groups.set(key, group);
  }

  const merged = [...groups.values()].map((g) => ({ g, row: mergeRows(g.key, g.rows) })).sort((a, b) => bySpendDesc(a.row, b.row));
  const top = merged.slice(0, TOP_SESSIONS);

  const emails = await accountEmails(top.map((x) => x.g.userId).filter((id): id is string => id !== null));
  const topicIds = top.filter((x) => x.g.kind === "sweep" && x.g.topicId).map((x) => x.g.topicId as string);
  const topicNames = new Map<string, string>();
  if (topicIds.length > 0) {
    const rows = unwrapRows(await svc().from("topics").select("id, name").in("id", [...new Set(topicIds)]), "look up topic names for costs");
    for (const t of rows) topicNames.set(t.id, t.name);
  }

  const lines = top.map(({ g, row }): CostLine => {
    const who = g.userId ? (emails.get(g.userId) ?? `account ${shortId(g.userId)}`) : null;
    const runs = `${g.runs} run${g.runs === 1 ? "" : "s"}`;
    switch (g.kind) {
      case "session":
        return lineFrom(row, `Research session ${shortId(g.key.slice("session:".length))}`, `${who ?? "unknown account"} · ${runs} · ${ORIGIN_LABEL[g.origin] ?? g.origin}`);
      case "sweep":
        return lineFrom(row, `Background sweep: ${(g.topicId && topicNames.get(g.topicId)) || "topic removed"}`, `run ${shortId(g.key.slice("run:".length))}`);
      case "run":
        return lineFrom(row, `Research run ${shortId(g.key.slice("run:".length))}`, `${who ?? "no account"} · ${ORIGIN_LABEL[g.origin] ?? g.origin}`);
      default:
        return lineFrom(row, "Runs that no longer exist", runs);
    }
  });
  if (noRun && noRun.calls > 0) lines.push(lineFrom(noRun, "Not part of a research run", "agent ticks, refreshes, creator reports, drafts, key checks"));
  return { lines, capped };
}

/* ------------------------------------------------------------------------------------------------
 * The report
 * ---------------------------------------------------------------------------------------------- */

/**
 * Every cost figure of the Costs page for the 30 UTC days ending today. Provider-reported and
 * estimated amounts are kept apart throughout; requests nobody could price are counted, not guessed.
 */
export async function getCostReport(actor: Actor | null, now: Date): Promise<CostReport> {
  assertOperator(actor);
  const window = costWindow(now, COST_WINDOW_DAYS);
  const from = window.from.toISOString();
  const to = window.to.toISOString();

  const [byDay, byModel, byOperation, byOrigin, byLens, byUser, byRun, allRows, monthRows] = await Promise.all([
    breakdown(window.from, window.to, "day"),
    breakdown(window.from, window.to, "model"),
    breakdown(window.from, window.to, "operation"),
    breakdown(window.from, window.to, "origin"),
    breakdown(window.from, window.to, "lens"),
    breakdown(window.from, window.to, "user"),
    breakdown(window.from, window.to, "run"),
    breakdown(window.from, window.to, "all"),
    breakdown(utcMonthStart(now), window.to, "all"),
  ]);

  const [unpriced, failed, completedReports, reusedSearches, paidSearches, ledger, agents] = await Promise.all([
    headCount(svc().from("provider_calls").select("id", { count: "exact", head: true }).eq("cost_source", "unknown").gte("created_at", from).lt("created_at", to), "count unpriced calls"),
    readPages<FailedCallRow & { id: string }>(
      (a, b) => svc().from("provider_calls").select("id, cost_usd, cost_source, error_code").neq("status", "ok").gte("created_at", from).lt("created_at", to).order("id").range(a, b),
      FAILED_ROWS_CAP,
      "read failed calls",
    ),
    headCount(
      svc()
        .from("research_runs")
        .select("id", { count: "exact", head: true })
        .in("status", ["complete", "partial"])
        .in("origin", [...CUSTOMER_ORIGINS])
        .gte("completed_at", from)
        .lt("completed_at", to),
      "count completed reports",
    ),
    headCount(svc().from("run_searches").select("id", { count: "exact", head: true }).eq("status", "reused").gte("created_at", from).lt("created_at", to), "count reused searches"),
    headCount(svc().from("run_searches").select("id", { count: "exact", head: true }).eq("status", "done").gte("created_at", from).lt("created_at", to), "count paid searches"),
    readPages<{ fingerprint: string; run_count: number; reuse_count: number }>(
      (a, b) => svc().from("search_ledger").select("fingerprint, run_count, reuse_count").order("fingerprint").range(a, b),
      LEDGER_ROWS_CAP,
      "read the search ledger",
    ),
    svc().from("agents").select("key, name").then((r) => unwrapRows(r, "load agent names")),
  ]);

  const days = fillDays(window.days, byDay);
  const all = allRows[0] ?? mergeRows("all", []);
  const month = monthRows[0] ?? mergeRows("all", []);

  // Who caused the spend.
  const originLines = byOrigin.map((r) => lineFrom(r, ORIGIN_LABEL[r.bucket] ?? r.bucket, ORIGIN_GROUP_LABEL[originGroup(r.bucket)])).sort(bySpendDesc);
  const groups: OriginGroup[] = ["customer", "background", "system"];
  const groupRows = new Map(groups.map((g) => [g, mergeRows(g, byOrigin.filter((r) => originGroup(r.bucket) === g))]));
  const groupLines = groups.map((g) => {
    const members = byOrigin.filter((r) => originGroup(r.bucket) === g).map((r) => ORIGIN_LABEL[r.bucket] ?? r.bucket);
    return lineFrom(groupRows.get(g) as BreakdownRow, ORIGIN_GROUP_LABEL[g], members.length > 0 ? members.join(", ") : "nothing in this period");
  });

  // Agents (lens buckets: an agent key, "shared" for sweep collection, or not background at all).
  const agentNames = new Map(agents.map((a) => [a.key, a.name]));
  const agentLines = byLens
    .filter((r) => r.bucket !== "(not background)")
    .map((r) => (r.bucket === "shared" ? lineFrom(r, "Shared sweep collection", "searches all lenses of a sweep use together") : lineFrom(r, agentNames.get(r.bucket) ?? r.bucket, r.bucket)))
    .sort(bySpendDesc);

  // Customers, by account (never what they researched).
  const customerRows = byUser.filter((r) => r.bucket !== "(background)").sort(bySpendDesc);
  const emails = await accountEmails(customerRows.slice(0, TOP_CUSTOMERS).map((r) => r.bucket));
  const customerLines = customerRows.slice(0, TOP_CUSTOMERS).map((r) => lineFrom(r, emails.get(r.bucket) ?? `account ${shortId(r.bucket)}`, r.bucket));
  if (customerRows.length > TOP_CUSTOMERS) {
    const rest = mergeRows("others", customerRows.slice(TOP_CUSTOMERS));
    customerLines.push(lineFrom(rest, `${customerRows.length - TOP_CUSTOMERS} other accounts`));
  }
  const noAccount = byUser.find((r) => r.bucket === "(background)");
  if (noAccount && noAccount.calls > 0) customerLines.push(lineFrom(noAccount, "No account (background and system work)"));

  const sessions = await sessionLines(byRun);

  const ledgerReused = ledger.rows.reduce((s, r) => s + (r.reuse_count ?? 0), 0);
  const ledgerPaid = ledger.rows.reduce((s, r) => s + (r.run_count ?? 0), 0);
  const customerSpend: Spend = groupRows.get("customer")?.spend ?? { measured: 0, estimated: 0 };

  return {
    generatedAt: now.toISOString(),
    windowDays: COST_WINDOW_DAYS,
    days,
    totals: {
      today: days[days.length - 1]?.spend ?? { measured: 0, estimated: 0 },
      last7Days: lastDays(days, 7),
      last30Days: sumSpend(days.map((d) => d.spend)),
      monthToDate: month.spend,
    },
    calls30Days: all.calls,
    failedCalls30Days: all.failedCalls,
    unpricedCalls30Days: unpriced,
    byModel: byModel.map((r) => lineFrom(r, r.bucket)).sort(bySpendDesc),
    byOperation: byOperation.map((r) => lineFrom(r, r.bucket)).sort(bySpendDesc),
    byOriginGroup: groupLines,
    byOrigin: originLines,
    byAgent: agentLines,
    byCustomer: customerLines,
    bySession: sessions.lines,
    perCompletedReport: perUnit(customerSpend, completedReports),
    perNewPost: perUnit(all.spend, all.newPosts),
    perNewCreator: perUnit(all.spend, all.newCreators),
    // The ledger's own count, never the number of rows read (reading stops at FAILED_ROWS_CAP).
    failedOperations: { ...summariseFailed(failed.rows), calls: all.failedCalls, partial: failed.capped },
    searchReuse: {
      window: { reused: reusedSearches, paid: paidSearches, rate: rate(reusedSearches, reusedSearches + paidSearches) },
      ledger: { reused: ledgerReused, paid: ledgerPaid, rate: rate(ledgerReused, ledgerReused + ledgerPaid), fingerprints: ledger.rows.length, capped: ledger.capped },
    },
    duplicates: { newPosts: all.newPosts, duplicatePosts: all.duplicatePosts, rate: rate(all.duplicatePosts, all.newPosts + all.duplicatePosts) },
    projection30Days: projectNext30Days(days),
  };
}

/** Spend of the last 1 / 7 / 30 UTC days (today included), for the Overview. */
export async function spendSummary(now: Date): Promise<{ today: Spend; last7Days: Spend; last30Days: Spend }> {
  const window = costWindow(now, COST_WINDOW_DAYS);
  const days = fillDays(window.days, await breakdown(window.from, window.to, "day"));
  return { today: lastDays(days, 1), last7Days: lastDays(days, 7), last30Days: lastDays(days, 30) };
}

/** 30-day spend per lens bucket (agent key), for the Agents page. */
export async function agentSpend(now: Date): Promise<Map<string, Spend>> {
  const window = costWindow(now, COST_WINDOW_DAYS);
  const rows = await breakdown(window.from, window.to, "lens");
  const out = new Map<string, Spend>();
  for (const r of rows) out.set(r.bucket, addSpend(out.get(r.bucket) ?? { measured: 0, estimated: 0 }, r.spend));
  return out;
}

/** Month-to-date spend per account, for the Customers page. */
export async function customerSpendThisMonth(now: Date): Promise<Map<string, Spend>> {
  const window = costWindow(now, COST_WINDOW_DAYS);
  const rows = await breakdown(utcMonthStart(now), window.to, "user");
  return new Map(rows.map((r) => [r.bucket, r.spend]));
}
