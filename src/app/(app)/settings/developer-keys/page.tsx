import type { Metadata } from "next";
import Link from "next/link";
import { io } from "next/cache";
import { Suspense } from "react";
import { scopesFrom, keyStatus } from "@/components/settings/copy";
import { ExtensionKeyPanel } from "@/components/settings/ExtensionKeyPanel";
import { KeyCreateForm } from "@/components/settings/KeyCreateForm";
import { KeyList, type ListedKey } from "@/components/settings/KeyList";
import { SettingsLoadProblem, SettingsSection, SettingsSkeleton } from "@/components/settings/Section";
import { Divider, Notice } from "@/components/ui/Basics";
import { requireActor } from "@/lib/auth/actor";
import { MAX_LIVE_API_KEYS, listApiKeys, type ApiKeySummary } from "@/lib/auth/api-keys";
import { requestTime } from "@/lib/auth/clock";
import type { Policy } from "@/lib/settings/policy";
import { getPolicy } from "@/lib/settings/store";

export const metadata: Metadata = { title: "Developer keys · Settings" };

const LINK = "font-medium text-accent underline-offset-4 hover:underline";

/**
 * Settings → Developer keys: the extension shortcut, a form for other keys, and the list of keys
 * with when each was last used. A new key is shown once, right after it is created.
 */
export default function DeveloperKeysPage() {
  return (
    <SettingsSection
      id="developer-keys"
      title="Developer keys"
      description={
        <>
          Keys connect the browser extension, your own scripts and AI assistants to your account. Treat each key like a password.{" "}
          <Link href="/developers" className={LINK}>
            Read the developer guide
          </Link>
        </>
      }
    >
      <Suspense fallback={<SettingsSkeleton fields={3} />}>
        <DeveloperKeys />
      </Suspense>
    </SettingsSection>
  );
}

async function DeveloperKeys() {
  const actor = await requireActor();
  let summaries: ApiKeySummary[];
  let policy: Policy;
  try {
    [summaries, policy] = await Promise.all([listApiKeys(actor), getPolicy()]);
  } catch {
    return <SettingsLoadProblem title="Your keys didn't load" />;
  }
  await io();
  const now = requestTime();

  const keys: ListedKey[] = summaries.map((summary) => ({
    id: summary.id,
    name: summary.name,
    prefix: summary.prefix,
    scopes: scopesFrom(summary.scopes),
    createdVia: summary.createdVia,
    lastUsedAt: summary.lastUsedAt,
    expiresAt: summary.expiresAt,
    revokedAt: summary.revokedAt,
    createdAt: summary.createdAt,
    status: keyStatus(summary, now),
  }));
  const active = keys.filter((item) => item.status === "active");
  const atLimit = active.length >= MAX_LIVE_API_KEYS;
  const canCreate = actor.emailVerified && !atLimit;

  return (
    <div className="flex flex-col gap-10">
      {!actor.emailVerified ? (
        <Notice tone="caution" title="Confirm your email address first">
          Keys can be created once your email address is confirmed. Open the confirmation email we sent to {actor.email ?? "your address"}.
        </Notice>
      ) : atLimit ? (
        <Notice tone="caution" title={`You have ${MAX_LIVE_API_KEYS} active keys`}>
          That&rsquo;s the most an account can have. Revoke one you no longer use to create another.
        </Notice>
      ) : null}

      <ExtensionKeyPanel disabled={!canCreate} hasExtensionKey={active.some((item) => item.createdVia === "extension")} />

      <section aria-labelledby="create-key-heading" className="flex flex-col gap-4">
        <div>
          <h3 id="create-key-heading" className="text-item text-fg">
            Create a key
          </h3>
          <p className="mt-1 text-[0.9375rem] text-muted">For a script, an app or an AI assistant. Give it only what it needs.</p>
        </div>
        <KeyCreateForm disabled={!canCreate} />
      </section>

      <Divider />

      <section aria-labelledby="your-keys-heading" className="flex flex-col gap-4">
        <div>
          <h3 id="your-keys-heading" className="text-item text-fg">
            Your keys
          </h3>
          <p className="mt-1 text-[0.9375rem] text-muted">
            {active.length === 0
              ? "You have no active keys."
              : `${active.length.toLocaleString("en-US")} of ${MAX_LIVE_API_KEYS} active.`}{" "}
            We never show a key again after it is created: if one is lost, revoke it and create a new one.
          </p>
        </div>
        <KeyList keys={keys} />
      </section>

      <div className="flex flex-col gap-2 text-small text-muted">
        <p>
          All your keys together can make up to {policy.usage.apiRequestsPerMinute.toLocaleString("en-US")} requests a minute. Research, reports and drafts they
          start come out of your{" "}
          <Link href="/settings/usage" className={LINK}>
            daily allowances
          </Link>
          .
        </p>
        <p>Changing your password with an emailed link revokes every key, in case someone else had your password.</p>
      </div>
    </div>
  );
}
