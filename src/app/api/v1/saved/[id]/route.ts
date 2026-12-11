import { deleteSavedItem } from "@/lib/api/handlers/saved";
import { unsupported } from "@/lib/api/http";

/** DELETE /api/v1/saved/{id}: see src/lib/api/handlers/saved.ts and the OpenAPI document (/api/v1/openapi.json). */
export const DELETE = deleteSavedItem;

/** Every other method answers 405 as JSON. */
const other = unsupported(["DELETE"]);
export const GET = other.GET;
export const POST = other.POST;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
