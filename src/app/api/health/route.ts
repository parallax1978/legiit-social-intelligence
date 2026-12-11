import { connection, NextResponse } from "next/server";
import { svc } from "@/lib/supabase/service";

/**
 * Public liveness check for uptime monitors: `{ ok }` and nothing else (no versions, no
 * configuration). ok is true when the application can read its database.
 */
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(): Promise<Response> {
  await connection();
  let ok = false;
  try {
    const { error } = await svc().from("settings").select("key").limit(1).abortSignal(AbortSignal.timeout(3_000));
    ok = !error;
  } catch {
    ok = false;
  }
  return NextResponse.json({ ok }, { status: ok ? 200 : 503, headers: NO_STORE });
}
