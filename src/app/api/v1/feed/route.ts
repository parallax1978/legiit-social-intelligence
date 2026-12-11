import { getFeed } from "@/lib/api/handlers/findings";
import { unsupported } from "@/lib/api/http";

/** GET /api/v1/feed: see src/lib/api/handlers/findings.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = getFeed;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET"]);
export const POST = other.POST;
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
