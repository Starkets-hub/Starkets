/**
 * Holder balances and burned supply, kept by signed deltas from LaunchToken transfers. The
 * zero address never gets a row: a mint only credits the recipient, and a burn only debits the
 * sender and adds to `tokens.burned`.
 */
import { balances, type DbTx, tokens, ZERO_FELT } from '@starkets/db';
import { and, eq, sql } from 'drizzle-orm';
import { numeric } from './sql.ts';

export async function applyTransfer(
  tx: DbTx,
  token: string,
  from: string,
  to: string,
  value: bigint,
): Promise<void> {
  if (from !== ZERO_FELT) await debit(tx, token, from, value);
  if (to !== ZERO_FELT) await credit(tx, token, to, value);
  // Before its TokenLaunched (earlier in the launch transaction) the token has no row; the
  // launch handler then counts the burns already stored.
  if (to === ZERO_FELT) {
    await tx
      .update(tokens)
      .set({ burned: sql`${tokens.burned} + ${numeric(value)}` })
      .where(eq(tokens.address, token));
  }
}

async function credit(tx: DbTx, token: string, account: string, value: bigint): Promise<void> {
  await tx
    .insert(balances)
    .values({ token, account, amount: value })
    .onConflictDoUpdate({
      target: [balances.token, balances.account],
      set: { amount: sql`${balances.amount} + excluded.amount` },
    });
}

/**
 * Two statements, not one upsert: Postgres checks `amount >= 0` on the proposed row before it
 * resolves a conflict, so a negative insert fails even when the row exists. The empty insert
 * gives a zero-value transfer from a new account its row, as the rebuild does; a debit beyond
 * the balance then fails that CHECK, loudly, rather than being absorbed.
 */
async function debit(tx: DbTx, token: string, account: string, value: bigint): Promise<void> {
  await tx.insert(balances).values({ token, account, amount: 0n }).onConflictDoNothing();
  await tx
    .update(balances)
    .set({ amount: sql`${balances.amount} - ${numeric(value)}` })
    .where(and(eq(balances.token, token), eq(balances.account, account)));
}
