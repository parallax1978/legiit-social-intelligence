import { after, NextResponse, type NextRequest } from "next/server";
import { isAuthorized, runTick } from "@/lib/admin/entry";
import { requestWorkerRun } from "@/lib/jobs";

/**
 * The scheduler tick: queues the background work that is due, then wakes one worker.
 * Called every minute by the external scheduler (Supabase pg_cron) and once a day by the
 * platform cron (vercel.json), both with `Authorization: Bearer <CRON_SECRET>`.
 */
export const maxDuration = 300;

const NO_STORE = { "Cache-Control": "no-store" };

async function tick(request: NextRequest): Promise<Response> {
  if (!isAuthorized(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const now = new Date();
  const summary = await runTick(now);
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
