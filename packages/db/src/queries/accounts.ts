/**
 * Account reads: launch token holdings, created tokens and claimable creator fees. Each list is
 * bounded by the caller's limit, so an account spammed with tokens cannot make a request
 * unbounded. Tokens paired with one of `excludeQuotes` are left out before the limit applies.
 */
import { sql } from 'drizzle-orm';
import type { Db, DbTx } from '../client.ts';
import { queryRows } from '../client.ts';
import { quoteNotIn } from './quote-filter.ts';

type Reader = Db | DbTx;

export interface AccountListOptions {
  /** Quote tokens whose launch tokens the list leaves out. */
  excludeQuotes?: readonly string[];
}

export interface HoldingRow {
  token: string;
  amount: bigint;
}

/** `account`'s non-zero launch token balances, largest first, ties in token order. */
export async function holdings(
  db: Reader,
  account: string,
  limit: number,
  opts: AccountListOptions = {},
): Promise<HoldingRow[]> {
  const rows = await queryRows<{ token: string; amount: string }>(
    db,
    sql`select b.token, b.amount::text as amount from balances b
      join tokens t on t.address = b.token
      where b.account = ${account} and b.amount > 0 and ${quoteNotIn(opts.excludeQuotes ?? [])}
      order by b.amount desc, b.token asc limit ${limit}`,
  );
  return rows.map((r) => ({ token: r.token, amount: BigInt(r.amount) }));
}

/** Visible tokens `creator` launched, newest first. */
export async function createdTokens(
  db: Reader,
  creator: string,
  limit: number,
  opts: AccountListOptions = {},
): Promise<string[]> {
  const rows = await queryRows<{ address: string }>(
    db,
    sql`select t.address from tokens t
      where t.creator = ${creator} and ${quoteNotIn(opts.excludeQuotes ?? [])} and not exists (
        select 1 from moderation m where m.token = t.address and m.status = 'hidden')
      order by t.launched_at desc, t.address desc limit ${limit}`,
  );
  return rows.map((r) => r.address);
}

export interface ClaimableRow {
  token: string;
  quote: string;
  /** Credited by fee collections minus paid by claims, raw units. */
  quoteAmount: bigint;
  memeAmount: bigint;
}

/** Tokens whose payout wallet is `account` with creator fees credited and not yet claimed. */
export async function claimable(
  db: Reader,
  account: string,
  limit: number,
  opts: AccountListOptions = {},
): Promise<ClaimableRow[]> {
  const rows = await queryRows<{ token: string; quote: string; q: string; m: string }>(
    db,
    sql`select token, quote, q::text as q, m::text as m from (
        select t.address as token, t.quote,
          coalesce((select sum(f.creator_quote) from fee_collections f where f.token = t.address), 0)
            - coalesce((select sum(c.quote_amount) from claims c where c.token = t.address), 0) as q,
          coalesce((select sum(f.creator_meme) from fee_collections f where f.token = t.address), 0)
            - coalesce((select sum(c.meme_amount) from claims c where c.token = t.address), 0) as m
        from tokens t
        where t.payout_wallet = ${account} and ${quoteNotIn(opts.excludeQuotes ?? [])}) x
      where q > 0 or m > 0
      order by token asc limit ${limit}`,
  );
  return rows.map((r) => ({
    token: r.token,
    quote: r.quote,
    quoteAmount: BigInt(r.q),
    memeAmount: BigInt(r.m),
  }));
}
