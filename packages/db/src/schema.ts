/**
 * Starkets indexer schema (PostgreSQL, one database per network).
 *
 * Conventions, applied to every table:
 *
 * - **Amounts and on-chain integers** (u256/u128 amounts, fees, liquidity, sqrt ratios, position
 *   ids) are `numeric(78,0)`, which holds any u256 exactly, and map to TS `bigint`.
 * - **Prices and USD values** are RAY-scaled (10^27) integers stored as `numeric(78,0)` and named
 *   `*_ray`. SQL never sees a float or a decimal scale for money.
 * - **Ticks** are `bigint` (int8) and map to TS `bigint`, as the decoders produce them.
 * - **Points** are `numeric(38,6)` and map to TS `bigint` micro-points (value * 10^6), exposed as
 *   `amountMicro`.
 * - **Time** is `bigint` unix seconds (UTC) everywhere, mapped to TS `number`: block timestamps
 *   are u64 seconds on chain, the API takes and returns unix seconds, and candle buckets and
 *   Points epochs are integer arithmetic (`ts - ts % 3600`). No `timestamptz`, so neither driver
 *   parses dates and no time zone is ever involved.
 * - **Block numbers, indexes, bps and counts** are `bigint` or `integer` mapped to TS `number`;
 *   they stay far below 2^53.
 * - **Addresses and hashes** are `text` holding a normalised felt (`0x` + 64 lowercase hex
 *   digits, see `normalizeAddress` in `@starkets/chain`), enforced by a CHECK constraint.
 * - **Enumerations** are `text` with a CHECK constraint, so adding a value is a plain migration.
 *
 * Raw event tables (listed in `rawEventTables`) store one row per decoded event. Each is keyed by
 * `(tx_hash, event_index)`, so a replayed range inserts with `ON CONFLICT DO NOTHING` and never
 * counts an event twice. Each carries `block_number` with an index led by it, so a reorg rollback
 * (`DELETE ... WHERE block_number > $fork`) touches only the tail. `tx_index` and `event_index`
 * give the exact on-chain order inside a block, which rebuilding candles and "latest state"
 * queries need. Every other table except the operational ones (`indexer_state`, `blocks`,
 * `protocol_config`, `moderation`, `points_ledger`) is derived and can be rebuilt from raw rows.
 */
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------------------
// Column types
// ---------------------------------------------------------------------------------------

const INTEGER = /^-?\d+$/;
const DECIMAL6 = /^(-?)(\d+)(?:\.(\d{1,6}))?$/;
const MICRO = 1_000_000n;

/** Reads a driver value as a bigint, refusing anything that could have lost precision. */
export function integerFromDriver(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && INTEGER.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new TypeError(`expected an exact integer from the database, got ${String(value)}`);
}

/** `numeric(78,0)` as `bigint`: any u256 (and its negation) round-trips exactly. */
export const numeric78 = customType<{ data: bigint; driverData: string }>({
  dataType: () => 'numeric(78, 0)',
  toDriver: (value) => value.toString(),
  fromDriver: (value) => integerFromDriver(value),
});

/** Renders micro-points as a `numeric(38,6)` literal: `1234560000n` -> `1234.560000`. */
export function microToDecimal(micro: bigint): string {
  const sign = micro < 0n ? '-' : '';
  const abs = micro < 0n ? -micro : micro;
  return `${sign}${abs / MICRO}.${(abs % MICRO).toString().padStart(6, '0')}`;
}

/** Parses a `numeric(38,6)` value into micro-points: `1234.56` -> `1234560000n`. */
export function decimalToMicro(value: string): bigint {
  const m = DECIMAL6.exec(value);
  if (m === null) throw new TypeError(`expected a numeric(38,6) value, got ${value}`);
  const [, sign, whole = '0', frac = ''] = m;
  const abs = BigInt(whole) * MICRO + BigInt(frac.padEnd(6, '0'));
  return sign === '-' ? -abs : abs;
}

/** `numeric(38,6)` Points amount as `bigint` micro-points (value * 10^6). */
export const pointsMicro = customType<{ data: bigint; driverData: string }>({
  dataType: () => 'numeric(38, 6)',
  toDriver: (value) => microToDecimal(value),
  fromDriver: (value) =>
    typeof value === 'string' ? decimalToMicro(value) : integerFromDriver(value) * MICRO,
});

/** int8 that maps to `number`: block numbers and unix seconds. */
const int8 = (name: string) => bigint(name, { mode: 'number' });

/** int8 that maps to `bigint`: ticks and tick spacings, as the decoders produce them. */
const tick = (name: string) => bigint(name, { mode: 'bigint' });

// ---------------------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------------------

export const NETWORKS = ['sepolia', 'mainnet'] as const;
export const POOL_KINDS = ['launch', 'entry', 'reference'] as const;
export const SWAP_SIDES = ['buy', 'sell'] as const;
export const CANDLE_CURRENCIES = ['quote', 'usd'] as const;
export const CANDLE_INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
export const POINTS_KINDS = ['trader', 'creator', 'lp'] as const;
export const MODERATION_STATUSES = ['hidden', 'flagged'] as const;
/**
 * Values of `tokens.flags`, set by the indexer and never cleared by it (a reorg that drops the
 * launch drops the row and its flags):
 * - `impersonation_risk`: the name or symbol matches a listed stock (set at launch).
 * - `metadata_unavailable`: the metadata URI was refused, or failed every retry.
 */
export const TOKEN_FLAGS = ['impersonation_risk', 'metadata_unavailable'] as const;
export const QUOTE_CONFIG_EVENTS = ['executed', 'enabled'] as const;
export const GRADUATION_EVENTS = ['armed', 'reset', 'graduated'] as const;

export type PoolKind = (typeof POOL_KINDS)[number];
export type SwapSide = (typeof SWAP_SIDES)[number];
export type CandleCurrency = (typeof CANDLE_CURRENCIES)[number];
export type CandleInterval = (typeof CANDLE_INTERVALS)[number];
/** Length of each candle interval in seconds. Buckets start at multiples of it (UTC). */
export const CANDLE_INTERVAL_SECONDS: Readonly<Record<CandleInterval, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3_600,
  '4h': 14_400,
  '1d': 86_400,
};
export type PointsKind = (typeof POINTS_KINDS)[number];
export type ModerationStatus = (typeof MODERATION_STATUSES)[number];
export type TokenFlag = (typeof TOKEN_FLAGS)[number];

/**
 * A token's sanitised off-chain metadata, as stored in `tokens.metadata`. Every field is
 * optional: one that was missing or failed validation is absent. Text is plain text (any HTML in
 * it was never interpreted); links are absolute URLs in WHATWG serialisation.
 */
export interface TokenMetadata {
  /** At most 500 code points, without control characters other than `\n`. */
  description?: string;
  /** `https://` or `ipfs://`. */
  image?: string;
  /** `https://`. */
  website?: string;
  /** `https://` on x.com or twitter.com. */
  x?: string;
  /** `https://` on t.me or telegram.me. */
  telegram?: string;
}

// ---------------------------------------------------------------------------------------
// Constraint helpers
// ---------------------------------------------------------------------------------------

/** The zero address in normalised form. */
export const ZERO_FELT = `0x${'0'.repeat(64)}`;

/** CHECK that each column holds a normalised felt (or NULL, for nullable columns). */
function hex(table: string, ...cols: AnyPgColumn[]) {
  return cols.map((c) => check(`${table}_${c.name}_hex`, sql`${c} ~ '^0x[0-9a-f]{64}$'`));
}

/** CHECK that a text column holds one of `values`. */
function oneOf(table: string, col: AnyPgColumn, values: readonly string[]) {
  const list = sql.raw(values.map((v) => `'${v}'`).join(', '));
  return check(`${table}_${col.name}_enum`, sql`${col} in (${list})`);
}

/** CHECK that a numeric column is not negative. */
function nonNegative(table: string, col: AnyPgColumn) {
  return check(`${table}_${col.name}_nonneg`, sql`${col} >= 0`);
}

/**
 * Columns every raw event table starts with. `ts` is the block timestamp, so time-window
 * queries (24 h volume, Points epochs, LP samples) never need the pruned `blocks` table.
 */
const eventColumns = () => ({
  txHash: text('tx_hash').notNull(),
  /** Index of the event within its transaction's receipt. */
  eventIndex: integer('event_index').notNull(),
  /** Index of the transaction within its block. */
  txIndex: integer('tx_index').notNull(),
  blockNumber: int8('block_number').notNull(),
  ts: int8('ts').notNull(),
});

type EventColumns = {
  txHash: AnyPgColumn;
  eventIndex: AnyPgColumn;
  txIndex: AnyPgColumn;
  blockNumber: AnyPgColumn;
};

/**
 * Keys and indexes every raw event table has:
 * - PK `(tx_hash, event_index)`: idempotent inserts on replay (`ON CONFLICT DO NOTHING`), and the
 *   lookup "does this tx have a TradeRouter swap" is a PK prefix scan.
 * - `(block_number, tx_index, event_index)`: reorg rollback deletes `block_number > fork` from the
 *   tail, and a rebuild scans rows in exact chain order.
 */
function eventKeys(table: string, t: EventColumns) {
  return [
    primaryKey({ name: `${table}_pkey`, columns: [t.txHash, t.eventIndex] }),
    index(`${table}_block_idx`).on(t.blockNumber, t.txIndex, t.eventIndex),
    ...hex(table, t.txHash),
  ];
}

// ---------------------------------------------------------------------------------------
// Indexer bookkeeping
// ---------------------------------------------------------------------------------------

/** Poller cursor, one row per network. Written in the same transaction as each range. */
export const indexerState = pgTable(
  'indexer_state',
  {
    network: text('network', { enum: NETWORKS }).primaryKey(),
    /** Last block whose events are fully committed. */
    cursorBlock: int8('cursor_block').notNull(),
    /** Hash of `cursor_block`; NULL until the first range commits. */
    cursorHash: text('cursor_hash'),
    headBlock: int8('head_block').notNull(),
    updatedAt: int8('updated_at').notNull(),
  },
  (t) => [oneOf('indexer_state', t.network, NETWORKS), ...hex('indexer_state', t.cursorHash)],
);

/** The last 64 indexed blocks, kept for reorg detection. Pruned by primary key. */
export const blocks = pgTable(
  'blocks',
  {
    number: int8('number').primaryKey(),
    hash: text('hash').notNull(),
    parentHash: text('parent_hash').notNull(),
    timestamp: int8('timestamp').notNull(),
  },
  (t) => [...hex('blocks', t.hash, t.parentHash)],
);

/**
 * FeeRouter state read over RPC at startup and after each FeeWalletsUpdated, StageAdvanced or
 * PlatformTokenSet (the contract emits no event for the initial wallets).
 */
export const protocolConfig = pgTable(
  'protocol_config',
  {
    network: text('network', { enum: NETWORKS }).primaryKey(),
    treasury: text('treasury').notNull(),
    growth: text('growth').notNull(),
    platformToken: text('platform_token'),
    stage: integer('stage').notNull(),
    treasuryInflowUsdc: numeric78('treasury_inflow_usdc').notNull(),
    /** Network config (the contract has no view for it), copied here for the API. */
    stageThresholdUsdc: numeric78('stage_threshold_usdc').notNull(),
    updatedBlock: int8('updated_block').notNull(),
  },
  (t) => [
    oneOf('protocol_config', t.network, NETWORKS),
    ...hex('protocol_config', t.treasury, t.growth, t.platformToken),
  ],
);

// ---------------------------------------------------------------------------------------
// Tokens and pools
// ---------------------------------------------------------------------------------------

/**
 * One row per launch, from TokenLaunched plus the token's own views. A rollback deletes rows with
 * `launch_block > fork`; `burned`, `grad_armed_at` and `graduated_at` are derived from raw rows.
 */
export const tokens = pgTable(
  'tokens',
  {
    address: text('address').primaryKey(),
    creator: text('creator').notNull(),
    quote: text('quote').notNull(),
    name: text('name').notNull(),
    symbol: text('symbol').notNull(),
    /** As stored on chain; may be empty. */
    metadataUri: text('metadata_uri').notNull(),
    /**
     * Sanitised metadata; NULL until fetched, and for good once `metadata_unavailable` is in
     * `flags`. `{}` when the URI is empty or no field passed validation.
     */
    metadata: jsonb('metadata').$type<TokenMetadata>(),
    taxBps: integer('tax_bps').notNull(),
    creatorWalletBps: integer('creator_wallet_bps').notNull(),
    payoutWallet: text('payout_wallet').notNull(),
    guardSeconds: int8('guard_seconds').notNull(),
    launchedAt: int8('launched_at').notNull(),
    launchBlock: int8('launch_block').notNull(),
    positionId: numeric78('position_id').notNull(),
    poolId: text('pool_id').notNull(),
    memeIsToken0: boolean('meme_is_token0').notNull(),
    initialTick: tick('initial_tick').notNull(),
    devBuyOut: numeric78('dev_buy_out').notNull(),
    viaAgent: boolean('via_agent').notNull(),
    graduatedAt: int8('graduated_at'),
    gradArmedAt: int8('grad_armed_at'),
    /** Sum of transfers to 0x0. */
    burned: numeric78('burned').notNull().default(sql`0`),
    /** `TOKEN_FLAGS` values, each at most once. */
    flags: text('flags').array().$type<TokenFlag[]>().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    // Swap handlers map an Ekubo pool to its token; one launch pool per token.
    uniqueIndex('tokens_pool_id_key').on(t.poolId),
    // "Created" lists per account and creator Points.
    index('tokens_creator_idx').on(t.creator),
    // Markets `new` sort, keyset-paginated on (launched_at, address).
    index('tokens_launched_at_idx').on(t.launchedAt, t.address),
    // Reorg rollback: `DELETE FROM tokens WHERE launch_block > $fork`.
    index('tokens_launch_block_idx').on(t.launchBlock),
    // Markets `graduated` filter, newest first; most tokens never graduate.
    index('tokens_graduated_at_idx').on(t.graduatedAt).where(sql`${t.graduatedAt} is not null`),
    // Claimable creator fees of an account (`/v1/accounts`), which go to the payout wallet;
    // without it the profile scans every token.
    index('tokens_payout_wallet_idx').on(t.payoutWallet),
    // Search (`/v1/search`): a symbol in any case, and the ticker warning of the launch form.
    index('tokens_symbol_lower_idx').on(sql`lower(${t.symbol})`),
    // Search by name prefix in any case: `lower(name) like 'pre%'` needs the pattern operator
    // class, since the database collation need not be C.
    index('tokens_name_lower_prefix_idx').on(sql`lower(${t.name}) text_pattern_ops`),
    ...hex('tokens', t.address, t.creator, t.quote, t.payoutWallet, t.poolId),
    nonNegative('tokens', t.burned),
  ],
);

/**
 * Ekubo pools the indexer follows: launch pools, official stock entry pools and quote reference
 * pools. Current state is derived: after a rollback it is the latest swap at or before the fork,
 * else the initial state.
 */
export const pools = pgTable(
  'pools',
  {
    poolId: text('pool_id').primaryKey(),
    token0: text('token0').notNull(),
    token1: text('token1').notNull(),
    /** 0.128 fixed-point fraction, as in the pool key. */
    fee: numeric78('fee').notNull(),
    tickSpacing: tick('tick_spacing').notNull(),
    extension: text('extension').notNull(),
    kind: text('kind', { enum: POOL_KINDS }).notNull(),
    /**
     * From PoolInitialized, or for a pricing pool initialised before indexing began, from its
     * startup seed at the indexed cursor; NULL for any other pool initialised before indexing.
     */
    initialSqrtRatio: numeric78('initial_sqrt_ratio'),
    initialTick: tick('initial_tick'),
    createdBlock: int8('created_block'),
    /** Current state; NULL until the first PoolInitialized or swap is seen. */
    sqrtRatio: numeric78('sqrt_ratio'),
    tick: tick('tick'),
    liquidity: numeric78('liquidity'),
    updatedBlock: int8('updated_block'),
  },
  (t) => [
    oneOf('pools', t.kind, POOL_KINDS),
    ...hex('pools', t.poolId, t.token0, t.token1, t.extension),
  ],
);

// ---------------------------------------------------------------------------------------
// Trading (raw events and derived state)
// ---------------------------------------------------------------------------------------

/**
 * Ekubo `Swapped` in a followed pool, valued at the block's quote USD price.
 *
 * Quote reference pools have rows too: they rebuild `pools` and price quotes by pool. In those
 * rows `token` is the priced quote asset, `side` and `meme_amount` are relative to it, and
 * `trader` is the zero address. Every market consumer (trade lists, volume, trending, candles,
 * Points) must keep only launch and entry pools (`pools.kind`).
 */
export const swaps = pgTable(
  'swaps',
  {
    ...eventColumns(),
    poolId: text('pool_id').notNull(),
    /** The launch token, or the stock or quote asset of an entry or reference pool. */
    token: text('token').notNull(),
    /** The transaction's sender. */
    trader: text('trader').notNull(),
    side: text('side', { enum: SWAP_SIDES }).notNull(),
    memeAmount: numeric78('meme_amount').notNull(),
    quoteAmount: numeric78('quote_amount').notNull(),
    priceQuoteRay: numeric78('price_quote_ray').notNull(),
    priceUsdRay: numeric78('price_usd_ray').notNull(),
    volumeUsdRay: numeric78('volume_usd_ray').notNull(),
    /** Pool state after the swap: rebuilds `pools`, values LP samples and pool-priced quotes. */
    sqrtRatioAfter: numeric78('sqrt_ratio_after').notNull(),
    tickAfter: tick('tick_after').notNull(),
    liquidityAfter: numeric78('liquidity_after').notNull(),
    viaTradeRouter: boolean('via_trade_router').notNull(),
  },
  (t) => [
    ...eventKeys('swaps', t),
    // Trades by token, newest first, keyset-paginated; per-token candle rebuilds in chain order.
    index('swaps_token_idx').on(t.token, t.blockNumber, t.txIndex, t.eventIndex),
    // Latest swap of a pool at or before a block or time (quote USD prices, LP samples, rebuilds).
    index('swaps_pool_idx').on(t.poolId, t.blockNumber, t.txIndex, t.eventIndex),
    // Short time windows across all tokens: hourly Points epochs, and the still-open hour that
    // 24 h volume and trending add on top of the closed 1h `usd` candles (see `candles`). Full
    // 24 h aggregates over raw swaps are not an intended access path.
    index('swaps_ts_idx').on(t.ts),
    oneOf('swaps', t.side, SWAP_SIDES),
    ...hex('swaps', t.poolId, t.token, t.trader),
  ],
);

/** ERC20 `Transfer` of a launch token. */
export const transfers = pgTable(
  'transfers',
  {
    ...eventColumns(),
    token: text('token').notNull(),
    from: text('from').notNull(),
    to: text('to').notNull(),
    amount: numeric78('amount').notNull(),
  },
  (t) => [
    ...eventKeys('transfers', t),
    // Per-token balance and burned rebuilds.
    index('transfers_token_idx').on(t.token),
    ...hex('transfers', t.token, t.from, t.to),
  ],
);

/**
 * Derived from `transfers` by signed delta upserts, so a row whose balance returns to zero is
 * kept at `amount = 0`. Holder lists and holder counts must filter `amount > 0` (which also lets
 * them use the partial `balances_token_amount_idx`). Mints and burns never write a 0x0 row: the
 * zero address is excluded by CHECK, and burns go to `tokens.burned`.
 */
export const balances = pgTable(
  'balances',
  {
    token: text('token').notNull(),
    account: text('account').notNull(),
    amount: numeric78('amount').notNull(),
  },
  (t) => [
    primaryKey({ name: 'balances_pkey', columns: [t.token, t.account] }),
    // Holders of a token by amount, largest first; partial, so zeroed rows cost nothing.
    index('balances_token_amount_idx').on(t.token, t.amount.desc()).where(sql`${t.amount} > 0`),
    // Holdings of an account.
    index('balances_account_idx').on(t.account),
    ...hex('balances', t.token, t.account),
    nonNegative('balances', t.amount),
    check('balances_account_nonzero', sql`${t.account} <> ${sql.raw(`'${ZERO_FELT}'`)}`),
  ],
);

/**
 * OHLC per token, currency and interval, derived from `swaps`. Prices are the swaps'
 * `price_quote_ray` (currency `quote`) or `price_usd_ray` (`usd`). `volume_ray` is the bucket's
 * volume in whole units of that currency, RAY-scaled: sum of `volume_usd_ray` for `usd`, and
 * sum of `quote_amount * 10^(27 - quote decimals)` for `quote` (exact for decimals <= 27).
 *
 * Access paths:
 * - The primary key serves the chart range query `(token, currency, interval, bucket_start)`.
 * - Markets 24 h volume and trending read the closed 1h `usd` candles of the window (at most
 *   24 rows per token) through `candles_window_idx`, and add the still-open hour from `swaps`
 *   (`swaps_ts_idx`).
 */
export const candles = pgTable(
  'candles',
  {
    token: text('token').notNull(),
    currency: text('currency', { enum: CANDLE_CURRENCIES }).notNull(),
    interval: text('interval', { enum: CANDLE_INTERVALS }).notNull(),
    bucketStart: int8('bucket_start').notNull(),
    openRay: numeric78('open_ray').notNull(),
    highRay: numeric78('high_ray').notNull(),
    lowRay: numeric78('low_ray').notNull(),
    closeRay: numeric78('close_ray').notNull(),
    volumeRay: numeric78('volume_ray').notNull(),
    trades: integer('trades').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'candles_pkey',
      columns: [t.token, t.currency, t.interval, t.bucketStart],
    }),
    // All tokens' buckets of one interval and currency in a time window (24 h volume, trending).
    index('candles_window_idx').on(t.interval, t.currency, t.bucketStart),
    oneOf('candles', t.currency, CANDLE_CURRENCIES),
    oneOf('candles', t.interval, CANDLE_INTERVALS),
    ...hex('candles', t.token),
  ],
);

/** TradeRouter `Swapped`: every Instant Trading swap, on any token. */
export const tradeRouterSwaps = pgTable(
  'trade_router_swaps',
  {
    ...eventColumns(),
    trader: text('trader').notNull(),
    tokenIn: text('token_in').notNull(),
    tokenOut: text('token_out').notNull(),
    amountIn: numeric78('amount_in').notNull(),
    amountOut: numeric78('amount_out').notNull(),
    /** Fee in `token_in` units. */
    fee: numeric78('fee').notNull(),
    /** 0 when `token_in` has no known USD price. */
    feeUsdRay: numeric78('fee_usd_ray').notNull(),
  },
  (t) => [
    ...eventKeys('trade_router_swaps', t),
    ...hex('trade_router_swaps', t.trader, t.tokenIn, t.tokenOut),
  ],
);

// ---------------------------------------------------------------------------------------
// Fees, claims and graduation (raw events)
// ---------------------------------------------------------------------------------------

/** Launcher `FeesCollected`, one `FeeSplit`. */
export const feeCollections = pgTable(
  'fee_collections',
  {
    ...eventColumns(),
    token: text('token').notNull(),
    creatorMeme: numeric78('creator_meme').notNull(),
    burnMeme: numeric78('burn_meme').notNull(),
    creatorQuote: numeric78('creator_quote').notNull(),
    creatorBuybackQuote: numeric78('creator_buyback_quote').notNull(),
    protocolQuote: numeric78('protocol_quote').notNull(),
  },
  (t) => [
    ...eventKeys('fee_collections', t),
    // Earnings totals per token.
    index('fee_collections_token_idx').on(t.token),
    ...hex('fee_collections', t.token),
  ],
);

/** Launcher `Claimed`. */
export const claims = pgTable(
  'claims',
  {
    ...eventColumns(),
    token: text('token').notNull(),
    payoutWallet: text('payout_wallet').notNull(),
    quoteAmount: numeric78('quote_amount').notNull(),
    memeAmount: numeric78('meme_amount').notNull(),
  },
  (t) => [
    ...eventKeys('claims', t),
    // Claimed totals per token (claimable = collected - claimed).
    index('claims_token_idx').on(t.token),
    ...hex('claims', t.token, t.payoutWallet),
  ],
);

/** Launcher `GradArmed`, `GradReset` and `Graduated`; `tokens` grad fields derive from these. */
export const graduationEvents = pgTable(
  'graduation_events',
  {
    ...eventColumns(),
    token: text('token').notNull(),
    kind: text('kind', { enum: GRADUATION_EVENTS }).notNull(),
    /** The event's `at` timestamp; NULL for `reset`. */
    at: int8('at'),
  },
  (t) => [
    ...eventKeys('graduation_events', t),
    // Latest graduation state of a token on rebuild.
    index('graduation_events_token_idx').on(t.token),
    oneOf('graduation_events', t.kind, GRADUATION_EVENTS),
    check('graduation_events_at', sql`(${t.kind} = 'reset') = (${t.at} is null)`),
    ...hex('graduation_events', t.token),
  ],
);

/** FeeRouter `BuybackBurned`. */
export const buybackBurns = pgTable(
  'buyback_burns',
  {
    ...eventColumns(),
    token: text('token').notNull(),
    tokenIn: text('token_in').notNull(),
    amountIn: numeric78('amount_in').notNull(),
    burned: numeric78('burned').notNull(),
  },
  (t) => [
    ...eventKeys('buyback_burns', t),
    // Creator buyback burns per token.
    index('buyback_burns_token_idx').on(t.token),
    ...hex('buyback_burns', t.token, t.tokenIn),
  ],
);

/** FeeRouter `Split`. Protocol totals scan the whole (small) table. */
export const protocolSplits = pgTable(
  'protocol_splits',
  {
    ...eventColumns(),
    stage: integer('stage').notNull(),
    buyback: numeric78('buyback').notNull(),
    treasury: numeric78('treasury').notNull(),
    growth: numeric78('growth').notNull(),
  },
  (t) => [...eventKeys('protocol_splits', t)],
);

/** FeeRouter `FeeWalletsUpdated`. */
export const feeWallets = pgTable(
  'fee_wallets',
  {
    ...eventColumns(),
    treasury: text('treasury').notNull(),
    growth: text('growth').notNull(),
  },
  (t) => [...eventKeys('fee_wallets', t), ...hex('fee_wallets', t.treasury, t.growth)],
);

/**
 * QuoteRegistry `QuoteExecuted` (full config) and `QuoteEnabled` (enabled flag only). A quote's
 * current state is its latest row in chain order.
 */
export const quoteConfigs = pgTable(
  'quote_configs',
  {
    ...eventColumns(),
    token: text('token').notNull(),
    event: text('event', { enum: QUOTE_CONFIG_EVENTS }).notNull(),
    /** Set for `executed` only. */
    startTick: tick('start_tick'),
    /** Set for `executed` only. */
    isStock: boolean('is_stock'),
    enabled: boolean('enabled').notNull(),
  },
  (t) => [
    ...eventKeys('quote_configs', t),
    // Latest config of a quote token.
    index('quote_configs_token_idx').on(t.token),
    oneOf('quote_configs', t.event, QUOTE_CONFIG_EVENTS),
    check(
      'quote_configs_executed_fields',
      sql`(${t.event} = 'executed') = (${t.startTick} is not null and ${t.isStock} is not null)`,
    ),
    ...hex('quote_configs', t.token),
  ],
);

// ---------------------------------------------------------------------------------------
// Entry pool liquidity positions
// ---------------------------------------------------------------------------------------

/** Ekubo `PositionUpdated` for a Positions NFT in a followed pool. */
export const positionUpdates = pgTable(
  'position_updates',
  {
    ...eventColumns(),
    positionId: numeric78('position_id').notNull(),
    poolId: text('pool_id').notNull(),
    lowerTick: tick('lower_tick').notNull(),
    upperTick: tick('upper_tick').notNull(),
    /** Signed. */
    liquidityDelta: numeric78('liquidity_delta').notNull(),
  },
  (t) => [
    ...eventKeys('position_updates', t),
    // Liquidity history of a position (rebuilds, LP samples).
    index('position_updates_position_idx').on(t.positionId),
    // Entry pool depth and LP leaderboard: a pool's positions and their ranges, read per
    // request by `/v1/stocks`; without it they scan every position update of every pool.
    index('position_updates_pool_position_idx').on(t.poolId, t.positionId),
    ...hex('position_updates', t.poolId),
  ],
);

/** Positions NFT `Transfer`: the owner history LP Points are attributed by. */
export const positionTransfers = pgTable(
  'position_transfers',
  {
    ...eventColumns(),
    positionId: numeric78('position_id').notNull(),
    from: text('from').notNull(),
    to: text('to').notNull(),
  },
  (t) => [
    ...eventKeys('position_transfers', t),
    // Owner of a position at a sample time; rebuilds of `positions.owner`.
    index('position_transfers_position_idx').on(t.positionId),
    ...hex('position_transfers', t.from, t.to),
  ],
);

/** Current positions, derived from `position_updates` and `position_transfers`. */
export const positions = pgTable(
  'positions',
  {
    positionId: numeric78('position_id').primaryKey(),
    poolId: text('pool_id').notNull(),
    owner: text('owner').notNull(),
    lowerTick: tick('lower_tick').notNull(),
    upperTick: tick('upper_tick').notNull(),
    liquidity: numeric78('liquidity').notNull(),
  },
  (t) => [
    // LP leaderboard and LP Points per entry pool.
    index('positions_pool_idx').on(t.poolId),
    ...hex('positions', t.poolId, t.owner),
    nonNegative('positions', t.liquidity),
  ],
);

// ---------------------------------------------------------------------------------------
// Points and moderation
// ---------------------------------------------------------------------------------------

/** Points epochs (UTC hours). A loyalty score with no promised value. */
export const pointsLedger = pgTable(
  'points_ledger',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    account: text('account').notNull(),
    kind: text('kind', { enum: POINTS_KINDS }).notNull(),
    epochStart: int8('epoch_start').notNull(),
    /** Micro-points: stored as `numeric(38,6)` in the `amount` column. */
    amountMicro: pointsMicro('amount').notNull(),
    /** `volume`, a token address or a position id, per kind. */
    ref: text('ref').notNull(),
  },
  (t) => [
    // Idempotent epochs; its account prefix also serves per-account totals.
    uniqueIndex('points_ledger_entry_key').on(t.account, t.kind, t.epochStart, t.ref),
    // Next epoch to compute, and rollback of epochs at or after the fork hour.
    index('points_ledger_epoch_idx').on(t.epochStart),
    oneOf('points_ledger', t.kind, POINTS_KINDS),
    nonNegative('points_ledger', t.amountMicro),
    ...hex('points_ledger', t.account),
  ],
);

/** Manual moderation. Absence of a row means visible. */
export const moderation = pgTable(
  'moderation',
  {
    token: text('token').primaryKey(),
    status: text('status', { enum: MODERATION_STATUSES }).notNull(),
    reason: text('reason').notNull(),
    updatedAt: int8('updated_at').notNull(),
  },
  (t) => [oneOf('moderation', t.status, MODERATION_STATUSES), ...hex('moderation', t.token)],
);

/**
 * Raw event tables in dependency-free order. A rollback deletes `block_number > fork` from each
 * (and `tokens` with `launch_block > fork`), then rebuilds the derived tables.
 */
export const rawEventTables = [
  swaps,
  transfers,
  tradeRouterSwaps,
  feeCollections,
  claims,
  graduationEvents,
  buybackBurns,
  protocolSplits,
  feeWallets,
  quoteConfigs,
  positionUpdates,
  positionTransfers,
] as const;
