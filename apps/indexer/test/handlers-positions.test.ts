/**
 * Positions NFTs in an entry pool: liquidity that predates indexing, and owners that must not
 * depend on how the chain is cut into ranges.
 */
import { NETWORK_CONFIGS, type Network, type PoolKey, resolveNetwork } from '@starkets/chain';
import {
  type ClosableDb,
  createTestDb,
  indexerState,
  positions,
  positionTransfers,
  positionUpdates,
  ZERO_FELT,
} from '@starkets/db';
import { afterEach, describe, expect, it } from 'vitest';
import { createHandlers } from '../src/handlers/index.ts';
import { rebuildPositions } from '../src/handlers/positions.ts';
import { createPoller } from '../src/poller.ts';
import { PoolPriceBook } from '../src/pool-price-book.ts';
import { staticQuoteUsd } from '../src/prices.ts';
import { createRpc } from '../src/rpc.ts';
import { nftTransfer, positionUpdated } from './events.ts';
import { FakeChain, felt } from './fake-rpc.ts';
import { indexToHead } from './harness.ts';
import { dumpTables } from './tables.ts';

const sepolia = NETWORK_CONFIGS.sepolia;
const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
const STOCK = `0x06${'cd'.repeat(31)}`;
const ENTRY_KEY: PoolKey = {
  token0: USDC,
  token1: STOCK,
  fee: 170141183460469235273462165868118016n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
const [template] = NETWORK_CONFIGS.mainnet.stocks;
if (template === undefined) throw new Error('mainnet lists no stock');
// Sepolia with one enrolled stock, so its entry pool is followed.
const network: Network = resolveNetwork(
  { ...sepolia, stocks: [{ ...template, address: STOCK, entryPool: ENTRY_KEY }] },
  {},
);
const BOUNDS = { lower: -1000n, upper: 1000n };
const LP = felt(0x1f);
const BUYER = felt(0x2f);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function indexChain(chain: FakeChain, maxRange = 2000): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  // The static source prices nothing from pools; the book only satisfies the Ekubo handler.
  const poolPrices = new PoolPriceBook(network);
  const handlers = createHandlers({ network, quoteUsdRay: staticQuoteUsd(network), poolPrices });
  const rpc = createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });
  await indexToHead(createPoller({ rpc, db, network, handlers, maxRange }));
  return db;
}

describe('positions', () => {
  it('keeps a withdrawal of liquidity deposited before indexing raw, and indexes on', async () => {
    const chain = new FakeChain(network.deploymentBlock - 1);
    // NFT 500 was minted and funded before the start block: only its withdrawal is seen.
    chain.addBlock({ events: [positionUpdated(network, ENTRY_KEY, 500n, BOUNDS, -(10n ** 18n))] });
    chain.addBlock();
    const db = await indexChain(chain);

    const [state] = await db.select().from(indexerState);
    expect(state?.cursorBlock).toBe(chain.head);
    expect(await db.select().from(positionUpdates)).toEqual([
      expect.objectContaining({ positionId: 500n, liquidityDelta: -(10n ** 18n) }),
    ]);
    expect(await db.select().from(positions)).toEqual([]);

    // A rebuild derives from the same stored rows, so it skips the position too.
    await db.transaction((tx) => rebuildPositions(tx));
    expect(await db.select().from(positions)).toEqual([]);
  });

  it('ends with the same tables whatever the range size, owners included', async () => {
    const chain = new FakeChain(network.deploymentBlock - 1);
    // Minted in one block, funded in the next: a range boundary can fall between them.
    chain.addBlock({ events: [nftTransfer(network, ZERO_FELT, LP, 600n)] });
    chain.addBlock({
      events: [positionUpdated(network, ENTRY_KEY, 600n, BOUNDS, 5n * 10n ** 18n)],
    });
    chain.addBlock({
      events: [positionUpdated(network, ENTRY_KEY, 600n, BOUNDS, -2n * 10n ** 18n)],
    });
    chain.addBlock({ events: [nftTransfer(network, LP, BUYER, 600n)] });
    chain.addBlock();

    const narrow = await indexChain(chain, 1);
    const wide = await indexChain(chain, 1000);
    expect(await dumpTables(narrow)).toEqual(await dumpTables(wide));
    expect(await narrow.select().from(positions)).toEqual([
      {
        positionId: 600n,
        poolId: expect.any(String),
        owner: BUYER,
        lowerTick: BOUNDS.lower,
        upperTick: BOUNDS.upper,
        liquidity: 3n * 10n ** 18n,
      },
    ]);
    expect(await narrow.select().from(positionTransfers)).toHaveLength(2);
  });
});
