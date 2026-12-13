/**
 * Synthetic rows and an app over them. Times are unix seconds around `NOW`, a weekday
 * afternoon in New York; the stubbed Hermes answers for the one listed stock, and no test
 * touches the network. The app trusts `CF-IPCountry` as it does behind Cloudflare, and `get`
 * asks from `OPEN_COUNTRY` unless a test says otherwise.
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
  balances,
  type ClosableDb,
  candles,
  createTestDb,
  type Db,
  indexerState,
  moderation,
  pools,
  positionTransfers,
  positionUpdates,
  quoteConfigs,
  swaps,
  type TokenFlag,
  tokens,
  ZERO_FELT,
} from '@starkets/db';
import type { FetchFn } from '@starkets/market';
import { afterEach } from 'vitest';
import { type ApiDeps, createApp } from '../src/app.ts';
import { parseGeoPolicy } from '../src/config.ts';

/** 2026-01-14T19:30:00Z, a Wednesday: 14:30 in New York, the NYSE core session is open. */
export const NOW = 1_768_419_000;
export const HOUR = 3600;
export const DAY = 86_400;
export const Q128 = 2n ** 128n;

export const felt = (n: number | bigint): string => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
export const usd = (amount: string): bigint => fromDecimalString(amount, RAY);

export const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
export const USDC = '0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343';
export const STOCK = `0x06${'cd'.repeat(31)}`;
export const ENTRY_KEY: PoolKey = {
  token0: USDC,
  token1: STOCK,
  fee: 0n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
export const ENTRY_POOL = poolId(ENTRY_KEY);
export const AAPL_FEED = '49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688';

const aapl = NETWORK_CONFIGS.mainnet.stocks.find((s) => s.ticker === 'AAPL');
if (aapl === undefined) throw new Error('mainnet lists no AAPL');
/** Sepolia with AAPL enrolled, so it has one stock quote and one official entry pool. */
export const network: Network = resolveNetwork(
  { ...NETWORK_CONFIGS.sepolia, stocks: [{ ...aapl, address: STOCK, entryPool: ENTRY_KEY }] },
  {},
);

export const IPFS_GATEWAY = 'https://gateway.test/ipfs/';

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

/** A migrated database the current test owns, indexed to block 1000 five seconds ago. */
export async function freshDb(state: { updatedAt?: number } = {}): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  await setIndexed(db, {
    cursorBlock: 1000,
    headBlock: 1003,
    updatedAt: state.updatedAt ?? NOW - 5,
  });
  return db;
}

/** Closes `db` when the test ends; for databases built elsewhere. */
export function own(db: ClosableDb): ClosableDb {
  dbs.push(db);
  return db;
}

export async function setIndexed(
  db: Db,
  s: { cursorBlock: number; headBlock: number; updatedAt: number },
  name: Network['name'] = network.name,
): Promise<void> {
  await db
    .insert(indexerState)
    .values({ network: name, cursorHash: null, ...s })
    .onConflictDoUpdate({ target: indexerState.network, set: s });
}

/** Hermes answering AAPL at `price` (8 decimals), counting the requests it serves. */
export function hermes(price = '25012345678', publishTime = NOW - 2): FetchFn & { calls: number } {
  const stub = async (url: string) => {
    stub.calls++;
    if (!url.includes(AAPL_FEED)) return new Response('{}', { status: 404 });
    const body = {
      parsed: [{ id: AAPL_FEED, price: { price, expo: -8, publish_time: publishTime, conf: '1' } }],
    };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  stub.calls = 0;
  return stub;
}

/** The default lists, with `CF-IPCountry` trusted as behind Cloudflare. */
export const TRUSTED_GEO = parseGeoPolicy({ TRUST_CF_HEADER: 'true' });

/** A country where the whole API, stocks included, is open. */
export const OPEN_COUNTRY = 'SG';

export function appFor(db: Db, deps: Partial<ApiDeps> = {}) {
  return createApp({
    db,
    network,
    now: () => NOW * 1000,
    hermesFetch: hermes(),
    ipfsGateway: IPFS_GATEWAY,
    geo: TRUSTED_GEO,
    ...deps,
  });
}

/** GETs `path` with `headers`, from `OPEN_COUNTRY` by default, and parses the JSON body. */
export async function get(
  app: ReturnType<typeof createApp>,
  path: string,
  headers: Record<string, string> = { 'CF-IPCountry': OPEN_COUNTRY },
): Promise<{
  status: number;
  headers: Headers;
  body: Record<string, unknown> & { data?: unknown };
}> {
  const res = await app.request(path, { headers });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

export interface SeedToken {
  address: string;
  quote?: string;
  creator?: string;
  payoutWallet?: string;
  name?: string;
  symbol?: string;
  /** 100 (1%) by default. */
  taxBps?: number;
  launchedAt?: number;
  memeIsToken0?: boolean;
  initialTick?: bigint;
  /** Launch pool state; omitted leaves the pool uninitialised. */
  sqrtRatio?: bigint;
  tick?: bigint;
  graduatedAt?: number;
  burned?: bigint;
  flags?: TokenFlag[];
  metadata?: (typeof tokens.$inferInsert)['metadata'];
  viaAgent?: boolean;
}

/**
 * A synthetic launch token address. It sorts above every quote, so the meme is token1 of its
 * pool and its price is `2^256 * 10^18 / (sqrt^2 * 10^quoteDecimals)` quote per meme.
 */
export const meme = (n: number): string => felt((0x7ffn << 240n) + BigInt(n));

/** The launch pool id of a seeded token. */
export const launchPool = (token: string): string => felt(BigInt(token) - (0x7f0n << 240n));

export async function addToken(db: Db, t: SeedToken): Promise<void> {
  const quote = t.quote ?? USDC;
  const taxBps = t.taxBps ?? 100;
  await db.insert(tokens).values({
    address: t.address,
    creator: t.creator ?? felt(0xc0c0),
    quote,
    name: t.name ?? 'Seeded',
    symbol: t.symbol ?? 'SEED',
    metadataUri: '',
    metadata: t.metadata ?? null,
    taxBps,
    creatorWalletBps: 5000,
    payoutWallet: t.payoutWallet ?? felt(0xfee0),
    guardSeconds: 600,
    launchedAt: t.launchedAt ?? NOW - DAY,
    launchBlock: 900,
    positionId: 7n,
    poolId: launchPool(t.address),
    memeIsToken0: t.memeIsToken0 ?? BigInt(t.address) < BigInt(quote),
    initialTick: t.initialTick ?? 0n,
    devBuyOut: 0n,
    viaAgent: t.viaAgent ?? false,
    graduatedAt: t.graduatedAt ?? null,
    burned: t.burned ?? 0n,
    flags: t.flags ?? [],
  });
  const [token0, token1] =
    BigInt(quote) < BigInt(t.address) ? [quote, t.address] : [t.address, quote];
  await db.insert(pools).values({
    poolId: launchPool(t.address),
    token0,
    token1,
    // As the Launcher builds it: the tax as a 0.128 fixed-point fee, floored.
    fee: (BigInt(taxBps) << 128n) / 10_000n,
    tickSpacing: 1000n,
    extension: ZERO_FELT,
    kind: 'launch',
    initialSqrtRatio: t.sqrtRatio ?? null,
    initialTick: t.sqrtRatio === undefined ? null : (t.tick ?? 0n),
    createdBlock: t.sqrtRatio === undefined ? null : 900,
    sqrtRatio: t.sqrtRatio ?? null,
    tick: t.sqrtRatio === undefined ? null : (t.tick ?? 0n),
    updatedBlock: t.sqrtRatio === undefined ? null : 900,
  });
}

export async function moderate(db: Db, token: string, status: 'hidden' | 'flagged') {
  await db.insert(moderation).values({ token, status, reason: 'test', updatedAt: NOW - HOUR });
}

let seq = 0;
const nextTx = () => felt(0xa000_0000 + seq++);

export interface SeedSwap {
  token: string;
  ts: number;
  pool?: string;
  block?: number;
  txIndex?: number;
  trader?: string;
  side?: 'buy' | 'sell';
  memeAmount?: bigint;
  quoteAmount?: bigint;
  priceQuoteRay?: bigint;
  priceUsdRay?: bigint;
  volumeUsdRay?: bigint;
  sqrtRatio?: bigint;
  viaTradeRouter?: boolean;
}

export async function addSwap(db: Db, s: SeedSwap): Promise<string> {
  const txHash = nextTx();
  await db.insert(swaps).values({
    txHash,
    eventIndex: 0,
    txIndex: s.txIndex ?? 0,
    blockNumber: s.block ?? 950,
    ts: s.ts,
    poolId: s.pool ?? launchPool(s.token),
    token: s.token,
    trader: s.trader ?? felt(0x7a7a),
    side: s.side ?? 'buy',
    memeAmount: s.memeAmount ?? 10n ** 18n,
    quoteAmount: s.quoteAmount ?? 10n ** 6n,
    priceQuoteRay: s.priceQuoteRay ?? RAY,
    priceUsdRay: s.priceUsdRay ?? RAY,
    volumeUsdRay: s.volumeUsdRay ?? RAY,
    sqrtRatioAfter: s.sqrtRatio ?? Q128,
    tickAfter: 0n,
    liquidityAfter: 1n,
    viaTradeRouter: s.viaTradeRouter ?? false,
  });
  return txHash;
}

export interface SeedCandle {
  token: string;
  bucketStart: number;
  interval?: (typeof candles.$inferInsert)['interval'];
  currency?: 'usd' | 'quote';
  open?: bigint;
  high?: bigint;
  low?: bigint;
  close: bigint;
  volume?: bigint;
  trades?: number;
}

export async function addCandle(db: Db, c: SeedCandle): Promise<void> {
  await db.insert(candles).values({
    token: c.token,
    currency: c.currency ?? 'usd',
    interval: c.interval ?? '1h',
    bucketStart: c.bucketStart,
    openRay: c.open ?? c.close,
    highRay: c.high ?? c.close,
    lowRay: c.low ?? c.close,
    closeRay: c.close,
    volumeRay: c.volume ?? 0n,
    trades: c.trades ?? 1,
  });
}

export async function addBalance(db: Db, token: string, account: string, amount: bigint) {
  await db.insert(balances).values({ token, account, amount });
}

/**
 * A reference pool of `token` against STRK, as the indexer stores the pools it follows only to
 * price quotes. Its swaps are real rows that market figures must leave out by pool kind.
 */
export async function addReferencePool(db: Db, poolId: string, token: string): Promise<void> {
  const [token0, token1] = BigInt(STRK) < BigInt(token) ? [STRK, token] : [token, STRK];
  await db.insert(pools).values({
    poolId,
    token0,
    token1,
    fee: 0n,
    tickSpacing: 1000n,
    extension: ZERO_FELT,
    kind: 'reference',
    initialSqrtRatio: Q128,
    initialTick: 0n,
    createdBlock: 800,
    sqrtRatio: Q128,
    tick: 0n,
    updatedBlock: 800,
  });
}

/** The entry pool at `sqrtRatio`, with the stock's QuoteRegistry config `enabled`. */
export async function addEntryPool(db: Db, sqrtRatio: bigint, enabled: boolean): Promise<void> {
  await db.insert(pools).values({
    poolId: ENTRY_POOL,
    ...ENTRY_KEY,
    kind: 'entry',
    initialSqrtRatio: sqrtRatio,
    initialTick: 0n,
    createdBlock: 800,
    sqrtRatio,
    tick: 0n,
    updatedBlock: 800,
  });
  await db.insert(quoteConfigs).values({
    txHash: nextTx(),
    eventIndex: 0,
    txIndex: 0,
    blockNumber: 800,
    ts: NOW - 30 * DAY,
    token: STOCK,
    event: 'executed',
    startTick: 0n,
    isStock: true,
    enabled,
  });
}

/** A QuoteRegistry event for `token`: an executed config, or the enable switch alone. */
export async function addQuoteConfig(
  db: Db,
  token: string,
  c:
    | { event: 'executed'; isStock: boolean; enabled: boolean; block: number; startTick?: bigint }
    | {
        event: 'enabled';
        enabled: boolean;
        block: number;
      },
): Promise<void> {
  await db.insert(quoteConfigs).values({
    txHash: nextTx(),
    eventIndex: 0,
    txIndex: 0,
    blockNumber: c.block,
    ts: NOW - 30 * DAY + c.block,
    token,
    event: c.event,
    startTick: c.event === 'executed' ? (c.startTick ?? 0n) : null,
    isStock: c.event === 'executed' ? c.isStock : null,
    enabled: c.enabled,
  });
}

/** A minted position in the entry pool holding `liquidity` over `[lower, upper)`. */
export async function addPosition(
  db: Db,
  p: { positionId: bigint; owner: string; lower: bigint; upper: bigint; liquidity: bigint },
): Promise<void> {
  const base = { eventIndex: 0, txIndex: 0, blockNumber: 810, ts: NOW - 20 * DAY };
  await db.insert(positionTransfers).values({
    ...base,
    txHash: nextTx(),
    positionId: p.positionId,
    from: ZERO_FELT,
    to: p.owner,
  });
  await db.insert(positionUpdates).values({
    ...base,
    txHash: nextTx(),
    positionId: p.positionId,
    poolId: ENTRY_POOL,
    lowerTick: p.lower,
    upperTick: p.upper,
    liquidityDelta: p.liquidity,
  });
}
