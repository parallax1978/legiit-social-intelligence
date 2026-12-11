import { NextResponse } from "next/server";
import { getActor } from "@/lib/auth/actor";
import { requestTime } from "@/lib/auth/clock";
import { logEvent } from "@/lib/events";
import { listMyTopics } from "@/lib/feed/topics";
import { countLiveJobs } from "@/lib/jobs";
import { progressSignature, type TodayProgress } from "@/components/today/progress";

/**
 * GET /api/app/today/progress — how the signed-in customer's topics are coming along, for the
 * dashboard to notice when first findings are ready. The customer's own topics only; the response
 * carries topic names and statuses, nothing else, and is never cached.
 */

const NO_STORE = { "Cache-Control": "private, no-store" };

export async function GET(): Promise<NextResponse> {
  try {
    // Reading the session makes this handler dynamic and runs after the request's IO.
    const actor = await getActor();
    if (!actor) return NextResponse.json({ error: { code: "signed_out", message: "Sign in to see your dashboard." } }, { status: 401, headers: NO_STORE });
    const now = requestTime();
    const [topics, resolvingJobs] = await Promise.all([listMyTopics(actor, { now }), countLiveJobs({ kind: "topics.resolve", userId: actor.userId })]);
    const resolving = resolvingJobs > 0;
    const views = topics.map((t) => ({ id: t.id, name: t.name, status: t.status }));
    const body: TodayProgress = { topics: views, resolving, signature: progressSignature(views, resolving) };
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (err) {
    await logEvent("warn", "app.today", "Dashboard progress could not be read", { code: err instanceof Error ? err.name : "error" }, "today_progress_failed");
    return NextResponse.json({ error: { code: "unavailable", message: "Progress is not available right now." } }, { status: 503, headers: NO_STORE });
  }
}
