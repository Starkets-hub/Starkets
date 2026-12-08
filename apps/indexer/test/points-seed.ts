/**
 * Seeded rows for the Points tests: launch, entry and reference pools, swaps, positions and the
 * indexed cursor the Points job anchors on. Times are unix seconds from `T0`, a UTC midnight.
 */
import {
  fromDecimalString,
  NETWORK_CONFIGS,
  type Network,
  type PoolKey,
  poolId,
  RAY,
  resolveNetwork,
} from '@starkets/chain';
import {
  blocks,
  type ClosableDb,
  createTestDb,
  type Db,
  indexerState,
  pointsLedger,
  pools,
  positionTransfers,
  positionUpdates,
  swaps,
  tokens,
  ZERO_FELT,
} from '@starkets/db';
import { afterEach } from 'vitest';
import { felt } from './fake-rpc.ts';

/** 2026-01-01T00:00:00Z. */
export const T0 = 1_767_225_600;
export const HOUR = 3600;
export const DAY = 86_400;

export const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
export const STOCK = `0x06${'cd'.repeat(31)}`;
export const ENTRY_KEY: PoolKey = {
  token0: USDC,
  token1: STOCK,
  fee: 170141183460469235273462165868118016n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
export const ENTRY_POOL = poolId(ENTRY_KEY);

const [template] = NETWORK_CONFIGS.mainnet.stocks;
if (template === undefined) throw new Error('mainnet lists no stock');
/** Sepolia with one enrolled stock, so it has one official entry pool. */
export const network: Network = resolveNetwork(
  {
    ...NETWORK_CONFIGS.sepolia,
    stocks: [{ ...template, address: STOCK, entryPool: ENTRY_KEY }],
  },
  {},
);

export const CREATOR = felt(0xc0c0);
/** The token's payout wallet: the creator's other known address. */
export const PAYOUT = felt(0xfee0);
export const TOKEN = felt(0x7070);
export const LAUNCH_POOL = felt(0x9090);
export const REFERENCE_POOL = felt(0x9191);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

/** A migrated in-memory database with one launch token, its pool and a reference pool. */
export async function seededDb(): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  await db.insert(tokens).values({
    address: TOKEN,
    creator: CREATOR,
    quote: USDC,
    name: 'Seeded',
    symbol: 'SEED',
    metadataUri: '',
    taxBps: 100,
    creatorWalletBps: 5000,
    payoutWallet: PAYOUT,
    guardSeconds: 600,
    launchedAt: T0 - DAY,
    launchBlock: 1,
    positionId: 1n,
    poolId: LAUNCH_POOL,
    memeIsToken0: false,
    initialTick: 0n,
    devBuyOut: 0n,
    viaAgent: false,
  });
  await addPool(db, LAUNCH_POOL, 'launch');
  await addPool(db, REFERENCE_POOL, 'reference');
  return db;
}

export async function addPool(
  db: Db,
  id: string,
  kind: 'launch' | 'entry' | 'reference',
  state: Partial<typeof pools.$inferInsert> = {},
): Promise<void> {
  await db.insert(pools).values({
    poolId: id,
    token0: USDC,
    token1: kind === 'entry' ? STOCK : TOKEN,
    fee: 0n,
    tickSpacing: 1000n,
    extension: ZERO_FELT,
    kind,
    ...state,
  });
}

/** A USD amount as RAY: `usd('1234.56')`. */
export const usd = (amount: string): bigint => fromDecimalString(amount, RAY);

/** The block the seeded rows at `ts` sit in: one block per second from block 1000 at `T0`. */
export const blockAt = (ts: number): number => ts - T0 + 1000;

let seq = 0;
const nextTx = () => felt(0xa000_0000 + seq++);

export interface SeedSwap {
  ts: number;
  trader: string;
  volumeUsdRay: bigint;
  pool?: string;
  token?: string;
  block?: number;
  /** Pool state after the swap. */
  sqrtRatio?: bigint;
  tick?: bigint;
}

export async function addSwap(db: Db, s: SeedSwap): Promise<void> {
  await db.insert(swaps).values({
    txHash: nextTx(),
    eventIndex: 0,
    txIndex: 0,
    blockNumber: s.block ?? blockAt(s.ts),
    ts: s.ts,
    poolId: s.pool ?? LAUNCH_POOL,
    token: s.token ?? TOKEN,
    trader: s.trader,
    side: 'buy',
    memeAmount: 1n,
    quoteAmount: 1n,
    priceQuoteRay: 0n,
    priceUsdRay: 0n,
    volumeUsdRay: s.volumeUsdRay,
    sqrtRatioAfter: s.sqrtRatio ?? 2n ** 128n,
    tickAfter: s.tick ?? 0n,
    liquidityAfter: 1n,
    viaTradeRouter: false,
  });
}

export async function addPositionUpdate(
  db: Db,
  u: { ts: number; positionId: bigint; lower: bigint; upper: bigint; delta: bigint; pool?: string },
): Promise<void> {
  await db.insert(positionUpdates).values({
    txHash: nextTx(),
    eventIndex: 0,
    txIndex: 0,
    blockNumber: blockAt(u.ts),
    ts: u.ts,
    positionId: u.positionId,
    poolId: u.pool ?? ENTRY_POOL,
    lowerTick: u.lower,
    upperTick: u.upper,
    liquidityDelta: u.delta,
  });
}

export async function addPositionTransfer(
  db: Db,
  t: { ts: number; positionId: bigint; from: string; to: string },
): Promise<void> {
  await db.insert(positionTransfers).values({
    txHash: nextTx(),
    eventIndex: 0,
    txIndex: 0,
    blockNumber: blockAt(t.ts),
    ts: t.ts,
    positionId: t.positionId,
    from: t.from,
    to: t.to,
  });
}

/** Stores the block at `ts` with a deterministic hash, as the poller keeps recent blocks. */
export async function storeBlock(db: Db, ts: number): Promise<{ number: number; hash: string }> {
  const number = blockAt(ts);
  const hash = felt(0xb10c_0000 + number);
  await db
    .insert(blocks)
    .values({ number, hash, parentHash: felt(0xb10c_0000 + number - 1), timestamp: ts })
    .onConflictDoNothing();
  return { number, hash };
}

/** Records the block at `ts` as the committed cursor, as the poller does. */
export async function indexedTo(db: Db, ts: number): Promise<void> {
  const { number, hash } = await storeBlock(db, ts);
  const fields = { cursorBlock: number, cursorHash: hash, headBlock: number, updatedAt: ts };
  await db
    .insert(indexerState)
    .values({ network: network.name, ...fields })
    .onConflictDoUpdate({ target: indexerState.network, set: fields });
}

/** Ledger rows as `account kind epoch ref amount` strings, sorted, for exact comparisons. */
export async function ledger(db: Db): Promise<string[]> {
  const rows = await db.select().from(pointsLedger);
  return rows
    .map((r) => `${r.account} ${r.kind} ${r.epochStart - T0} ${r.ref} ${r.amountMicro}`)
    .sort();
}

/** Sum of an account's micro-points of one kind. */
export async function totalMicro(db: Db, account: string, kind: string): Promise<bigint> {
  const rows = await db.select().from(pointsLedger);
  return rows
    .filter((r) => r.account === account && r.kind === kind)
    .reduce((sum, r) => sum + r.amountMicro, 0n);
}
