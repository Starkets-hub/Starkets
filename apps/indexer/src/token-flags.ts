import { type Db, type DbTx, type TokenFlag, tokens } from '@starkets/db';
import { and, eq, type SQL, sql } from 'drizzle-orm';

/**
 * Adds `flag` to a token's `flags` unless it is already there, and only where every extra
 * `condition` holds. Returns whether a row changed; a token that no longer exists is not an error.
 */
export async function addTokenFlag(
  db: Db | DbTx,
  token: string,
  flag: TokenFlag,
  ...conditions: SQL[]
): Promise<boolean> {
  const changed = await db
    .update(tokens)
    .set({ flags: sql`array_append(${tokens.flags}, ${flag}::text)` })
    .where(
      and(
        eq(tokens.address, token),
        sql`not (${flag}::text = any(${tokens.flags}))`,
        ...conditions,
      ),
    )
    .returning({ address: tokens.address });
  return changed.length > 0;
}

/** Removes `flag` from a token's `flags`. Returns whether the token had it. */
export async function removeTokenFlag(
  db: Db | DbTx,
  token: string,
  flag: TokenFlag,
): Promise<boolean> {
  const changed = await db
    .update(tokens)
    .set({ flags: sql`array_remove(${tokens.flags}, ${flag}::text)` })
    .where(and(eq(tokens.address, token), sql`${flag}::text = any(${tokens.flags})`))
    .returning({ address: tokens.address });
  return changed.length > 0;
}
