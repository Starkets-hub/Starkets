/**
 * The handlers' quote price source and the API's (`createQuoteUsdAt` in `@starkets/market`)
 * must give the same price for the same stored pool state.
 */
import {
  NETWORK_CONFIGS,
  type Network,
  type PoolKey,
  poolId,
  type QuoteConfig,
  resolveNetwork,
} from '@starkets/chain';
import { type ClosableDb, createTestDb, pools, swaps, ZERO_FELT } from '@starkets/db';
import { createQuoteUsdAt } from '@starkets/market';
import { afterEach, describe, expect, it } from 'vitest';
import { PoolPriceBook } from '../src/pool-price-book.ts';
import { createQuoteUsd } from '../src/prices.ts';
import { felt } from './fake-rpc.ts';

const sepolia = NETWORK_CONFIGS.sepolia;
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const Q128 = 2n ** 128n;
const REF_KEY: PoolKey = {
  token0: STRK,
  token1: USDC,
  fee: 170141183460469235273462165868118016n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
const network: Network = resolveNetwork(
  {
    ...sepolia,
    quotes: sepolia.quotes.map(
      (q): QuoteConfig =>
        q.symbol === 'STRK' ? { ...q, usd: { source: 'pool', poolKey: REF_KEY } } : q,
    ),
  },
  {},
);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

describe('quote USD sources', () => {
  it('agree between the handlers and the API on the same stored state', async () => {
    const db = await createTestDb();
    dbs.push(db);
    const sqrt = Q128 / 9_000_000n;
    await db.insert(pools).values({
      poolId: poolId(REF_KEY),
      ...REF_KEY,
      kind: 'reference',
      sqrtRatio: sqrt,
      tick: 0n,
      updatedBlock: 50,
    });
    await db.insert(swaps).values({
      txHash: felt(0x7000),
      eventIndex: 0,
      txIndex: 1,
      blockNumber: 50,
      ts: 1_700_000_050,
      poolId: poolId(REF_KEY),
      token: STRK,
      trader: ZERO_FELT,
      side: 'sell',
      memeAmount: 10n ** 18n,
      quoteAmount: 1n,
      priceQuoteRay: 0n,
      priceUsdRay: 0n,
      volumeUsdRay: 0n,
      sqrtRatioAfter: sqrt,
      tickAfter: 0n,
      liquidityAfter: 1n,
      viaTradeRouter: false,
    });
    const book = new PoolPriceBook(network);
    await book.load(db);
    const strk = network.quotes.find((q) => q.symbol === 'STRK');
    if (strk === undefined) throw new Error('no STRK');
    const answer = await createQuoteUsdAt(network)(strk, 50, db);
    expect(answer?.priceRay).toBe(createQuoteUsd(network, book)(STRK, 51));
  });
});
