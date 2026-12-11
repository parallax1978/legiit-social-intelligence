import { getCreator, requestReport } from "@/lib/api/handlers/creators";
import { unsupported } from "@/lib/api/http";

/** POST /api/v1/creators/reports: see src/lib/api/handlers/creators.ts and the OpenAPI document (/api/v1/openapi.json). */
export const POST = requestReport;

/**
 * GET /api/v1/creators/reports is GET /api/v1/creators/{handle} for the X account named "reports":
 * this fixed path would otherwise hide that one handle.
 */
export async function GET(request: Request): Promise<Response> {
  return getCreator(request, { params: Promise.resolve({ handle: "reports" }) });
}

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET", "POST"]);
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
