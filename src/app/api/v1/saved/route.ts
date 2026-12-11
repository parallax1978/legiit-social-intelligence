import { listSavedItems, saveItem } from "@/lib/api/handlers/saved";
import { unsupported } from "@/lib/api/http";

/** Saving a post we have not measured yet reads it from X while the request waits. */
export const maxDuration = 120;

/** GET and POST /api/v1/saved: see src/lib/api/handlers/saved.ts and the OpenAPI document (/api/v1/openapi.json). */
export const GET = listSavedItems;
export const POST = saveItem;

/** Every other method answers 405 as JSON. */
const other = unsupported(["GET", "POST"]);
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
