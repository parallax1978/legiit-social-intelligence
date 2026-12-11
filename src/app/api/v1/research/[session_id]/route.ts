import { deleteResearch, getResearch } from "@/lib/api/handlers/research";
import { unsupported } from "@/lib/api/http";

/** GET and DELETE /api/v1/research/{session_id}: see src/lib/api/handlers/research.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = getResearch;
export const DELETE = deleteResearch;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET", "DELETE"]);
export const POST = other.POST;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
