import { createDraftHandler, listDraftsHandler } from "@/lib/api/handlers/drafts";
import { unsupported } from "@/lib/api/http";

/** GET and POST /api/v1/drafts: see src/lib/api/handlers/drafts.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = listDraftsHandler;
export const POST = createDraftHandler;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET", "POST"]);
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
