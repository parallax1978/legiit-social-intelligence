import "server-only";
import { createHmac } from "node:crypto";
import type { Actor } from "@/lib/auth/actor";
import { getTopic, ingestOutcome, validateProfile } from "@/lib/corpus";
import { env } from "@/lib/env";
import { ProviderError, describeError } from "@/lib/errors";
import { audit, logEvent } from "@/lib/events";
import { buckets, takeLimit } from "@/lib/limits";
import { ResearchError, isResearchError } from "@/lib/research/errors";
import { getPolicy } from "@/lib/settings/store";
import { svc, unwrapRows } from "@/lib/supabase/service";
import { fetchProfile, recordCallOutcome, type CallContext } from "@/lib/xai";
import { parseHandle } from "./handles";
import { isUnderRemoval, refreshRankingEntry, upsertRankingEntry } from "./rankings";
import { requestCreatorReport } from "./report";
import { parsePublicGradeSummary, type VerificationResult, type VerificationStart } from "./types";

/**
 * Joining the voluntary rankings. Entering a handle never means owning it: an account is listed
 * only after the customer put a personal code in the account's X bio and we found it there.
 * That shows the customer could edit the bio at that moment — nothing more, and the wording says so.
 */

/** 32 symbols without the easily confused 0/O and 1/I: 5 bits each. */
export const VERIFICATION_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
export const CHECKS_PER_DAY = 3;
const DAY_SECONDS = 86_400;

/**
 * The customer's personal code for one handle: stable, unguessable without the server secret,
 * different for every customer and handle. Format "LI-" followed by 8 symbols.
 */
export function verificationCode(userId: string, handle: string): string {
  const h = parseHandle(handle) ?? handle.trim().toLowerCase();
  const digest = createHmac("sha256", env.appSecret()).update(`${userId}:${h}`).digest();
  const symbols = VERIFICATION_ALPHABET;
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < CODE_LENGTH) {
      bits -= 5;
      out += symbols[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
    if (out.length >= CODE_LENGTH) break;
  }
  return `LI-${out}`;
}

/** True when the bio contains the code as a whole word (case does not matter). */
export function bioContainsCode(bio: string | null | undefined, code: string): boolean {
  if (typeof bio !== "string" || bio === "") return false;
  const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`, "i").test(bio);
}

/** Status of one of the customer's own reports. */
async function ownReportStatus(actor: Actor, reportId: string): Promise<string | null> {
  const rows = unwrapRows(
    await actor.db.from("creator_reports").select("status").eq("id", reportId).eq("requested_by", actor.userId).limit(1),
    "check creator report",
  );
  return rows[0]?.status ?? null;
}

async function creatorFor(handle: string): Promise<{ id: string; handle: string; status: string; grade: unknown } | null> {
  const rows = unwrapRows(
    await svc().from("creators").select("id, handle, status, grade").eq("platform", "x").eq("handle_lower", handle).limit(1),
    "find creator",
  );
  return rows[0] ?? null;
}

/** The code to put in the bio, with instructions. Changes nothing. */
export async function startVerification(actor: Actor, handle: string): Promise<VerificationStart> {
  const h = parseHandle(handle);
  if (!h) throw new ResearchError("invalid_input", "Enter an X handle such as @name, or a link to the account's profile.");
  const known = await creatorFor(h);
  if ((known && known.status !== "active" && known.status !== "unavailable") || (await isUnderRemoval(h))) {
    throw new ResearchError("unavailable", `@${h} can't be added to the rankings.`);
  }
  const code = verificationCode(actor.userId, h);
  return {
    handle: h,
    code,
    instructions:
      `Add ${code} anywhere in the bio of @${h} on X, save it, then choose "Check bio". ` +
      `The code only shows that you can edit this account's bio. You can remove it again once the account is listed. ` +
      `You can check up to ${CHECKS_PER_DAY} times a day.`,
  };
}

/**
 * Look at the account's bio once and list the account in the rankings when the customer's code
 * is there. A wrong or missing code changes nothing. At most three checks per customer per day.
 */
export async function confirmVerification(actor: Actor, handle: string, opts: { topicId?: string | null; now?: Date } = {}): Promise<VerificationResult> {
  const now = opts.now ?? new Date();
  const h = parseHandle(handle);
  if (!h) throw new ResearchError("invalid_input", "Enter an X handle such as @name, or a link to the account's profile.");
  if (!actor.emailVerified) throw new ResearchError("not_verified", "Confirm your email address to add an account to the rankings.");

  const policy = await getPolicy();
  if (policy.pauses.userResearch) throw new ResearchError("paused", "Checking bios is paused for a short while. Please try again soon.");
  if (!(env.fakeProvider() || env.xaiApiKey() !== null)) throw new ResearchError("unavailable", "Checking bios isn't available right now. Please try again later.");

  let topicId: string | null = null;
  if (opts.topicId) {
    const topic = await getTopic(opts.topicId);
    if (!topic || topic.status !== "active") throw new ResearchError("invalid_input", "Choose one of the topics shown.");
    topicId = topic.id;
  }

  const known = await creatorFor(h);
  if ((known && known.status !== "active" && known.status !== "unavailable") || (await isUnderRemoval(h))) {
    throw new ResearchError("unavailable", `@${h} can't be added to the rankings.`);
  }

  const bucket = buckets.verifyBio(actor.userId);
  const taken = await takeLimit(bucket, { limit: CHECKS_PER_DAY, windowSeconds: DAY_SECONDS });
  if (!taken.allowed) {
    throw new ResearchError("allowance_reached", `You can check a bio ${CHECKS_PER_DAY} times a day. Please try again tomorrow.`);
  }

  const call: CallContext = { origin: actor.via === "api_key" ? "api" : "user", userId: actor.userId, runId: null, jobId: null };
  const code = verificationCode(actor.userId, h);
  let bio: string | null = null;
  let found = false;
  try {
    const result = await fetchProfile(call, { model: policy.models.search, today: now.toISOString().slice(0, 10), handle: h });
    await ingestOutcome({
      outcome: result.data,
      callId: result.callId,
      source: "profile",
      discoveredVia: "rankings",
      policy,
      now,
      onlyHandle: h,
      recordOutcome: recordCallOutcome,
    });
    const profile = validateProfile(result.data.profile, h);
    found = profile !== null;
    bio = profile?.bio ?? null;
  } catch (err) {
    // The check did not happen: it does not count.
    await takeLimit(bucket, { limit: CHECKS_PER_DAY, windowSeconds: DAY_SECONDS, cost: -1 }).catch(() => undefined);
    await logEvent("warn", "creators.rankings", "A bio check could not be completed", { error: describeError(err) }, "bio_check_failed");
    if (err instanceof ProviderError && err.isBilling) throw new ResearchError("unavailable", "Checking bios isn't available right now. Please try again later.");
    throw new ResearchError("unavailable", "We couldn't read the bio just now. Please try again in a few minutes.");
  }

  if (!found) {
    return { handle: h, listed: false, reportId: null, message: `We couldn't read the profile of @${h}. Check the spelling — private accounts can't be listed.` };
  }
  if (!bioContainsCode(bio, code)) {
    return {
      handle: h,
      listed: false,
      reportId: null,
      message: `We didn't find ${code} in the bio of @${h}. Add it exactly as shown, save the bio, and check again. Nothing has changed.`,
    };
  }

  const creator = await creatorFor(h);
  if (!creator || creator.status !== "active" || (await isUnderRemoval(h))) {
    return { handle: h, listed: false, reportId: null, message: `@${h} can't be added to the rankings.` };
  }

  // The grade shown is the newest complete report's. The entry is written BEFORE a missing report
  // is requested: a report that completes in the meantime then finds the entry and fills in its grade
  // (written the other way round, a fast report would be overwritten by the old, empty grade).
  const summary = parsePublicGradeSummary(creator.grade);
  await upsertRankingEntry({
    creatorId: creator.id,
    submittedBy: actor.userId,
    topicId,
    grade: summary?.grade ?? null,
    score: summary?.grade ? summary.score : null,
    now,
  });
  await audit(actor.userId, "rankings.list", creator.id, { topicId });

  let reportId: string | null = null;
  let reportNote = "";
  if (!summary || summary.grade === null) {
    const later = " It shows in the rankings once it has a creator report with a grade.";
    try {
      const started = await requestCreatorReport(actor, { handle: h, via: actor.via === "api_key" ? "api" : "app" }, { now });
      const status = await ownReportStatus(actor, started.reportId);
      if (status === "queued" || status === "running") {
        reportId = started.reportId;
        reportNote = " Its creator report is being prepared; the account shows in the rankings once it has a grade.";
      } else {
        // A fresh report already existed (and had no grade), or it could not be prepared.
        const latest = parsePublicGradeSummary((await creatorFor(h))?.grade);
        if (latest?.grade && latest.score !== null) await refreshRankingEntry(creator.id, { grade: latest.grade, score: latest.score, now });
        else reportNote = later;
      }
    } catch (err) {
      // The account is listed either way; only its report could not be started now.
      if (!isResearchError(err)) await logEvent("warn", "creators.rankings", "A creator report for a new ranking entry could not be started", { error: describeError(err) }, "ranking_report_failed");
      reportNote = later;
    }
  }

  return {
    handle: creator.handle,
    listed: true,
    reportId,
    message:
      `We found your code in the bio of @${creator.handle}, which shows you could edit that bio just now. ` +
      `The account is in the rankings.${reportNote} You can remove the code from the bio now.`,
  };
}
