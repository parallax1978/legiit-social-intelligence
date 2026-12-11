import { Suspense } from "react";
import { PageFallback } from "@/components/admin/AdminFrame";
import { AdminHeading, Figure, Panel, SpendText, Table, Td } from "@/components/admin/bits";
import { Sparkline } from "@/components/ui/Basics";
import { currentTime } from "@/lib/admin/clock";
import { getCostReport } from "@/lib/admin/costs";
import type { CostLine, Spend, UnitCost } from "@/lib/admin/types";
import { requireAdmin } from "@/lib/auth/actor";
import { dateTimeUTC, percent, usd } from "@/lib/format";

export default function CostsPage() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Costs />
    </Suspense>
  );
}

const n = (v: number) => v.toLocaleString("en-US");

function unitLine(unit: UnitCost, what: string, source: string): string {
  if (!unit.perUnit) return `No ${what} in the last 30 days, so there is nothing to divide by.`;
  return `${source} divided by ${n(unit.count)} ${what}.`;
}

function UnitValue({ unit }: { unit: UnitCost }) {
  return unit.perUnit ? <SpendText spend={unit.perUnit} /> : <span className="text-muted">—</span>;
}

function CostTable({ lines, empty, nameHeading = "Name" }: { lines: CostLine[]; empty: string; nameHeading?: string }) {
  return (
    <Table head={[nameHeading, "Calls", "Failed", "Reported", "Estimated"]} empty={lines.length === 0 ? empty : undefined}>
      {lines.map((l) => (
        <tr key={l.key}>
          <Td>
            <span className="text-fg">{l.label}</span>
            {l.note ? <span className="block text-small text-subtle">{l.note}</span> : null}
          </Td>
          <Td nums>{n(l.calls)}</Td>
          <Td nums>{n(l.failedCalls)}</Td>
          <Td nums>{usd(l.spend.measured)}</Td>
          <Td nums>{l.spend.estimated > 0 ? usd(l.spend.estimated) : "—"}</Td>
        </tr>
      ))}
    </Table>
  );
}

function hasSpend(s: Spend): boolean {
  return s.measured > 0 || s.estimated > 0;
}

async function Costs() {
  const actor = await requireAdmin();
  const now = currentTime();
  const r = await getCostReport(actor, now);
  const daysNewestFirst = [...r.days].reverse();

  return (
    <div className="flex flex-col gap-8">
      <AdminHeading
        title="Costs"
        description={
          <>
            Every request to xAI, from the provider ledger, for the {r.windowDays} UTC days ending today. <strong className="font-medium text-fg">Reported</strong> is what xAI billed;{" "}
            <strong className="font-medium text-fg">estimated</strong> was priced from published rates because xAI reported nothing. The two are never added together. As of {dateTimeUTC(r.generatedAt)}.
          </>
        }
      />

      <Panel title="Totals">
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Figure label="Today (UTC)" value={<SpendText spend={r.totals.today} />} line="Requests since midnight UTC." />
          <Figure label="Last 7 days" value={<SpendText spend={r.totals.last7Days} />} line="Today and the six days before." />
          <Figure label="Last 30 days" value={<SpendText spend={r.totals.last30Days} />} line={`${n(r.calls30Days)} requests, ${n(r.failedCalls30Days)} of them failed.`} />
          <Figure label="This month" value={<SpendText spend={r.totals.monthToDate} />} line="Since the 1st of the month (UTC)." />
          <Figure
            label="Next 30 days, projected"
            value={<SpendText spend={r.projection30Days.spend} />}
            line={r.projection30Days.basisDays > 0 ? `The daily average of the last ${r.projection30Days.basisDays} complete day${r.projection30Days.basisDays === 1 ? "" : "s"}, times 30.` : "No spend in the last seven complete days to project from."}
          />
          <Figure
            label="Requests nobody could price"
            value={<span className="nums">{n(r.unpricedCalls30Days)}</span>}
            line={r.unpricedCalls30Days > 0 ? "No figure from xAI and no published price for the model: not included in any amount." : "Every request in the period has a reported or estimated cost."}
          />
        </dl>
      </Panel>

      <Panel title="What it buys">
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Figure label="Per completed report" value={<UnitValue unit={r.perCompletedReport} />} line={unitLine(r.perCompletedReport, "completed customer reports", "All customer research spend")} />
          <Figure label="Per new post in the library" value={<UnitValue unit={r.perNewPost} />} line={unitLine(r.perNewPost, "posts added to the library", "All spend")} />
          <Figure label="Per new creator" value={<UnitValue unit={r.perNewCreator} />} line={unitLine(r.perNewCreator, "creators added to the library", "All spend")} />
          <Figure
            label="Search reuse, last 30 days"
            value={percent(r.searchReuse.window.rate)}
            line={`${n(r.searchReuse.window.reused)} searches answered from earlier research, ${n(r.searchReuse.window.paid)} paid for.`}
          />
          <Figure
            label="Search reuse, all time"
            value={percent(r.searchReuse.ledger.rate)}
            line={`${n(r.searchReuse.ledger.reused)} reuses against ${n(r.searchReuse.ledger.paid)} paid runs over ${n(r.searchReuse.ledger.fingerprints)} distinct searches${r.searchReuse.ledger.capped ? " (first 50,000 searches only)" : ""}.`}
          />
          <Figure
            label="Duplicate posts fetched"
            value={percent(r.duplicates.rate)}
            line={`${n(r.duplicates.duplicatePosts)} posts fetched again that were already stored, ${n(r.duplicates.newPosts)} new.`}
          />
        </dl>
      </Panel>

      <Panel title="Failed requests" description="Requests xAI refused or that broke off. Some are still billed.">
        <dl className="grid gap-3 sm:grid-cols-3">
          <Figure label="Failed requests, 30 days" value={<span className="nums">{n(r.failedOperations.calls)}</span>} line="Requests that did not return a usable answer." />
          <Figure
            label="What they cost"
            value={<SpendText spend={r.failedOperations.spend} />}
            line={
              r.failedOperations.partial
                ? "Too many to read one by one: this amount and the reasons cover the first 10,000 only."
                : r.failedOperations.unpricedCalls > 0
                  ? `${n(r.failedOperations.unpricedCalls)} of them have no cost on record.`
                  : "Spend on requests that produced nothing."
            }
          />
          <Figure
            label="Most common reasons"
            value={r.failedOperations.topCodes.length > 0 ? r.failedOperations.topCodes.slice(0, 3).map((c) => `${c.code} (${n(c.calls)})`).join(", ") : "—"}
            line="Error codes recorded with the failed requests."
          />
        </dl>
      </Panel>

      <Panel title="By day" description="Newest first.">
        {r.days.some((d) => hasSpend(d.spend)) ? (
          <div className="mb-4 flex items-center gap-3 text-small text-muted">
            <Sparkline values={r.days.map((d) => d.spend.measured)} width={180} height={32} label="Reported spend per day" />
            Reported spend per day, oldest to newest.
          </div>
        ) : null}
        <Table head={["Day (UTC)", "Calls", "Failed", "Reported", "Estimated"]}>
          {daysNewestFirst.map((d) => (
            <tr key={d.day}>
              <Td nums>{d.day}</Td>
              <Td nums>{n(d.calls)}</Td>
              <Td nums>{n(d.failedCalls)}</Td>
              <Td nums>{usd(d.spend.measured)}</Td>
              <Td nums>{d.spend.estimated > 0 ? usd(d.spend.estimated) : "—"}</Td>
            </tr>
          ))}
        </Table>
      </Panel>

      <div className="grid gap-8 xl:grid-cols-2">
        <Panel title="Who caused it" description="Customer research, background agents and system work.">
          <CostTable lines={r.byOriginGroup} empty="No requests in this period." nameHeading="Group" />
          <div className="mt-6">
            <CostTable lines={r.byOrigin} empty="No requests in this period." nameHeading="Origin" />
          </div>
        </Panel>
        <Panel title="By background agent" description="Lens agents, shared sweep collection and system agents.">
          <CostTable lines={r.byAgent} empty="No background spend in this period." nameHeading="Agent" />
        </Panel>
        <Panel title="By model">
          <CostTable lines={r.byModel} empty="No requests in this period." nameHeading="Model" />
        </Panel>
        <Panel title="By operation">
          <CostTable lines={r.byOperation} empty="No requests in this period." nameHeading="Operation" />
        </Panel>
      </div>

      <Panel title="By customer" description="By account. What customers researched is never shown here.">
        <CostTable lines={r.byCustomer} empty="No customer spend in this period." nameHeading="Account" />
      </Panel>

      <Panel title="By research session" description="The most expensive sessions and background sweeps of the period.">
        <CostTable lines={r.bySession} empty="No research runs in this period." nameHeading="Session" />
      </Panel>
    </div>
  );
}
