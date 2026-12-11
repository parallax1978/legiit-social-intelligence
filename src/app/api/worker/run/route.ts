import { after, NextResponse, type NextRequest } from "next/server";
import { isAuthorized, runWorkerInvocation } from "@/lib/admin/entry";

/**
 * Start one worker invocation. Answers at once (202) and does the work after the response, so
 * whoever asked (the scheduler tick, a customer's research request, the previous worker) is not
 * kept waiting. Requires `Authorization: Bearer <CRON_SECRET>`.
 */
export const maxDuration = 300;

const NO_STORE = { "Cache-Control": "no-store" };

async function start(request: NextRequest): Promise<Response> {
  if (!isAuthorized(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const startedAt = new Date();
  after(() => runWorkerInvocation(startedAt));
  return NextResponse.json({ accepted: true }, { status: 202, headers: NO_STORE });
}

export async function POST(request: NextRequest): Promise<Response> {
  return start(request);
}

export async function GET(request: NextRequest): Promise<Response> {
  return start(request);
}
