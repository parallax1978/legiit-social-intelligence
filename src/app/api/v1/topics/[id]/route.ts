import { deleteTopic } from "@/lib/api/handlers/topics";
import { unsupported } from "@/lib/api/http";

/** DELETE /api/v1/topics/{id}: see src/lib/api/handlers/topics.ts and the OpenAPI document (/api/v1/openapi.json). */
export const DELETE = deleteTopic;

/** Every other method answers 405 as JSON. */
const other = unsupported(["DELETE"]);
export const GET = other.GET;
export const POST = other.POST;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
