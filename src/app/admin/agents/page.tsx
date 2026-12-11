import { Suspense } from "react";
import { ActionForm } from "@/components/admin/ActionForm";
import { PageFallback } from "@/components/admin/AdminFrame";
import { AdminHeading, Panel, SpendText } from "@/components/admin/bits";
import { Tag } from "@/components/ui/Basics";
import { listAgents } from "@/lib/admin/agents";
import { currentTime } from "@/lib/admin/clock";
import type { AgentView } from "@/lib/admin/types";
import { requireAdmin } from "@/lib/auth/actor";
import { dateTimeUTC, timeAgo } from "@/lib/format";
import { runAgentNowAction, setAgentEnabledAction, setAgentPausedAction } from "../actions";

export default function AgentsPage() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Agents />
    </Suspense>
  );
}

const RESULT_TONE: Record<string, "positive" | "caution" | "danger" | "neutral"> = { ok: "positive", empty: "neutral", skipped: "caution", error: "danger", running: "neutral" };
const RESULT_WORD: Record<string, string> = { ok: "Found something", empty: "Nothing new", skipped: "Skipped", error: "Failed", running: "Running" };

function summaryLine(summary: Record<string, unknown>): string | null {
  const parts: string[] = [];
  const add = (key: string, label: string) => {
    const v = summary[key];
    if (typeof v === "number" && v > 0) parts.push(`${v.toLocaleString("en-US")} ${label}`);
  };
  add("searches", "searches");
  add("posts_new", "new posts");
  add("creators_new", "new creators");
  add("findings_new", "new findings");
  add("findings_updated", "updated findings");
  const note = typeof summary.note === "string" && summary.note.trim() !== "" ? summary.note.trim().slice(0, 160) : null;
  if (note) parts.push(note);
  return parts.length > 0 ? parts.join(", ") : null;
}

function AgentCard({ a, now }: { a: AgentView; now: Date }) {
  const state = !a.enabled ? <Tag>Switched off</Tag> : a.paused ? <Tag tone="caution">Paused</Tag> : <Tag tone="positive">On</Tag>;
  const last = a.lastRun;
  const lastSummary = last ? summaryLine(last.summary) : null;
  return (
    <li className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-xl">
          <p className="flex flex-wrap items-center gap-2 text-item text-fg">
            {a.name} {state} <span className="text-small font-normal text-subtle">{a.category === "lens" ? "Research lens" : "System agent"}{a.paid ? "" : " · free"}</span>
          </p>
          <p className="mt-1 text-small text-muted">{a.description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ActionForm
            action={runAgentNowAction}
            hidden={{ agent: a.key }}
            label="Run now"
            variant="primary"
            confirm={a.paid ? `Run ${a.name} now? This spends money on Grok requests.` : undefined}
          />
          <ActionForm action={setAgentPausedAction} hidden={{ agent: a.key, paused: a.paused ? "0" : "1" }} label={a.paused ? "Resume" : "Pause"} />
          <ActionForm
            action={setAgentEnabledAction}
            hidden={{ agent: a.key, enabled: a.enabled ? "0" : "1" }}
            label={a.enabled ? "Switch off" : "Switch on"}
            variant="quiet"
            confirm={a.enabled ? `Switch ${a.name} off? It stops until someone switches it on again.` : undefined}
          />
        </div>
      </div>
      <dl className="grid gap-x-6 gap-y-3 text-small sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="text-muted">Runs every</dt>
          <dd className="nums text-fg">{a.intervalMinutes.toLocaleString("en-US")} minutes</dd>
        </div>
        <div>
          <dt className="text-muted">Last run</dt>
          <dd className="text-fg">{a.lastRunAt ? `${timeAgo(a.lastRunAt, now)}` : "Never"}</dd>
        </div>
        <div>
          <dt className="text-muted">{a.category === "lens" ? "Topics due now" : "Next due"}</dt>
          <dd className="nums text-fg">
            {a.category === "lens"
              ? `${(a.topicsDue ?? 0).toLocaleString("en-US")}${a.nextDueAt ? ` · next ${dateTimeUTC(a.nextDueAt)}` : ""}`
              : a.nextDueAt
                ? Date.parse(a.nextDueAt) <= now.getTime()
                  ? "Due now"
                  : dateTimeUTC(a.nextDueAt)
                : "At the next scheduler tick"}
          </dd>
        </div>
        <div>
          <dt className="text-muted">Spend, last 30 days</dt>
          <dd className="text-fg">
            <SpendText spend={a.cost30Days} />
          </dd>
        </div>
        <div>
          <dt className="text-muted">Last result</dt>
          <dd className="flex flex-wrap items-center gap-2 text-fg">
            {last ? <Tag tone={RESULT_TONE[last.status] ?? "neutral"}>{RESULT_WORD[last.status] ?? last.status}</Tag> : a.lastStatus ? <Tag>{a.lastStatus}</Tag> : "—"}
            {lastSummary ? <span className="text-muted">{lastSummary}</span> : null}
          </dd>
        </div>
        <div>
          <dt className="text-muted">Runs, last 24 hours</dt>
          <dd className="nums text-fg">{a.runs24h.toLocaleString("en-US")}</dd>
        </div>
        <div>
          <dt className="text-muted">Jobs waiting or running</dt>
          <dd className="nums text-fg">{a.liveJobs.toLocaleString("en-US")}</dd>
        </div>
        {a.lastError ? (
          <div className="sm:col-span-2 lg:col-span-4">
            <dt className="text-muted">Last error</dt>
            <dd className="break-words text-danger">{a.lastError}</dd>
          </div>
        ) : null}
      </dl>
    </li>
  );
}

async function Agents() {
  const actor = await requireAdmin();
  const now = currentTime();
  const agents = await listAgents(actor, now);
  const lenses = agents.filter((a) => a.category === "lens");
  const system = agents.filter((a) => a.category === "system");
  return (
    <div className="flex flex-col gap-8">
      <AdminHeading
        title="Agents"
        description="Research lenses work inside topic sweeps; system agents run on their own schedule. Change schedules on the Controls page."
      />
      <Panel title="Research lenses" description="Run now queues a sweep of this lens for the highest-demand active topics.">
        <ul className="flex flex-col gap-4">
          {lenses.map((a) => (
            <AgentCard key={a.key} a={a} now={now} />
          ))}
        </ul>
      </Panel>
      <Panel title="System agents" description="Run now queues the agent's next run immediately (never two at once).">
        <ul className="flex flex-col gap-4">
          {system.map((a) => (
            <AgentCard key={a.key} a={a} now={now} />
          ))}
        </ul>
      </Panel>
    </div>
  );
}
