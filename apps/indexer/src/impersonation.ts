/**
 * The launch hook that flags impersonation. The name and symbol check itself lives in
 * `@starkets/market`, shared with the launch form.
 */
import { type DbTx, tokens } from '@starkets/db';
import { type ListedStock, nameMatchesListedStock } from '@starkets/market';
import { eq } from 'drizzle-orm';
import { addTokenFlag } from './token-flags.ts';

/**
 * The launch hook (`HandlerDeps.onTokenLaunched`): flags `impersonation_risk` on the row the
 * launch handler just added. Database work only, as the hook's contract requires.
 */
export function createImpersonationCheck(
  stocks: readonly ListedStock[],
): (tx: DbTx, token: string) => Promise<void> {
  return async (tx, token) => {
    const [row] = await tx
      .select({ name: tokens.name, symbol: tokens.symbol })
      .from(tokens)
      .where(eq(tokens.address, token));
    if (row !== undefined && nameMatchesListedStock(row.name, row.symbol, stocks)) {
      await addTokenFlag(tx, token, 'impersonation_risk');
    }
  };
}
