import { EmptyState, Tag } from "@/components/ui/Basics";
import { TimeAgo } from "@/components/ui/Small";
import { dateUTC } from "@/lib/format";
import { scopeList, type KeyScope } from "./copy";
import { RevokeKeyButton } from "./RevokeKeyButton";
import type { KeyView } from "./types";

export type ListedKey = KeyView & { status: "active" | "revoked" | "expired" };

/** The visible start of a key. The rest is never stored in a form we can show. */
function keyHint(prefix: string): string {
  return `${prefix}…`;
}

/** "Read, research and write". */
function scopesSentence(scopes: readonly KeyScope[]): string {
  const words = scopeList(scopes);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function ActiveKey({ item }: { item: ListedKey }) {
  return (
    <li className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between sm:gap-6" data-testid="api-key-row">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="truncate font-medium text-fg">{item.name}</p>
          {item.createdVia === "extension" ? <Tag tone="accent">Extension</Tag> : null}
        </div>
        <p className="mt-0.5 font-mono text-small text-muted">{keyHint(item.prefix)}</p>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-small">
          <dt className="text-subtle">Can</dt>
          <dd className="text-muted">{scopesSentence(item.scopes)}</dd>
          <dt className="text-subtle">Created</dt>
          <dd className="text-muted nums">{dateUTC(item.createdAt)}</dd>
          <dt className="text-subtle">Last used</dt>
          <dd className="text-muted nums">{item.lastUsedAt ? <TimeAgo value={item.lastUsedAt} /> : "Never used"}</dd>
          {item.expiresAt ? (
            <>
              <dt className="text-subtle">Expires</dt>
              <dd className="text-muted nums">{dateUTC(item.expiresAt)}</dd>
            </>
          ) : null}
        </dl>
      </div>
      <div className="shrink-0">
        <RevokeKeyButton keyId={item.id} name={item.name} forExtension={item.createdVia === "extension"} />
      </div>
    </li>
  );
}

function InactiveKey({ item }: { item: ListedKey }) {
  return (
    <li className="flex flex-col gap-1 py-3 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6">
      <div className="min-w-0">
        <span className="font-medium text-muted">{item.name}</span>{" "}
        <span className="font-mono text-small text-subtle">{keyHint(item.prefix)}</span>
      </div>
      <p className="shrink-0 text-small text-subtle nums">
        {item.status === "revoked" ? `Revoked ${dateUTC(item.revokedAt)}` : `Expired ${dateUTC(item.expiresAt)}`}
        {" · "}
        {item.lastUsedAt ? `last used ${dateUTC(item.lastUsedAt)}` : "never used"}
      </p>
    </li>
  );
}

/** The customer's keys: active ones with "Revoke", then (folded away) the ones that no longer work. */
export function KeyList({ keys }: { keys: readonly ListedKey[] }) {
  const active = keys.filter((item) => item.status === "active");
  const inactive = keys.filter((item) => item.status !== "active");

  return (
    <div className="flex flex-col gap-4">
      {active.length === 0 ? (
        <EmptyState title="No active keys">
          Keys you create appear here, with when each was last used. You can revoke any of them at any time.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-line border-y border-line" aria-label="Active keys">
          {active.map((item) => (
            <ActiveKey key={item.id} item={item} />
          ))}
        </ul>
      )}
      {inactive.length > 0 ? (
        <details className="group rounded-md border border-line px-4">
          <summary className="cursor-pointer list-none py-3 text-small font-medium text-muted hover:text-fg [&::-webkit-details-marker]:hidden">
            <span aria-hidden="true" className="mr-2 inline-block transition-transform group-open:rotate-90">
              ›
            </span>
            Keys that no longer work ({inactive.length.toLocaleString("en-US")})
          </summary>
          <ul className="divide-y divide-line border-t border-line">
            {inactive.map((item) => (
              <InactiveKey key={item.id} item={item} />
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
