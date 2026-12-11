import { postResearchMessage } from "@/lib/api/handlers/research";
import { unsupported } from "@/lib/api/http";

/** POST /api/v1/research/{session_id}/messages: see src/lib/api/handlers/research.ts and the OpenAPI document (/api/v1/openapi.json). */
export const POST = postResearchMessage;

/** Every other method answers 405 as JSON. */
const other = unsupported(["POST"]);
export const GET = other.GET;
export const DELETE = other.DELETE;
export const PUT = other.PUT;
export const PATCH = other.PATCH;
