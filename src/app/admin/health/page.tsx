import Link from "next/link";
import { Suspense } from "react";
import { ActionForm } from "@/components/admin/ActionForm";
import { PageFallback } from "@/components/admin/AdminFrame";
import { AdminHeading, Panel, StateTag, Table, Td } from "@/components/admin/bits";
import { Notice, Tag } from "@/components/ui/Basics";
import { currentTime } from "@/lib/admin/clock";
import { getHealth } from "@/lib/admin/health";
import { requireAdmin } from "@/lib/auth/actor";
import { dateTimeUTC, timeAgo } from "@/lib/format";
import { recheckProviderKeyAction } from "../actions";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default function HealthPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Health searchParams={searchParams} />
    </Suspense>
  );
}

async function Health({ searchParams }: { searchParams: SearchParams }) {
  const actor = await requireAdmin();
  const includeInfo = (await searchParams).events === "all";
  const now = currentTime();
  const view = await getHealth(actor, now, { includeInfo });
  const missingRequired = view.config.filter((c) => c.required && !c.present);

  return (
    <div className="flex flex-col gap-8">
      <AdminHeading title="Health & configuration" description="Live checks, what this deployment is configured with, and what the system recorded." />

      <Panel title="Checks" action={<ActionForm action={recheckProviderKeyAction} label="Check the Grok key now" />}>
        <ul className="flex flex-col divide-y divide-line">
          {view.checks.map((c) => (
            <li key={c.key} className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 max-w-3xl">
                <p className="flex items-center gap-2 font-medium text-fg">
                  {c.label} <StateTag state={c.state} />
                </p>
                <p className="mt-0.5 text-small text-muted">{c.detail}</p>
              </div>
              {c.observedAt ? <p className="text-small text-subtle">Checked {timeAgo(c.observedAt, now)}</p> : null}
            </li>
          ))}
        </ul>
        <p className="mt-4 text-small text-subtle">The Grok key is checked at most once every 10 minutes; the button checks it immediately.</p>
      </Panel>

      <Panel title="Configuration" description="Which settings this deployment has. Values are never shown.">
        {missingRequired.length > 0 ? (
          <Notice tone="danger" className="mb-4" title={`${missingRequired.length} required setting${missingRequired.length === 1 ? " is" : "s are"} missing`}>
            Add {missingRequired.length === 1 ? "it" : "them"} in the hosting provider&apos;s environment variables and redeploy.
          </Notice>
        ) : null}
        {view.configNotes.length > 0 ? (
          <ul className="mb-4 flex flex-col gap-1 text-small text-muted">
            {view.configNotes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        ) : null}
        <Table head={["Setting", "State", "What it means"]}>
          {view.config.map((c) => (
            <tr key={c.key}>
              <Td className="font-medium text-fg">{c.label}</Td>
              <Td>{c.present ? <Tag tone="positive">Set</Tag> : <Tag tone={c.required ? "danger" : "caution"}>Missing</Tag>}</Td>
              <Td className="text-muted">{c.effect}</Td>
            </tr>
          ))}
        </Table>
      </Panel>

      <Panel
        title={includeInfo ? "Events" : "Warnings and errors"}
        description="Newest first (up to 60)."
        action={
          <Link href={includeInfo ? "/admin/health" : "/admin/health?events=all"} className="text-small font-medium text-fg hover:underline">
            {includeInfo ? "Warnings and errors only" : "Include information events"}
          </Link>
        }
      >
        <Table head={["When (UTC)", "Level", "Source", "What happened", "Detail"]} empty={view.events.length === 0 ? "Nothing recorded." : undefined}>
          {view.events.map((e) => (
            <tr key={e.id}>
              <Td nums>{dateTimeUTC(e.at)}</Td>
              <Td>
                <Tag tone={e.level === "error" ? "danger" : e.level === "warn" ? "caution" : "neutral"}>{e.level === "error" ? "Error" : e.level === "warn" ? "Warning" : "Info"}</Tag>
              </Td>
              <Td className="text-muted">{e.source}</Td>
              <Td>
                {e.message}
                {e.code ? <span className="block text-small text-subtle">{e.code}</span> : null}
              </Td>
              <Td className="max-w-[24rem] break-words font-mono text-[0.75rem] text-muted">{e.detail ?? "—"}</Td>
            </tr>
          ))}
        </Table>
      </Panel>
    </div>
  );
}
