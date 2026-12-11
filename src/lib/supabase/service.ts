import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";
import type { Database } from "./database.types";

/** A Supabase client typed for the application's `intel` schema. */
export type Db = SupabaseClient<Database, "intel">;

let cached: Db | null = null;

/**
 * The service-role client: full access to the `intel` schema, bypassing row-level security.
 *
 * Server-only. Use it for the shared library, operational tables, and for writes to private
 * tables AFTER an explicit ownership check. Never hand it (or anything it returns unfiltered)
 * to code that renders for a different customer.
 */
export function svc(): Db {
  if (!cached) {
    cached = createClient<Database, "intel">(env.supabaseUrl(), env.supabaseServiceKey(), {
      db: { schema: "intel" },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { "x-application-name": "legiit-intelligence" } },
    });
  }
  return cached;
}

/** Throw a readable error when a Supabase call failed; otherwise return its data. */
export function unwrap<T>(result: { data: T; error: { message: string; code?: string; details?: string | null } | null }, what: string): T {
  if (result.error) {
    throw new DbError(`${what}: ${result.error.message}`, result.error.code ?? null);
  }
  return result.data;
}

/** `unwrap` for queries that return a list: an empty list instead of null. */
export function unwrapRows<T>(result: { data: T[] | null; error: { message: string; code?: string; details?: string | null } | null }, what: string): T[] {
  return unwrap(result, what) ?? [];
}

/** `unwrap` for queries that must return exactly one row (`.single()`, or an insert with `.select().single()`). */
export function unwrapOne<T>(result: { data: T; error: { message: string; code?: string; details?: string | null } | null }, what: string): NonNullable<T> {
  const data = unwrap(result, what);
  if (data === null || data === undefined) throw new DbError(`${what}: no row returned`, null);
  return data;
}

export class DbError extends Error {
  constructor(
    message: string,
    public readonly code: string | null,
  ) {
    super(message);
    this.name = "DbError";
  }
}
