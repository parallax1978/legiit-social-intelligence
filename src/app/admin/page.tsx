import Link from "next/link";
import { Suspense } from "react";
import { AdminHeading, Figure, Panel, SpendText, StateTag, Table, Td } from "@/components/admin/bits";
import { PageFallback } from "@/components/admin/AdminFrame";
import { Notice, Tag } from "@/components/ui/Basics";
import { currentTime } from "@/lib/admin/clock";
import { getOverview } from "@/lib/admin/overview";
import { requireAdmin } from "@/lib/auth/actor";
import { dateTimeUTC, timeAgo } from "@/lib/format";

export default function OverviewPage() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Overview />
    </Suspense>
  );
}

const PRESET_NAMES: Record<string, string> = { balanced: "Balanced", deep: "Deep Intelligence", growth: "Aggressive Database Growth", custom: "Custom" };

async function Overview() {
  const actor = await requireAdmin();
  const now = currentTime();
  const view = await getOverview(actor, now);
  const problems = view.health.filter((c) => c.state === "error" || c.state === "warn");

  return (
    <div className="flex flex-col gap-8">
      <AdminHeading
        title="Overview"
        description={
          <>
            Settings preset: <span className="font-medium text-fg">{PRESET_NAMES[view.preset] ?? view.preset}</span>. All times UTC. As of {dateTimeUTC(view.generatedAt)}.
          </>
        }
      />

      {view.pauses.length > 0 ? (
        <Notice tone="caution" title={`${view.pauses.length} pause${view.pauses.length === 1 ? "" : "s"} in force`} action={<Link href="/admin/controls" className="text-small font-medium text-fg hover:underline">Open controls</Link>}>
          <ul className="mt-1 flex flex-col gap-1">
            {view.pauses.map((p) => (
              <li key={p.key}>
                <span className="font-medium text-fg">{p.label}</span>
                {p.since ? ` since ${dateTimeUTC(p.since)}` : ""}
                {p.by ? ` by ${p.by}` : ""}. {p.detail}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      {problems.length > 0 ? (
        <Notice tone={problems.some((p) => p.state === "error") ? "danger" : "caution"} title="Needs attention">
          <ul className="mt-1 flex flex-col gap-1">
            {problems.map((p) => (
              <li key={p.key}>
                <span className="font-medium text-fg">{p.label}:</span> {p.detail}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      <Panel title="Health" action={<Link href="/admin/health" className="text-small font-medium text-fg hover:underline">Details</Link>}>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {view.health.map((c) => (
            <div key={c.key} className="flex flex-col gap-1.5 rounded-md border border-line px-4 py-3">
              <dt className="flex items-center justify-between gap-2 text-small text-muted">
                {c.label} <StateTag state={c.state} />
              </dt>
              <dd className="text-small text-fg">{c.detail}</dd>
            </div>
          ))}
        </dl>
      </Panel>

      <Panel
        title="Spend"
        description="Reported is what xAI billed per request; estimated was priced from published rates because xAI reported nothing. They are never added together."
        action={<Link href="/admin/costs" className="text-small font-medium text-fg hover:underline">All costs</Link>}
      >
        <dl className="grid gap-3 sm:grid-cols-3">
          <Figure label="Today (UTC)" value={<SpendText spend={view.spend.today} />} line="Since midnight UTC." />
          <Figure label="Last 7 days" value={<SpendText spend={view.spend.last7Days} />} line="Today and the six days before." />
          <Figure label="Last 30 days" value={<SpendText spend={view.spend.last30Days} />} line="Today and the 29 days before." />
        </dl>
      </Panel>

      <Panel title="Queue" action={<Link href="/admin/queue" className="text-small font-medium text-fg hover:underline">Open queue</Link>}>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Figure label="Waiting" value={<span className="nums">{view.queue.waiting.toLocaleString("en-US")}</span>} line={view.queue.oldestWaitingAt ? `Oldest ready job due ${timeAgo(view.queue.oldestWaitingAt, now)}.` : "Nothing is due right now."} />
          <Figure label="Running" value={<span className="nums">{view.queue.running.toLocaleString("en-US")}</span>} line="Jobs a worker is working on." />
          <Figure label="Held by a pause" value={<span className="nums">{view.queue.held.toLocaleString("en-US")}</span>} line="Due, but held until the pause is lifted." />
          <Figure label="Failed, last 24 hours" value={<span className="nums">{view.queue.failed24h.toLocaleString("en-US")}</span>} line="Gave up after their last attempt. Retry them from the queue." />
        </dl>
      </Panel>

      <Panel title="Newest warnings and errors" action={<Link href="/admin/health" className="text-small font-medium text-fg hover:underline">All events</Link>}>
        <Table head={["When", "Level", "Source", "What happened"]} empty={view.events.length === 0 ? "No warnings or errors recorded." : undefined}>
          {view.events.map((e) => (
            <tr key={e.id}>
              <Td nums>{timeAgo(e.at, now)}</Td>
              <Td>
                <Tag tone={e.level === "error" ? "danger" : "caution"}>{e.level === "error" ? "Error" : "Warning"}</Tag>
              </Td>
              <Td className="text-muted">{e.source}</Td>
              <Td>
                {e.message}
                {e.code ? <span className="ml-2 text-small text-subtle">{e.code}</span> : null}
              </Td>
            </tr>
          ))}
        </Table>
      </Panel>
    </div>
  );
}
