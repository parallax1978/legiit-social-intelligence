import "server-only";
import { createHash } from "node:crypto";
import { FatalError } from "@/lib/errors";
import { cleanText } from "@/lib/intel/validate";
import type { Json } from "@/lib/supabase/database.types";
import { svc, unwrap } from "@/lib/supabase/service";
import { isUuid, toCount, toDate, uniqueIds } from "./mappers";

/**
 * The search-reuse ledger: which searches were already paid for, when, and what they brought back.
 * An equivalent search inside the reuse window is not sent to the provider again; the posts it
 * found are simply attached from the library.
 */

export type SearchFingerprintInput = {
  /** What kind of retrieval this is, e.g. "discovery", "baseline", "profile", "refresh". */
  kind: string;
  topicId?: string | null;
  /** The purpose of the search angle (e.g. "proven", "emerging"); part of what makes two searches equivalent. */
  intent?: string | null;
  queries?: readonly string[];
  /** Inclusive date bounds as applied to the search tool (YYYY-MM-DD). */
  fromDate?: string | null;
  toDate?: string | null;
  /** Accounts the search was restricted to, with or without @. */
  handles?: readonly string[];
};

function collapse(text: unknown): string {
  return cleanText(text, 2000).replace(/\s+/g, " ").trim().toLowerCase();
}

/** Queries in the form they are compared in: lower-case, single spaces, no duplicates, sorted. */
export function normaliseQueries(queries: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const q of queries) {
    const text = collapse(q);
    if (text.length > 0) seen.add(text);
  }
  return [...seen].sort();
}

/** Handles in the form they are compared in: no @, lower-case, no duplicates, sorted. */
export function normaliseHandles(handles: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const h of handles) {
    const text = collapse(h).replace(/^@+/, "");
    if (text.length > 0) seen.add(text);
  }
  return [...seen].sort();
}

function normaliseDay(value: unknown): string | null {
  const text = collapse(value);
  if (text.length === 0) return null;
  const day = /^\d{4}-\d{2}-\d{2}/.exec(text);
  return day ? day[0] : text;
}

/** The normalised description of a search that its fingerprint is computed from. */
export function searchSignature(input: SearchFingerprintInput): { v: 1; kind: string; topic: string | null; intent: string | null; queries: string[]; from: string | null; to: string | null; handles: string[] } {
  return {
    v: 1,
    kind: collapse(input.kind),
    topic: typeof input.topicId === "string" && input.topicId.trim() !== "" ? input.topicId.trim().toLowerCase() : null,
    intent: collapse(input.intent) || null,
    queries: normaliseQueries(input.queries ?? []),
    from: normaliseDay(input.fromDate),
    to: normaliseDay(input.toDate),
    handles: normaliseHandles(input.handles ?? []),
  };
}

/**
 * A stable identifier (sha256, hex) for "the same search": same kind, topic, intent, dates,
 * accounts and queries — whatever the order, letter case or spacing the queries were written in.
 */
export function fingerprintSearch(input: SearchFingerprintInput): string {
  return createHash("sha256").update(JSON.stringify(searchSignature(input))).digest("hex");
}

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

/**
 * The stored result of an equivalent search, when it ran within `maxAgeHours` before `now`;
 * otherwise null. A hit is counted on the ledger row. The post ids are returned as recorded —
 * read them through getPosts, which leaves out anything no longer active. A search that found
 * nothing is still a hit (with no posts): repeating it would only pay for the same nothing.
 */
export async function findReusableSearch(fingerprint: string, maxAgeHours: number, now: Date): Promise<{ postIds: string[]; lastRunAt: Date } | null> {
  if (!FINGERPRINT_RE.test(fingerprint) || !Number.isFinite(maxAgeHours) || maxAgeHours <= 0) return null;
  const db = svc();
  const rows = unwrap(await db.from("search_ledger").select("fingerprint, last_run_at, post_ids, reuse_count").eq("fingerprint", fingerprint).limit(1), "load search ledger") ?? [];
  if (rows.length === 0) return null;
  const lastRunAt = toDate(rows[0].last_run_at);
  if (!lastRunAt || now.getTime() - lastRunAt.getTime() > maxAgeHours * 3_600_000) return null;

  unwrap(await db.from("search_ledger").update({ reuse_count: (toCount(rows[0].reuse_count) ?? 0) + 1 }).eq("fingerprint", fingerprint), "count search reuse");
  return { postIds: uniqueIds(rows[0].post_ids ?? []), lastRunAt };
}

export type RecordSearchInput = {
  fingerprint: string;
  kind: string;
  topicId: string | null;
  /** The search as it was run, for the operator (queries, dates, intent). Never customer context. */
  params: { [key: string]: Json | undefined };
  /** Library ids of the posts the search brought back and that were stored. */
  postIds: readonly string[];
  providerCallId: string | null;
  candidates: number | null;
  newPosts: number | null;
  /** How many of the posts qualified, when the caller already knows. */
  qualified?: number | null;
};

function count(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), 2_147_483_647) : null;
}

/**
 * Remember a search that was just run and what it found, replacing the previous result for the
 * same fingerprint. Recording the same provider call twice (a retried job) counts as one run.
 */
export async function recordSearch(input: RecordSearchInput, opts: { now?: Date } = {}): Promise<void> {
  if (!FINGERPRINT_RE.test(input.fingerprint)) throw new FatalError("Cannot record a search without a valid fingerprint", { code: "invalid_fingerprint" });
  const db = svc();
  const providerCallId = isUuid(input.providerCallId) ? input.providerCallId : null;
  const existing = unwrap(await db.from("search_ledger").select("run_count, provider_call_id").eq("fingerprint", input.fingerprint).limit(1), "load search ledger") ?? [];
  const before = existing[0] ?? null;
  const sameCall = before !== null && providerCallId !== null && before.provider_call_id === providerCallId;
  const runCount = before ? (toCount(before.run_count) ?? 0) + (sameCall ? 0 : 1) : 1;

  unwrap(
    await db.from("search_ledger").upsert(
      {
        fingerprint: input.fingerprint,
        kind: cleanText(input.kind, 40) || "discovery",
        topic_id: isUuid(input.topicId) ? input.topicId : null,
        params: input.params ?? {},
        post_ids: uniqueIds(input.postIds),
        provider_call_id: providerCallId,
        last_candidates: count(input.candidates),
        last_new_posts: count(input.newPosts),
        last_qualified: count(input.qualified),
        last_run_at: (opts.now ?? new Date()).toISOString(),
        run_count: Math.max(runCount, 1),
      },
      { onConflict: "fingerprint" },
    ),
    "record search",
  );
}
