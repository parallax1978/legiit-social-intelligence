import { getRun } from "@/lib/api/handlers/research";
import { unsupported } from "@/lib/api/http";

/** GET /api/v1/research/runs/{run_id}: see src/lib/api/handlers/research.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = getRun;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET"]);
export const POST = other.POST;
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
