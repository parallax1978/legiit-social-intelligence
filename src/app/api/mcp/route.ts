import { revalidateTag } from "next/cache";
import { after } from "next/server";
import { RANKINGS_TAG, creatorPageTag } from "@/components/creators/tags";
import { handleMcpOther, handleMcpPost } from "@/lib/mcp/server";

/**
 * /api/mcp — the MCP server (Streamable HTTP, stateless, JSON responses). See src/lib/mcp/server.ts.
 *
 * POST carries JSON-RPC messages; GET and DELETE answer 405 (no server-to-client stream, no
 * sessions). `get_research`, `get_creator_report` and `get_draft` may wait up to 50 seconds, so the
 * function is allowed 60.
 */
export const maxDuration = 60;

export async function POST(request: Request): Promise<Response> {
  return handleMcpPost(request, {
    // Wakes the worker once the answer has been sent (best effort; the cron tick is the fallback).
    schedule: (task) => after(task),
    revalidateCreator: (handle) => {
      // The public page and the rankings may now show a newer grade.
      revalidateTag(creatorPageTag(handle), "max");
      revalidateTag(RANKINGS_TAG, "max");
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  return handleMcpOther(request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleMcpOther(request);
}
