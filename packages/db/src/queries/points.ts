/**
 * Points reads for the API. Amounts leave as `numeric(38,6)` decimal strings (`"1234.560000"`),
 * summed exactly in SQL and never passed through a float.
 */
import { normalizeAddress } from '@starkets/chain';
import { asc, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../client.ts';
import { microToDecimal, POINTS_KINDS, type PointsKind, pointsLedger } from '../schema.ts';

export const LEADERBOARD_DEFAULT_LIMIT = 100;
export const LEADERBOARD_MAX_LIMIT = 500;

export interface LeaderboardEntry {
  /** 1-based position; accounts with equal totals get consecutive ranks in account order. */
  rank: number;
  account: string;
  points: string;
}

export interface AccountPoints {
  account: string;
  total: string;
  trader: string;
  creator: string;
  lp: string;
}

const total = sql`sum(${pointsLedger.amountMicro})`.mapWith(pointsLedger.amountMicro);

function clampLimit(limit: number): number {
  if (Number.isNaN(limit)) return LEADERBOARD_DEFAULT_LIMIT;
  return Math.min(LEADERBOARD_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}

/**
 * The top accounts by Points, all kinds or one, highest first. Ties break on the account address
 * in byte order (collation "C"), so the order is the same on every database.
 */
export async function leaderboard(
  db: Db,
  kind?: PointsKind,
  limit = LEADERBOARD_DEFAULT_LIMIT,
): Promise<LeaderboardEntry[]> {
  if (kind !== undefined && !POINTS_KINDS.includes(kind)) {
    throw new RangeError(`unknown Points kind: ${JSON.stringify(kind)}`);
  }
  const rows = await db
    .select({ account: pointsLedger.account, micro: total })
    .from(pointsLedger)
    .where(kind === undefined ? undefined : eq(pointsLedger.kind, kind))
    .groupBy(pointsLedger.account)
    .orderBy(
      desc(sql`sum(${pointsLedger.amountMicro})`),
      asc(sql`${pointsLedger.account} collate "C"`),
    )
    .limit(clampLimit(limit));
  return rows.map((r, i) => ({ rank: i + 1, account: r.account, points: microToDecimal(r.micro) }));
}

/** One account's Points by kind and in total. Throws on a string that is not an address. */
export async function accountPoints(db: Db, account: string): Promise<AccountPoints> {
  const address = normalizeAddress(account);
  const rows = await db
    .select({ kind: pointsLedger.kind, micro: total })
    .from(pointsLedger)
    .where(eq(pointsLedger.account, address))
    .groupBy(pointsLedger.kind);
  const byKind = new Map(rows.map((r) => [r.kind, r.micro]));
  const of = (k: PointsKind) => byKind.get(k) ?? 0n;
  return {
    account: address,
    total: microToDecimal(of('trader') + of('creator') + of('lp')),
    trader: microToDecimal(of('trader')),
    creator: microToDecimal(of('creator')),
    lp: microToDecimal(of('lp')),
  };
}
