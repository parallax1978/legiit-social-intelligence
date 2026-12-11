import "server-only";
import { DbError, svc } from "@/lib/supabase/service";

/**
 * Calls to the database functions added by supabase/migrations/0010_account_security.sql.
 *
 * src/lib/supabase/database.types.ts was generated before that migration, so the typed client does
 * not know these functions yet. They are called by name here and every caller checks the shape of
 * the result itself. Once the types are regenerated, callers can switch to `svc().rpc(...)`.
 */

type RpcError = { message: string; code?: string };
type UntypedRpc = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: RpcError | null }>;

export async function callIntelFunction(fn: string, args: Record<string, unknown>): Promise<unknown> {
  const db = svc();
  const rpc = db.rpc.bind(db) as unknown as UntypedRpc;
  const { data, error } = await rpc(fn, args);
  if (error) throw new DbError(`${fn}: ${error.message}`, error.code ?? null);
  return data;
}
