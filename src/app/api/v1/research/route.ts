import { listResearch, startResearchHandler } from "@/lib/api/handlers/research";
import { unsupported } from "@/lib/api/http";

/** GET and POST /api/v1/research: see src/lib/api/handlers/research.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = listResearch;
export const POST = startResearchHandler;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET", "POST"]);
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
