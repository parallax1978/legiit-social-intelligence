import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { getAccount, isAdmin } from "@/lib/auth/admin";
import { consumeAllowance, refundAllowance, type AllowanceKind } from "@/lib/limits";
import { svc } from "@/lib/supabase/service";
import type { DepthName } from "./context";
import { ResearchError } from "./errors";
import type { Run, RunOrigin } from "./runs";

/**
 * Daily research allowances, and the stand-in Actor that background jobs use when they continue a
 * customer's work after the request that started it has ended.
 *
 * What one investigation uses:
 *   - every customer investigation uses one unit of "research";
 *   - a deep investigation also uses one unit of "deepResearch";
 *   - one started through the REST API or MCP also uses one unit of "apiResearch".
 * Background research (no customer) uses nothing. Operators have no daily limit.
 */

/** Which allowances a run of this depth and origin uses, most specific first. */
export function researchAllowanceKinds(depth: DepthName, origin: RunOrigin): AllowanceKind[] {
  if (origin === "agent" || depth === "background") return [];
  const kinds: AllowanceKind[] = [];
  if (origin === "api" || origin === "mcp") kinds.push("apiResearch");
  if (depth === "deep") kinds.push("deepResearch");
  kinds.push("research");
  return kinds;
}

/**
 * Take today's allowance for one investigation, all or nothing. Throws
 * `ResearchError("allowance_reached")` with a sentence that can be shown as written; anything
 * taken before the refusal is given back.
 *
 * Call it at the moment the investigation is accepted, after every other check has passed, and
 * give it back with `returnResearchAllowance` when the run then cannot be created.
 */
export async function takeResearchAllowance(actor: Actor, depth: DepthName, origin: RunOrigin): Promise<void> {
  const taken: AllowanceKind[] = [];
  for (const kind of researchAllowanceKinds(depth, origin)) {
    const allowance = await consumeAllowance(actor, kind);
    if (allowance.allowed) {
      taken.push(kind);
      continue;
    }
    await giveBack(actor, taken);
    throw new ResearchError("allowance_reached", allowance.message ?? "You have used today's research allowance. It resets at midnight UTC.");
  }
}

/** Undo `takeResearchAllowance` (the run could not be created after all). Never throws. */
export async function returnResearchAllowance(actor: Actor, depth: DepthName, origin: RunOrigin): Promise<void> {
  await giveBack(actor, researchAllowanceKinds(depth, origin));
}

async function giveBack(actor: Pick<Actor, "userId" | "isAdmin">, kinds: AllowanceKind[]): Promise<void> {
  for (const kind of kinds) {
    try {
      await refundAllowance(actor as Actor, kind);
    } catch (err) {
      console.error(`[research] could not return a ${kind} allowance unit`, err instanceof Error ? err.message : err);
    }
  }
}

function utcDay(date: Date): number {
  return Math.floor(date.getTime() / 86_400_000);
}

/**
 * Give a customer their allowance back for a run that failed through no fault of theirs (the
 * provider was down, the system gave up). Rules:
 *   - call it only from the code path whose `failRun()` call returned true, so it runs once;
 *   - nothing is returned for cancelled runs, or runs that produced a report (complete/partial);
 *   - only when the run started on the current UTC day - yesterday's counter is already gone.
 * Never throws.
 */
export async function refundResearchAllowance(run: Pick<Run, "userId" | "origin" | "depthName" | "createdAt">, now: Date = new Date()): Promise<void> {
  if (!run.userId) return;
  if (utcDay(run.createdAt) !== utcDay(now)) return;
  const kinds = researchAllowanceKinds(run.depthName, run.origin);
  if (kinds.length === 0) return;
  let admin = false;
  try {
    admin = await isAdmin(run.userId);
  } catch {
    admin = false;
  }
  await giveBack({ userId: run.userId, isAdmin: admin }, kinds);
}

/**
 * The Actor for work a job does on a customer's behalf when there is no browser session (answering
 * a follow-up, writing a draft, sending a notification). Reads go through the service client, so
 * every query made with it MUST filter by `actor.userId`, exactly as for an API-key Actor.
 *
 * Null when the account no longer exists or has been disabled: the job should then stop quietly.
 */
export async function actorForUser(userId: string): Promise<Actor | null> {
  const account = await getAccount(userId);
  if (!account || account.disabled) return null;
  return {
    userId: account.userId,
    email: account.email,
    emailVerified: account.emailVerified,
    isAdmin: await isAdmin(account.userId),
    via: "api_key",
    scopes: ["*"],
    db: svc(),
  };
}
