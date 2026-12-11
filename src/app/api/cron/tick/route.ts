import { revalidateTag } from "next/cache";
import { after, NextResponse, type NextRequest } from "next/server";
import { isAuthorized, runTick } from "@/lib/admin/entry";
import { requestWorkerRun } from "@/lib/jobs";

/**
 * The scheduler tick: queues the background work that is due, then wakes one worker.
 * Called every minute by the platform cron (vercel.json), with `Authorization: Bearer <CRON_SECRET>`.
 */
export const maxDuration = 300;

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Public pages (homepage, topics, sitemap) are cached for hours. Every 15 minutes the tick marks
 * them stale so new findings from the background agents show up within about a quarter of an hour;
 * the next visit is served the cached page while the fresh one is built.
 */
const PUBLIC_REFRESH_MINUTES = 15;

async function tick(request: NextRequest): Promise<Response> {
  if (!isAuthorized(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const now = new Date();
  const summary = await runTick(now);
  if (now.getUTCMinutes() % PUBLIC_REFRESH_MINUTES === 0) revalidateTag("public-site", "max");
  after(() => requestWorkerRun());
  if (!summary) return NextResponse.json({ ok: false, at: now.toISOString() }, { status: 500, headers: NO_STORE });
  return NextResponse.json({ ok: true, at: now.toISOString(), ...summary }, { headers: NO_STORE });
}

export async function GET(request: NextRequest): Promise<Response> {
  return tick(request);
}

export async function POST(request: NextRequest): Promise<Response> {
  return tick(request);
}
