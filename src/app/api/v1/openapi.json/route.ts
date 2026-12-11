import { unsupported } from "@/lib/api/http";
import { openApiDocument } from "@/lib/api/openapi";

/**
 * GET /api/v1/openapi.json — the OpenAPI 3.1 description of this API, generated from the same zod
 * schemas the endpoints use. Public: no API key. It reads nothing from the request, so it is
 * prepared once at build time.
 */
export async function GET(): Promise<Response> {
  return Response.json(openApiDocument(), {
    headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" },
  });
}

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET"]);
export const POST = other.POST;
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
