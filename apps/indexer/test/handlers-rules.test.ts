/**
 * Handler rules the smoke replay does not reach: a launch whose meme is token0, transfers that
 * move nothing, and a range whose `prepare` fails.
 */
import { loadNetwork, mulDiv, type PoolKey, RAY } from '@starkets/chain';
import {
  balances,
  type ClosableDb,
  createTestDb,
  indexerState,
  swaps,
  tokens,
  transfers,
  ZERO_FELT,
} from '@starkets/db';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createHandlers } from '../src/handlers/index.ts';
import { createPoller, type Handler, type Poller } from '../src/poller.ts';
import { staticQuoteUsd } from '../src/prices.ts';
import { createRpc } from '../src/rpc.ts';
import { ekuboSwapped, poolInitialized, tokenLaunched } from './events.ts';
import { FakeChain, felt, SMOKE_TOKEN, transferEvent } from './fake-rpc.ts';
import { indexToHead } from './harness.ts';
import { LaunchViews, poolFee } from './launches.ts';
import { DEPLOYER, SMOKE_LAUNCH, STRK, smokeChain } from './smoke.ts';
import { dumpTables } from './tables.ts';

const network = loadNetwork('sepolia', {});
const quoteUsdRay = staticQuoteUsd(network);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function pollerFor(
  chain: FakeChain,
  extra: Handler[] = [],
): Promise<{ db: ClosableDb; poller: Poller; handlers: Handler[] }> {
  const db = await createTestDb();
  dbs.push(db);
  const handlers = [...createHandlers({ network, quoteUsdRay }), ...extra];
  const rpc = createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });
  return { db, poller: createPoller({ rpc, db, network, handlers }), handlers };
}

const balanceOf = async (db: ClosableDb, account: string) => {
  const [row] = await db.select().from(balances).where(eq(balances.account, account));
  return row?.amount;
};

describe('a launch whose meme is token0', () => {
  // Below STRK, so the meme sorts first and its price is the pool price itself.
  const MEME = `0x01${'ab'.repeat(31)}`;
  const spec = {
    ...SMOKE_LAUNCH,
    token: MEME,
    memeIsToken0: true,
    positionId: 9n,
    devBuyOut: 0n,
  };
  const key: PoolKey = {
    token0: MEME,
    token1: STRK,
    fee: poolFee(spec.taxBps),
    tickSpacing: 1000n,
    extension: ZERO_FELT,
  };

  it('reads side, amounts and price from the token0 side of the deltas', async () => {
    const chain = new FakeChain(network.deploymentBlock - 1);
    new LaunchViews(chain, network).add({
      spec,
      name: 'First',
      symbol: 'FIRST',
      metadataUri: '',
      payoutWallet: DEPLOYER,
      poolKey: key,
      bounds: { lower: 0n, upper: 88722000n },
    });
    // sqrt price 2^127 in Q128: one whole meme costs a quarter STRK.
    const half = 2n ** 127n;
    chain.addBlock({
      events: [poolInitialized(network, key, 0n, 2n ** 128n), tokenLaunched(network, spec)],
    });
    chain.addBlock({
      events: [
        // The pool pays 4000 meme out for 1000 STRK in: a buy.
        ekuboSwapped(network, key, {
          delta0: -4000n * 10n ** 18n,
          delta1: 1000n * 10n ** 18n,
          sqrtRatioAfter: half,
          tickAfter: -13863n,
          liquidityAfter: 10n ** 24n,
        }),
        // The pool takes 400 meme in and pays 99 STRK out: a sell.
        ekuboSwapped(network, key, {
          delta0: 400n * 10n ** 18n,
          delta1: -99n * 10n ** 18n,
          sqrtRatioAfter: half,
          tickAfter: -13863n,
          liquidityAfter: 10n ** 24n,
        }),
      ],
    });
    const { db, poller } = await pollerFor(chain);
    await indexToHead(poller);

    const [token] = await db.select().from(tokens);
    expect(token).toMatchObject({ address: MEME, memeIsToken0: true });
    const priceQuoteRay = RAY / 4n;
    const priceUsdRay = mulDiv(priceQuoteRay, quoteUsdRay(STRK, chain.head), RAY);
    const rows = await db.select().from(swaps).orderBy(asc(swaps.eventIndex));
    expect(rows).toEqual([
      expect.objectContaining({
        token: MEME,
        side: 'buy',
        memeAmount: 4000n * 10n ** 18n,
        quoteAmount: 1000n * 10n ** 18n,
        priceQuoteRay,
        priceUsdRay,
      }),
      expect.objectContaining({
        token: MEME,
        side: 'sell',
        memeAmount: 400n * 10n ** 18n,
        quoteAmount: 99n * 10n ** 18n,
        priceQuoteRay,
        priceUsdRay,
      }),
    ]);
  });
});

describe('transfers that move nothing', () => {
  it('stores a self-transfer and leaves the balance as it was', async () => {
    const { chain } = smokeChain(network, 'launch');
    const { db, poller } = await pollerFor(chain);
    await indexToHead(poller);
    const before = await balanceOf(db, DEPLOYER);
    expect(before).toBeGreaterThan(0n);

    chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, DEPLOYER, DEPLOYER, 5n * 10n ** 18n)] });
    await indexToHead(poller);

    expect(await balanceOf(db, DEPLOYER)).toBe(before);
    const stored = await db.select().from(transfers).where(eq(transfers.blockNumber, chain.head));
    expect(stored).toEqual([
      expect.objectContaining({ from: DEPLOYER, to: DEPLOYER, amount: 5n * 10n ** 18n }),
    ]);
  });

  it('moves no balance or burned supply on zero-value transfers, and rebuilds the same', async () => {
    const { chain } = smokeChain(network, 'launch');
    const { db, poller, handlers } = await pollerFor(chain);
    await indexToHead(poller);
    const balancesBefore = await db.select().from(balances);
    const [tokenBefore] = await db.select().from(tokens);

    chain.addBlock({
      events: [
        transferEvent(SMOKE_TOKEN, DEPLOYER, felt(0xa1), 0n),
        transferEvent(SMOKE_TOKEN, ZERO_FELT, felt(0xa2), 0n),
        transferEvent(SMOKE_TOKEN, DEPLOYER, ZERO_FELT, 0n),
      ],
    });
    await indexToHead(poller);

    const after = await db.select().from(balances);
    expect(after.filter((b) => b.account === ZERO_FELT)).toEqual([]);
    // New recipients get a row at zero, as any account a transfer touches does.
    expect(after.filter((b) => b.amount !== 0n)).toEqual(
      balancesBefore.filter((b) => b.amount !== 0n),
    );
    const [tokenAfter] = await db.select().from(tokens);
    expect(tokenAfter?.burned).toBe(tokenBefore?.burned);

    const indexed = await dumpTables(db);
    await db.transaction(async (tx) => {
      for (const h of handlers) await h.rebuild(tx, chain.head);
    });
    expect(await dumpTables(db)).toEqual(indexed);
  });
});

describe('a failing prepare', () => {
  it('commits nothing: the cursor and every table stay as they were', async () => {
    const { chain } = smokeChain(network, 'buy');
    let armed = false;
    const tripwire: Handler = {
      addresses: () => [],
      async prepare() {
        if (armed) throw new Error('prepare tripwire');
      },
      async handle() {},
      async rebuild() {},
    };
    const { db, poller } = await pollerFor(chain, [tripwire]);
    await indexToHead(poller);
    const tables = await dumpTables(db);
    const cursor = async () =>
      (await db.select().from(indexerState)).map((s) => [s.cursorBlock, s.cursorHash]);
    const before = await cursor();

    chain.addBlock({ events: [transferEvent(SMOKE_TOKEN, DEPLOYER, felt(0xa1), 10n ** 18n)] });
    armed = true;
    await expect(poller.step()).rejects.toThrow('prepare tripwire');
    expect(await cursor()).toEqual(before);
    expect(await dumpTables(db)).toEqual(tables);
  });
});
