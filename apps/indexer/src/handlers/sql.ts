import { type SQL, sql } from 'drizzle-orm';

/**
 * A bigint as a SQL numeric parameter. Sent as its decimal string, so neither driver turns it
 * into a float or rejects it; the cast keeps arithmetic in `numeric`.
 */
export function numeric(v: bigint): SQL {
  return sql`${v.toString()}::numeric`;
}
