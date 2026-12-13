/**
 * Launch token reads: the stored row with its pool state and moderation, its trades, holders
 * and fee earnings. Amounts stay raw `bigint` token units; the API applies decimals.
 */
import type { PoolKey } from '@starkets/chain';
import { and, asc, desc, eq, gt, inArray, ne, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Db, DbTx } from '../client.ts';
import {
  balances,
  buybackBurns,
  claims,
  feeCollections,
  integerFromDriver,
  type ModerationStatus,
  moderation,
  pools,
  swaps,
  type TokenFlag,
  type TokenMetadata,
  tokens,
  ZERO_FELT,
} from '../schema.ts';

type Reader = Db | DbTx;

/** Pools whose swaps are market trades; reference-pool rows price quotes and are never shown. */
export const MARKET_POOL_KINDS = ['launch', 'entry'] as const;

export interface TokenRow {
  address: string;
  creator: string;
  quote: string;
  name: string;
  symbol: string;
  metadata: TokenMetadata | null;
  taxBps: number;
  creatorWalletBps: number;
  payoutWallet: string;
  guardSeconds: number;
  launchedAt: number;
  positionId: bigint;
  memeIsToken0: boolean;
  initialTick: bigint;
  viaAgent: boolean;
  graduatedAt: number | null;
  burned: bigint;
  flags: TokenFlag[];
  /** NULL when no moderation row exists: the token is visible. */
  moderation: ModerationStatus | null;
  /** The launch pool's current state; NULL until its PoolInitialized is stored. */
  sqrtRatio: bigint | null;
  tick: bigint | null;
}

const tokenColumns = {
  address: tokens.address,
  creator: tokens.creator,
  quote: tokens.quote,
  name: tokens.name,
  symbol: tokens.symbol,
  metadata: tokens.metadata,
  taxBps: tokens.taxBps,
  creatorWalletBps: tokens.creatorWalletBps,
  payoutWallet: tokens.payoutWallet,
  guardSeconds: tokens.guardSeconds,
  launchedAt: tokens.launchedAt,
  positionId: tokens.positionId,
  memeIsToken0: tokens.memeIsToken0,
  initialTick: tokens.initialTick,
  viaAgent: tokens.viaAgent,
  graduatedAt: tokens.graduatedAt,
  burned: tokens.burned,
  flags: tokens.flags,
  moderation: moderation.status,
  sqrtRatio: pools.sqrtRatio,
  tick: pools.tick,
};

/** The rows of `addresses` that are launch tokens, in no particular order. */
export async function tokenRows(db: Reader, addresses: readonly string[]): Promise<TokenRow[]> {
  if (addresses.length === 0) return [];
  return db
    .select(tokenColumns)
    .from(tokens)
    .leftJoin(pools, eq(pools.poolId, tokens.poolId))
    .leftJoin(moderation, eq(moderation.token, tokens.address))
    .where(inArray(tokens.address, [...addresses]));
}

/** The row of one launch token, or null when `address` is not one. */
export async function tokenRow(db: Reader, address: string): Promise<TokenRow | null> {
  const [row] = await tokenRows(db, [address]);
  return row ?? null;
}

/**
 * The key of `token`'s launch pool as the indexer stored it from TokenLaunched, or null when
 * `token` is not a launch token.
 */
export async function launchPoolKey(db: Reader, token: string): Promise<PoolKey | null> {
  const [row] = await db
    .select({
      token0: pools.token0,
      token1: pools.token1,
      fee: pools.fee,
      tickSpacing: pools.tickSpacing,
      extension: pools.extension,
    })
    .from(tokens)
    .innerJoin(pools, eq(pools.poolId, tokens.poolId))
    .where(eq(tokens.address, token));
  return row ?? null;
}

export interface TradeRow {
  txHash: string;
  blockNumber: number;
  txIndex: number;
  eventIndex: number;
  ts: number;
  trader: string;
  side: 'buy' | 'sell';
  memeAmount: bigint;
  quoteAmount: bigint;
  priceUsdRay: bigint;
  volumeUsdRay: bigint;
  viaTradeRouter: boolean;
}

/** A trade's place in chain order, the trades list's sort key. */
export type TradeKey = readonly [blockNumber: number, txIndex: number, eventIndex: number];

const tradeColumns = {
  txHash: swaps.txHash,
  blockNumber: swaps.blockNumber,
  txIndex: swaps.txIndex,
  eventIndex: swaps.eventIndex,
  ts: swaps.ts,
  trader: swaps.trader,
  side: swaps.side,
  memeAmount: swaps.memeAmount,
  quoteAmount: swaps.quoteAmount,
  priceUsdRay: swaps.priceUsdRay,
  volumeUsdRay: swaps.volumeUsdRay,
  viaTradeRouter: swaps.viaTradeRouter,
};

const chainKey = sql`(${swaps.blockNumber}, ${swaps.txIndex}, ${swaps.eventIndex})`;
const keyValue = (key: TradeKey) => sql`(${key[0]}, ${key[1]}, ${key[2]})`;

/** Swaps of `token` in its market pools, filtered by `where`. */
const marketTrades = (db: Reader, token: string, where: SQL | undefined) =>
  db
    .select(tradeColumns)
    .from(swaps)
    .innerJoin(
      pools,
      and(eq(pools.poolId, swaps.poolId), inArray(pools.kind, [...MARKET_POOL_KINDS])),
    )
    .where(and(eq(swaps.token, token), where));

/** `token`'s trades newest first, strictly older than `before` when given. */
export async function trades(
  db: Reader,
  token: string,
  before: TradeKey | null,
  limit: number,
): Promise<TradeRow[]> {
  return marketTrades(
    db,
    token,
    before === null ? undefined : sql`${chainKey} < ${keyValue(before)}`,
  )
    .orderBy(desc(swaps.blockNumber), desc(swaps.txIndex), desc(swaps.eventIndex))
    .limit(limit);
}

/** `token`'s trades oldest first, strictly newer than `after` when given: what a stream pushes. */
export async function tradesAfter(
  db: Reader,
  token: string,
  after: TradeKey | null,
  limit: number,
): Promise<TradeRow[]> {
  return marketTrades(db, token, after === null ? undefined : sql`${chainKey} > ${keyValue(after)}`)
    .orderBy(asc(swaps.blockNumber), asc(swaps.txIndex), asc(swaps.eventIndex))
    .limit(limit);
}

export interface HolderRow {
  account: string;
  amount: bigint;
}

/**
 * `token`'s largest holders, ties in account order. Zeroed balance rows are kept by the
 * indexer and skipped here; the zero address never has a row.
 */
export async function holders(db: Reader, token: string, limit: number): Promise<HolderRow[]> {
  return (
    db
      .select({ account: balances.account, amount: balances.amount })
      .from(balances)
      // The CHECK on `balances` already keeps 0x0 out; the filter states the rule where it is read,
      // so a burn address can never surface as a holder even if that constraint is ever relaxed.
      .where(
        and(eq(balances.token, token), gt(balances.amount, 0n), ne(balances.account, ZERO_FELT)),
      )
      .orderBy(desc(balances.amount), asc(balances.account))
      .limit(limit)
  );
}

/** Totals of each `FeeSplit` field over every fee collection of a token, in raw units. */
export interface CollectedTotals {
  creatorMeme: bigint;
  burnMeme: bigint;
  creatorQuote: bigint;
  creatorBuybackQuote: bigint;
  protocolQuote: bigint;
  collections: number;
}

export interface ClaimedTotals {
  quote: bigint;
  meme: bigint;
  claims: number;
}

export interface BuybackTotals {
  tokenIn: string;
  amountIn: bigint;
  burned: bigint;
  burns: number;
}

export interface Earnings {
  collected: CollectedTotals;
  claimed: ClaimedTotals;
  /** Creator buyback burns of the token, per token spent. */
  buybacks: BuybackTotals[];
}

const sumOf = (column: AnyPgColumn) =>
  sql<bigint>`coalesce(sum(${column}), 0)`.mapWith(integerFromDriver);

/** Everything a token's creator side earned, claimed and burned. */
export async function earnings(db: Reader, token: string): Promise<Earnings> {
  const [collected] = await db
    .select({
      creatorMeme: sumOf(feeCollections.creatorMeme),
      burnMeme: sumOf(feeCollections.burnMeme),
      creatorQuote: sumOf(feeCollections.creatorQuote),
      creatorBuybackQuote: sumOf(feeCollections.creatorBuybackQuote),
      protocolQuote: sumOf(feeCollections.protocolQuote),
      collections: sql<number>`count(*)::int`,
    })
    .from(feeCollections)
    .where(eq(feeCollections.token, token));
  const [claimed] = await db
    .select({
      quote: sumOf(claims.quoteAmount),
      meme: sumOf(claims.memeAmount),
      claims: sql<number>`count(*)::int`,
    })
    .from(claims)
    .where(eq(claims.token, token));
  const buybacks = await db
    .select({
      tokenIn: buybackBurns.tokenIn,
      amountIn: sumOf(buybackBurns.amountIn),
      burned: sumOf(buybackBurns.burned),
      burns: sql<number>`count(*)::int`,
    })
    .from(buybackBurns)
    .where(eq(buybackBurns.token, token))
    .groupBy(buybackBurns.tokenIn)
    .orderBy(asc(buybackBurns.tokenIn));
  if (collected === undefined || claimed === undefined) {
    throw new Error('aggregate queries return one row');
  }
  return { collected, claimed, buybacks };
}
