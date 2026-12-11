/**
 * Launcher graduation, FeeRouter and QuoteRegistry events, and the FeeRouter state read over
 * RPC into `protocol_config`.
 */
import { loadNetwork } from '@starkets/chain';
import {
  buybackBurns,
  type ClosableDb,
  createTestDb,
  feeWallets,
  graduationEvents,
  protocolConfig,
  protocolSplits,
  quoteConfigs,
  tokens,
  ZERO_FELT,
} from '@starkets/db';
import { asc } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createHandlers } from '../src/handlers/index.ts';
import { seedProtocolConfig } from '../src/handlers/protocol-config.ts';
import { createPoller, type Poller } from '../src/poller.ts';
import { staticQuoteUsd } from '../src/prices.ts';
import { createRpc } from '../src/rpc.ts';
import {
  buybackBurned,
  feeWalletsUpdated,
  gradArmed,
  gradReset,
  graduated,
  platformTokenSet,
  quoteEnabled,
  quoteExecuted,
  split,
  stageAdvanced,
  u256,
} from './events.ts';
import { type FakeChain, felt, SMOKE_TOKEN, transferEvent } from './fake-rpc.ts';
import { indexToHead } from './harness.ts';
import { DEPLOYER, STRK, smokeChain } from './smoke.ts';

const network = loadNetwork('sepolia', {});
const USDC = network.quotes.find((q) => q.symbol === 'USDC')?.address ?? '';

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

const rpcFor = (chain: FakeChain) =>
  createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });

async function pollerFor(chain: FakeChain): Promise<{ db: ClosableDb; poller: Poller }> {
  const db = await createTestDb();
  dbs.push(db);
  const handlers = createHandlers({ network, quoteUsdRay: staticQuoteUsd(network) });
  return { db, poller: createPoller({ rpc: rpcFor(chain), db, network, handlers }) };
}

/**
 * Serves the FeeRouter views. Each answer depends on the block, as the chain's state does:
 * wallets and the platform token change at `changeAt`, the stage and inflow grow with it.
 */
function serveFeeRouter(chain: FakeChain, changeAt: number) {
  const after = (n: number) => n >= changeAt;
  chain.onCall(network.feeRouter, 'treasury', (_, n) => [after(n) ? felt(0x72) : felt(0x71)]);
  chain.onCall(network.feeRouter, 'growth', (_, n) => [after(n) ? felt(0x92) : felt(0x91)]);
  chain.onCall(network.feeRouter, 'stage', (_, n) => [felt(after(n) ? 2 : 1)]);
  chain.onCall(network.feeRouter, 'treasury_inflow_usdc', (_, n) =>
    u256(after(n) ? 2n ** 130n + 5n : 0n),
  );
  chain.onCall(network.feeRouter, 'platform_token', (_, n) => [after(n) ? SMOKE_TOKEN : ZERO_FELT]);
}

describe('graduation', () => {
  it('arms, resets and graduates a token from its launcher events', async () => {
    const { chain } = smokeChain(network, 'launch');
    const { db, poller } = await pollerFor(chain);
    chain.addBlock({ events: [gradArmed(network, SMOKE_TOKEN, 1_765_100_000n)] });
    chain.addBlock({ events: [gradReset(network, SMOKE_TOKEN)] });
    await indexToHead(poller);
    const grad = async () =>
      (await db.select({ a: tokens.gradArmedAt, g: tokens.graduatedAt }).from(tokens))[0];
    expect(await grad()).toEqual({ a: null, g: null });

    chain.addBlock({ events: [gradArmed(network, SMOKE_TOKEN, 1_765_200_000n)] });
    await indexToHead(poller);
    expect(await grad()).toEqual({ a: 1_765_200_000, g: null });

    chain.addBlock({ events: [graduated(network, SMOKE_TOKEN, 1_765_200_600n)] });
    await indexToHead(poller);
    expect(await grad()).toEqual({ a: 1_765_200_000, g: 1_765_200_600 });
    const kinds = await db
      .select({ kind: graduationEvents.kind, at: graduationEvents.at })
      .from(graduationEvents)
      .orderBy(asc(graduationEvents.blockNumber));
    expect(kinds).toEqual([
      { kind: 'armed', at: 1_765_100_000 },
      { kind: 'reset', at: null },
      { kind: 'armed', at: 1_765_200_000 },
      { kind: 'graduated', at: 1_765_200_600 },
    ]);
  });
});

describe('quote registry', () => {
  it('stores executed configs and enabled switches in chain order', async () => {
    const { chain } = smokeChain(network, 'launch');
    chain.addBlock({
      events: [
        quoteExecuted(network, USDC, -276324000n, false, true),
        quoteEnabled(network, USDC, false),
      ],
    });
    const { db, poller } = await pollerFor(chain);
    await indexToHead(poller);

    const rows = await db.select().from(quoteConfigs).orderBy(asc(quoteConfigs.eventIndex));
    expect(rows).toEqual([
      expect.objectContaining({
        token: USDC,
        event: 'executed',
        startTick: -276324000n,
        isStock: false,
        enabled: true,
      }),
      expect.objectContaining({
        token: USDC,
        event: 'enabled',
        startTick: null,
        isStock: null,
        enabled: false,
      }),
    ]);
  });
});

describe('fee router', () => {
  it('stores splits and buyback burns', async () => {
    const { chain } = smokeChain(network, 'launch');
    // A split refreshes `protocol_config`, so the FeeRouter views must answer.
    serveFeeRouter(chain, chain.head + 1);
    chain.addBlock({
      events: [
        split(network, 1, 4n * 10n ** 6n, 35n * 10n ** 5n, 25n * 10n ** 5n),
        buybackBurned(network, SMOKE_TOKEN, STRK, 2997000000000000n, 39n * 10n ** 18n),
      ],
    });
    const { db, poller } = await pollerFor(chain);
    await indexToHead(poller);

    expect(await db.select().from(protocolSplits)).toEqual([
      expect.objectContaining({
        stage: 1,
        buyback: 4n * 10n ** 6n,
        treasury: 35n * 10n ** 5n,
        growth: 25n * 10n ** 5n,
      }),
    ]);
    expect(await db.select().from(buybackBurns)).toEqual([
      expect.objectContaining({
        token: SMOKE_TOKEN,
        tokenIn: STRK,
        amountIn: 2997000000000000n,
        burned: 39n * 10n ** 18n,
      }),
    ]);
  });

  it('reads the FeeRouter state at the range end after a wallet, stage or platform change', async () => {
    const { chain } = smokeChain(network, 'launch');
    const { db, poller } = await pollerFor(chain);
    await indexToHead(poller);
    expect(chain.calls.get('starknet_call') ?? 0).toBe(4); // the launch views only

    serveFeeRouter(chain, chain.head + 1);
    chain.addBlock({
      events: [
        feeWalletsUpdated(network, felt(0x72), felt(0x92)),
        stageAdvanced(network, 2n ** 130n),
        platformTokenSet(network, SMOKE_TOKEN),
      ],
    });
    chain.addEmptyBlocks(2);
    await indexToHead(poller);

    expect(await db.select().from(feeWallets)).toEqual([
      expect.objectContaining({ treasury: felt(0x72), growth: felt(0x92) }),
    ]);
    expect(await db.select().from(protocolConfig)).toEqual([
      {
        network: 'sepolia',
        treasury: felt(0x72),
        growth: felt(0x92),
        platformToken: SMOKE_TOKEN,
        stage: 2,
        treasuryInflowUsdc: 2n ** 130n + 5n,
        stageThresholdUsdc: 50_000_000_000n,
        updatedBlock: chain.head,
      },
    ]);
  });

  it('restores a FeeRouter state that a reorg orphaned in the rollback itself, read at the fork', async () => {
    const { chain } = smokeChain(network, 'launch');
    const { db, poller } = await pollerFor(chain);
    serveFeeRouter(chain, chain.head + 1);
    chain.addBlock({ events: [feeWalletsUpdated(network, felt(0x72), felt(0x92))] });
    chain.addBlock();
    await indexToHead(poller);
    const fork = chain.head - 2;
    expect(await db.select().from(protocolConfig)).toEqual([
      expect.objectContaining({ treasury: felt(0x72), updatedBlock: chain.head }),
    ]);

    // The new branch has no FeeRouter event, and no event at all after the fork.
    chain.fork(fork);
    chain.addEmptyBlocks(3);
    expect(await poller.step()).toEqual({ kind: 'reorg', fork });
    const restored = {
      network: 'sepolia',
      treasury: felt(0x71),
      growth: felt(0x91),
      platformToken: null,
      stage: 1,
      treasuryInflowUsdc: 0n,
      stageThresholdUsdc: 50_000_000_000n,
      updatedBlock: fork,
    };
    expect(await db.select().from(protocolConfig)).toEqual([restored]);

    // Quiet ranges after it leave the restored state as it is.
    await indexToHead(poller);
    expect(await db.select().from(protocolConfig)).toEqual([restored]);
  });

  it('reads nothing on a rollback that leaves the stored FeeRouter state in place', async () => {
    const { chain } = smokeChain(network, 'launch');
    const { db, poller } = await pollerFor(chain);
    serveFeeRouter(chain, chain.head + 1);
    chain.addBlock({ events: [feeWalletsUpdated(network, felt(0x72), felt(0x92))] });
    await indexToHead(poller);
    chain.addEmptyBlocks(3);
    await indexToHead(poller);
    const [before] = await db.select().from(protocolConfig);
    expect(before?.updatedBlock).toBe(chain.head - 3);
    const calls = chain.calls.get('starknet_call') ?? 0;

    chain.fork(chain.head - 1);
    chain.addEmptyBlocks(2);
    expect(await poller.step()).toMatchObject({ kind: 'reorg' });
    expect(await db.select().from(protocolConfig)).toEqual([before]);
    expect(chain.calls.get('starknet_call') ?? 0).toBe(calls);
  });

  it('reads the FeeRouter state again after a split, which moves the treasury inflow', async () => {
    const { chain } = smokeChain(network, 'launch');
    const { db, poller } = await pollerFor(chain);
    await indexToHead(poller);

    serveFeeRouter(chain, chain.head + 1);
    chain.addBlock({
      events: [split(network, 1, 4n * 10n ** 6n, 35n * 10n ** 5n, 25n * 10n ** 5n)],
    });
    chain.addEmptyBlocks(2);
    await indexToHead(poller);

    expect(await db.select().from(protocolConfig)).toEqual([
      expect.objectContaining({ treasuryInflowUsdc: 2n ** 130n + 5n, updatedBlock: chain.head }),
    ]);
  });

  it('reads nothing for ranges without a FeeRouter config event', async () => {
    const { chain } = smokeChain(network);
    const { db, poller } = await pollerFor(chain);
    await indexToHead(poller);
    expect(chain.calls.get('starknet_call') ?? 0).toBe(4);
    expect(await db.select().from(protocolConfig)).toEqual([]);
  });
});

describe('seedProtocolConfig', () => {
  it('fills a missing row from the FeeRouter views, and leaves an existing one alone', async () => {
    const { chain } = smokeChain(network, 'launch');
    serveFeeRouter(chain, chain.head + 100);
    const db = await createTestDb();
    dbs.push(db);
    const rpc = rpcFor(chain);

    expect(await seedProtocolConfig(db, rpc, network, chain.head)).toBe(true);
    expect(await seedProtocolConfig(db, rpc, network, chain.head)).toBe(false);

    expect(await db.select().from(protocolConfig)).toEqual([
      {
        network: 'sepolia',
        treasury: felt(0x71),
        growth: felt(0x91),
        platformToken: null,
        stage: 1,
        treasuryInflowUsdc: 0n,
        stageThresholdUsdc: 50_000_000_000n,
        updatedBlock: chain.head,
      },
    ]);
  });
});
