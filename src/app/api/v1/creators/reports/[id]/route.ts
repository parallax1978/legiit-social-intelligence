import { getReport } from "@/lib/api/handlers/creators";
import { unsupported } from "@/lib/api/http";

/** GET /api/v1/creators/reports/{id}: see src/lib/api/handlers/creators.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = getReport;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET"]);
export const POST = other.POST;
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
