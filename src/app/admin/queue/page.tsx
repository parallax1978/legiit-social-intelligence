import { Suspense } from "react";
import { ActionForm } from "@/components/admin/ActionForm";
import { PageFallback } from "@/components/admin/AdminFrame";
import { AdminHeading, Figure, Panel, Table, Td } from "@/components/admin/bits";
import { Notice, Tag } from "@/components/ui/Basics";
import { currentTime } from "@/lib/admin/clock";
import { getQueue } from "@/lib/admin/queue";
import { requireAdmin } from "@/lib/auth/actor";
import { dateTimeUTC, timeAgo, usd } from "@/lib/format";
import { retryJobAction, stopRunAction } from "../actions";

export default function QueuePage() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Queue />
    </Suspense>
  );
}

const n = (v: number) => v.toLocaleString("en-US");
const ORIGIN: Record<string, string> = { user: "Customer", api: "API", mcp: "MCP", extension: "Extension", agent: "Background sweep", admin: "Operator" };

async function Queue() {
  const actor = await requireAdmin();
  const now = currentTime();
  const q = await getQueue(actor, now);
  const holds = [q.holds.background ? "all background work" : null, !q.holds.background && q.holds.paid ? "paid background work" : null, q.holds.lenses.length > 0 ? `agents: ${q.holds.lenses.join(", ")}` : null].filter(Boolean);

  return (
    <div className="flex flex-col gap-8">
      <AdminHeading title="Queue" description={`Live jobs by kind and state, failed jobs and research in progress. As of ${dateTimeUTC(q.generatedAt)}.`} />

      {holds.length > 0 ? (
        <Notice tone="caution" title="Holding">
          Jobs of {holds.join("; ")} wait until the pause is lifted. Customer research is never held by these pauses.
        </Notice>
      ) : null}

      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Figure label="Waiting" value={<span className="nums">{n(q.totals.queued)}</span>} line="Includes jobs waiting out a retry delay." />
        <Figure label="Running" value={<span className="nums">{n(q.totals.running)}</span>} line="Held by a worker right now." />
        <Figure label="Ready for the next worker" value={<span className="nums">{n(q.totals.readyNotHeld)}</span>} line={q.oldestWaiting ? `Oldest due ${timeAgo(q.oldestWaiting.runAt, now)} (${q.oldestWaiting.kind}).` : "Nothing is due."} />
        <Figure label="Ready but held" value={<span className="nums">{n(q.totals.held)}</span>} line="Due, but held by a pause." />
      </dl>

      <Panel title="By kind" description="Waiting and running now; done and cancelled in the last 24 hours.">
        <Table head={["Kind", "Waiting", "Running", "Failed", "Dead", "Done 24h", "Cancelled 24h", "Oldest waiting"]} empty={q.kinds.length === 0 ? "The queue is empty." : undefined}>
          {q.kinds.map((k) => (
            <tr key={k.kind}>
              <Td className="font-medium text-fg">{k.kind}</Td>
              <Td nums>{n(k.queued)}</Td>
              <Td nums>{n(k.running)}</Td>
              <Td nums>{n(k.failed)}</Td>
              <Td nums>{n(k.dead)}</Td>
              <Td nums>{n(k.done24h)}</Td>
              <Td nums>{n(k.cancelled24h)}</Td>
              <Td nums>{k.oldestQueuedAt ? timeAgo(k.oldestQueuedAt, now) : "—"}</Td>
            </tr>
          ))}
        </Table>
      </Panel>

      <Panel title="Failed jobs" description="Jobs that gave up after their last attempt, newest first. Retry gives a job a fresh set of attempts.">
        <Table head={["Job", "Error", "Attempts", "When", ""]} empty={q.failed.length === 0 ? "No failed jobs." : undefined}>
          {q.failed.map((j) => (
            <tr key={j.id}>
              <Td>
                <span className="font-medium text-fg">{j.kind}</span>
                <span className="block text-small text-subtle">
                  {j.id.slice(0, 8)}
                  {j.lens ? ` · ${j.lens}` : ""}
                  {j.background ? " · background" : ""}
                  {j.status === "dead" ? " · dead" : ""}
                </span>
              </Td>
              <Td className="max-w-[28rem]">
                {j.code ? <Tag tone="danger">{j.code}</Tag> : null}
                {j.error ? <span className="mt-1 block break-words text-small text-muted">{j.error}</span> : null}
              </Td>
              <Td nums>
                {j.attempts}/{j.maxAttempts}
              </Td>
              <Td nums>{j.finishedAt ? timeAgo(j.finishedAt, now) : "—"}</Td>
              <Td>
                <ActionForm action={retryJobAction} hidden={{ jobId: j.id }} label="Retry" />
              </Td>
            </tr>
          ))}
        </Table>
      </Panel>

      <Panel title="Research in progress" description="Oldest first. Stopping a run cancels its waiting jobs; a customer gets today's allowance back.">
        <Table head={["Run", "Origin", "Stage", "Started", "Last sign of life", "Spend so far", "Live jobs", ""]} empty={q.liveRuns.length === 0 ? "No research is running." : undefined}>
          {q.liveRuns.map((r) => (
            <tr key={r.id}>
              <Td>
                <span className="font-medium text-fg">{r.id.slice(0, 8)}</span>
                {r.topic ? <span className="block text-small text-subtle">{r.topic}</span> : null}
              </Td>
              <Td>
                {ORIGIN[r.origin] ?? r.origin}
                <span className="block text-small text-subtle">{r.depth}</span>
              </Td>
              <Td>
                {r.status} · {r.phase}
                <span className="block text-small text-subtle">round {r.round}</span>
              </Td>
              <Td nums>{timeAgo(r.createdAt, now)}</Td>
              <Td nums>{r.heartbeatAt ? timeAgo(r.heartbeatAt, now) : "—"}</Td>
              <Td nums>{usd(r.costUsd)}</Td>
              <Td nums>{n(r.liveJobs)}</Td>
              <Td>
                <ActionForm action={stopRunAction} hidden={{ runId: r.id }} label="Stop" variant="danger" confirm="Stop this research run? Its waiting jobs are cancelled and it cannot be resumed." />
              </Td>
            </tr>
          ))}
        </Table>
      </Panel>
    </div>
  );
}
