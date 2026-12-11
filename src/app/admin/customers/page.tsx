import Link from "next/link";
import { Suspense } from "react";
import { ActionForm } from "@/components/admin/ActionForm";
import { PageFallback } from "@/components/admin/AdminFrame";
import { AdminHeading, Panel, SpendText, Table, Td } from "@/components/admin/bits";
import { Tag } from "@/components/ui/Basics";
import { Input, Select } from "@/components/ui/Field";
import { currentTime } from "@/lib/admin/clock";
import { ALLOWANCE_LABELS, MAX_GRANT, listCustomers } from "@/lib/admin/customers";
import { requireAdmin } from "@/lib/auth/actor";
import { ALLOWANCE_KINDS } from "@/lib/limits";
import { dateUTC, timeAgo } from "@/lib/format";
import { grantAllowanceAction } from "../actions";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default function CustomersPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Customers searchParams={searchParams} />
    </Suspense>
  );
}

function pageNumber(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && /^\d{1,6}$/.test(value) ? Math.max(1, Number(value)) : 1;
}

async function Customers({ searchParams }: { searchParams: SearchParams }) {
  const actor = await requireAdmin();
  const page = pageNumber((await searchParams).page);
  const now = currentTime();
  const view = await listCustomers(actor, now, page);
  const pages = Math.max(1, Math.ceil(view.total / view.pageSize));

  return (
    <div className="flex flex-col gap-8">
      <AdminHeading
        title="Customers"
        description="Accounts, newest first. Account facts and usage only: what customers research or write is never shown here."
      />
      <Panel title={`${view.total.toLocaleString("en-US")} accounts`} description={`Page ${view.page} of ${pages}. Today means the current UTC day.`}>
        <Table head={["Account", "Joined", "Last seen", "Research this month", "Used today", "Referrals", "Extra allowance for today"]} empty={view.customers.length === 0 ? "No accounts on this page." : undefined}>
          {view.customers.map((c) => (
            <tr key={c.userId}>
              <Td>
                <span className="block max-w-[16rem] truncate font-medium text-fg">{c.email ?? "Account not found"}</span>
                <span className="flex flex-wrap items-center gap-1.5 text-small text-subtle">
                  {c.userId.slice(0, 8)}
                  {c.emailVerified === false ? <Tag tone="caution">Email not confirmed</Tag> : null}
                  {c.isOperator ? <Tag tone="accent">Operator</Tag> : null}
                  {c.onboarding !== "completed" ? <span>· onboarding {c.onboarding}</span> : null}
                </span>
              </Td>
              <Td nums>{dateUTC(c.accountCreatedAt ?? c.firstSeenAt)}</Td>
              <Td nums>{c.lastSeenAt ? timeAgo(c.lastSeenAt, now) : "—"}</Td>
              <Td>
                <span className="nums">{c.runsThisMonth.toLocaleString("en-US")} runs</span>
                <span className="block text-small">
                  <SpendText spend={c.costThisMonth} />
                </span>
              </Td>
              <Td className="text-small">
                {c.allowancesToday.filter((a) => a.used !== 0).length === 0
                  ? "—"
                  : c.allowancesToday
                      .filter((a) => a.used !== 0)
                      // A grant lowers today's counter, so below zero means extra units still unused.
                      .map((a) => (a.used < 0 ? `${a.label}: ${-a.used} extra unused` : `${a.label} ${a.used}`))
                      .join(", ")}
              </Td>
              <Td nums>
                {c.referrals.total}
                {c.referrals.total > 0 ? <span className="block text-small text-subtle">{c.referrals.verified} confirmed</span> : null}
              </Td>
              <Td>
                <ActionForm action={grantAllowanceAction} hidden={{ userId: c.userId }} label="Grant">
                  <label className="sr-only" htmlFor={`kind-${c.userId}`}>
                    Allowance
                  </label>
                  <Select id={`kind-${c.userId}`} name="kind" defaultValue="research" className="h-8 w-40 text-small">
                    {ALLOWANCE_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {ALLOWANCE_LABELS[k]}
                      </option>
                    ))}
                  </Select>
                  <label className="sr-only" htmlFor={`amount-${c.userId}`}>
                    Extra units
                  </label>
                  <Input id={`amount-${c.userId}`} name="amount" type="number" min={1} max={MAX_GRANT} step={1} defaultValue={1} required className="nums h-8 w-20" />
                </ActionForm>
              </Td>
            </tr>
          ))}
        </Table>
        {pages > 1 ? (
          <nav aria-label="Pages" className="mt-4 flex items-center gap-4 text-small">
            {view.page > 1 ? (
              <Link href={`/admin/customers?page=${view.page - 1}`} className="font-medium text-fg hover:underline">
                Newer accounts
              </Link>
            ) : null}
            {view.page < pages ? (
              <Link href={`/admin/customers?page=${view.page + 1}`} className="font-medium text-fg hover:underline">
                Older accounts
              </Link>
            ) : null}
          </nav>
        ) : null}
      </Panel>
    </div>
  );
}
