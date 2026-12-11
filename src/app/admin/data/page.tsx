import Link from "next/link";
import { Suspense } from "react";
import { ActionForm } from "@/components/admin/ActionForm";
import { PageFallback } from "@/components/admin/AdminFrame";
import { AdminHeading, Panel, Table, Td } from "@/components/admin/bits";
import { Notice, Tag } from "@/components/ui/Basics";
import { currentTime } from "@/lib/admin/clock";
import { TOPIC_STATUSES, getData, isTopicStatus } from "@/lib/admin/data";
import { requireAdmin } from "@/lib/auth/actor";
import { dateTimeUTC, timeAgo } from "@/lib/format";
import { cn } from "@/lib/ui/cn";
import { decideRemovalAction, releasePostAction, setTopicActiveAction } from "../actions";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default function DataPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Data searchParams={searchParams} />
    </Suspense>
  );
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const STATUS_TONE: Record<string, "positive" | "caution" | "neutral" | "accent"> = { active: "positive", candidate: "accent", paused: "caution", merged: "neutral" };

async function Data({ searchParams }: { searchParams: SearchParams }) {
  const actor = await requireAdmin();
  const params = await searchParams;
  const statusParam = first(params.status);
  const topicStatus = isTopicStatus(statusParam) ? statusParam : null;
  const removals = first(params.removals) === "all" ? "all" : "open";
  const now = currentTime();
  const view = await getData(actor, now, { topicStatus, removals });
  const query = (next: { status?: string | null; removals?: string }) => {
    const sp = new URLSearchParams();
    const s = next.status === undefined ? topicStatus : next.status;
    const r = next.removals ?? removals;
    if (s) sp.set("status", s);
    if (r === "all") sp.set("removals", "all");
    const qs = sp.toString();
    return qs ? `/admin/data?${qs}` : "/admin/data";
  };

  return (
    <div className="flex flex-col gap-8">
      <AdminHeading title="Data" description="Removal requests, the topic map and posts set aside by integrity checks." />

      <Panel
        title={`Removal requests (${view.removals.open.toLocaleString("en-US")} open)`}
        description="People asking for a post or creator to be removed from the library."
        action={
          <Link href={query({ removals: removals === "all" ? "open" : "all" })} className="text-small font-medium text-fg hover:underline">
            {removals === "all" ? "Show open only" : "Show all"}
          </Link>
        }
      >
        {!view.removals.decisionsAvailable ? (
          <Notice className="mb-4" title="Decisions are not available in this build">
            The removals module that removes a post or creator everywhere and closes the request is not installed yet. Requests are listed here so none are missed.
          </Notice>
        ) : null}
        <Table
          head={["Received", "What", "Reference", "Requester", "Reason", "Status", ""]}
          empty={view.removals.items.length === 0 ? (removals === "all" ? "No removal requests." : "No open removal requests.") : undefined}
        >
          {view.removals.items.map((r) => (
            <tr key={r.id}>
              <Td nums>{dateTimeUTC(r.createdAt)}</Td>
              <Td>{r.kind === "creator" ? "Creator" : "Post"}</Td>
              <Td className="max-w-[16rem] break-all">{r.reference}</Td>
              <Td className="max-w-[14rem] truncate">{r.requesterEmail ?? "—"}</Td>
              <Td className="max-w-[22rem] break-words text-muted">{r.reason ?? "—"}</Td>
              <Td>
                <Tag tone={r.status === "open" ? "caution" : "neutral"}>{r.status}</Tag>
                {r.resolvedAt ? <span className="block text-small text-subtle">{dateTimeUTC(r.resolvedAt)}</span> : null}
              </Td>
              <Td>
                {r.status === "open" && view.removals.decisionsAvailable ? (
                  <div className="flex flex-col gap-2">
                    <ActionForm
                      action={decideRemovalAction}
                      hidden={{ requestId: r.id, decision: "remove" }}
                      label="Remove"
                      variant="danger"
                      confirm={r.kind === "creator" ? "Remove this creator and all their posts from the library everywhere? This cannot be undone here." : "Remove this post from the library everywhere? This cannot be undone here."}
                    />
                    <ActionForm action={decideRemovalAction} hidden={{ requestId: r.id, decision: "reject" }} label="Reject" confirm="Reject this request? Nothing is removed." />
                  </div>
                ) : null}
              </Td>
            </tr>
          ))}
        </Table>
      </Panel>

      <Panel title="Topics" description="Active topics are swept by the background agents; paused ones are kept but not swept. Highest demand first (up to 200).">
        <nav aria-label="Topic status" className="mb-4 flex flex-wrap gap-2 text-small">
          <Link href={query({ status: null })} className={cn("rounded-md px-2.5 py-1", topicStatus === null ? "bg-sunken font-medium text-fg" : "text-muted hover:text-fg")}>
            All ({Object.values(view.topicCounts).reduce((a, b) => a + b, 0).toLocaleString("en-US")})
          </Link>
          {TOPIC_STATUSES.map((s) => (
            <Link key={s} href={query({ status: s })} className={cn("rounded-md px-2.5 py-1 capitalize", topicStatus === s ? "bg-sunken font-medium text-fg" : "text-muted hover:text-fg")}>
              {s} ({(view.topicCounts[s] ?? 0).toLocaleString("en-US")})
            </Link>
          ))}
        </nav>
        <Table head={["Topic", "Status", "Demand", "Followers", "Posts", "Active findings", "Last sweep", ""]} empty={view.topics.length === 0 ? "No topics." : undefined}>
          {view.topics.map((t) => (
            <tr key={t.id}>
              <Td>
                <span className="font-medium text-fg">{t.name}</span>
                <span className="block text-small text-subtle">
                  {t.slug} · {t.origin.replace("_", " ")}
                </span>
              </Td>
              <Td>
                <Tag tone={STATUS_TONE[t.status] ?? "neutral"}>{t.status}</Tag>
              </Td>
              <Td nums>{t.demand.toFixed(1)}</Td>
              <Td nums>{t.followers.toLocaleString("en-US")}</Td>
              <Td nums>
                {t.posts.toLocaleString("en-US")}
                <span className="block text-small text-subtle">{t.qualifiedPosts.toLocaleString("en-US")} qualified</span>
              </Td>
              <Td nums>{t.activeFindings.toLocaleString("en-US")}</Td>
              <Td nums>{t.lastSweepAt ? timeAgo(t.lastSweepAt, now) : "Never"}</Td>
              <Td>
                {t.status === "merged" ? null : t.status === "active" ? (
                  <ActionForm action={setTopicActiveAction} hidden={{ topicId: t.id, active: "0" }} label="Pause" />
                ) : (
                  <ActionForm action={setTopicActiveAction} hidden={{ topicId: t.id, active: "1" }} label="Activate" variant="primary" />
                )}
              </Td>
            </tr>
          ))}
        </Table>
      </Panel>

      <Panel
        title="Quarantined posts"
        description="Set aside after an integrity problem: kept on record, never shown and never updated. Release one only after checking it. Posts taken out on a removal request are not listed here and cannot be released."
      >
        <Table head={["Post", "Creator", "Reason", "Set aside", ""]} empty={view.quarantined.length === 0 ? "No quarantined posts." : undefined}>
          {view.quarantined.map((p) => (
            <tr key={p.id}>
              <Td>
                <a href={p.url} target="_blank" rel="noopener noreferrer" className="font-medium text-fg hover:underline">
                  {p.platformPostId}
                </a>
              </Td>
              <Td>{p.handle ? `@${p.handle}` : "—"}</Td>
              <Td className="max-w-[24rem] break-words text-muted">{p.reason ?? "—"}</Td>
              <Td nums>{timeAgo(p.updatedAt, now)}</Td>
              <Td>
                {p.releasable ? (
                  <ActionForm action={releasePostAction} hidden={{ postId: p.id }} label="Release" confirm="Put this post back into the library?" />
                ) : (
                  <span className="text-small text-subtle">{p.heldBecause}</span>
                )}
              </Td>
            </tr>
          ))}
        </Table>
      </Panel>
    </div>
  );
}
