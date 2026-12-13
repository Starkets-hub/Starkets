/**
 * `GET /v1/tokens/{address}` and its trades, holders, chart and earnings. An address that is
 * not a launch token is a 404; a hidden token still answers, without its metadata. Where the
 * stock tier is closed, a stock-paired token answers 451, hidden or not.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { normalizeAddress } from '@starkets/chain';
import { CANDLE_CURRENCIES, CANDLE_INTERVAL_SECONDS, CANDLE_INTERVALS } from '@starkets/db';
import {
  candleBefore,
  candleRange,
  earnings,
  holders,
  launchPoolKey,
  marketStats,
  protocolConfigRow,
  type TokenRow,
  tokenRow,
  trades,
} from '@starkets/db/queries';
import { type ApiContext, nowSec } from '../context.ts';
import { decodeCursor, encodeCursor, KEY } from '../cursor.ts';
import { ApiError, stocksUnavailable } from '../errors.ts';
import { geoOf } from '../geo.ts';
import { fillCandles, MAX_BUCKETS } from '../ohlc.ts';
import { isStockPaired, type ReadScope, read } from '../read.ts';
import { router } from '../router.ts';
import {
  Address,
  addressParam,
  cursorQuery,
  Decimal,
  enumQueryOr,
  envelope,
  errorResponses,
  limitQuery,
  MarketState,
  notFoundResponse,
  ok,
  Percent,
  PoolKey,
  pageEnvelope,
  QuoteRef,
  StockReference,
  timeQuery,
  UnixSeconds,
} from '../schemas.ts';
import { MEME_DECIMALS, percent, poolKeyView, TOTAL_SUPPLY, units } from '../serialize.ts';
import { Candle, candleItem } from '../views/candle.ts';
import { marketStateView, PROVENANCE, referenceView } from '../views/stock.ts';
import { publicMetadata, quoteRef, statusOf, TokenItem, tokenItem } from '../views/token-item.ts';
import { Trade, tradeItem } from '../views/trade.ts';

const params = z.object({ address: addressParam('address') });
const responses = { ...errorResponses, ...notFoundResponse };

const tokenNotFound = () =>
  new ApiError(
    404,
    'token_not_found',
    'No launch token is indexed at this address; check the address or retry once its launch is indexed.',
  );

/**
 * The token's row, or a 404; a 451 for a stock-paired token where the stock tier is closed,
 * decided on this one lookup and before anything else of the token is read.
 */
async function existing(
  scope: ReadScope,
  address: string,
  stocksAllowed: boolean,
): Promise<TokenRow> {
  const row = await tokenRow(scope.tx, address);
  if (row === null) throw tokenNotFound();
  if (!stocksAllowed && isStockPaired(await scope.stockQuotes(), row.quote)) {
    throw stocksUnavailable();
  }
  return row;
}

// ---------------------------------------------------------------------------------------
// Token
// ---------------------------------------------------------------------------------------

const Metadata = z
  .object({
    description: z.string().optional(),
    image: z.string().optional(),
    website: z.string().optional(),
    x: z.string().optional(),
    telegram: z.string().optional(),
  })
  .openapi('TokenMetadata', {
    description:
      'Creator-supplied metadata, sanitised: plain text and https links. Render text as text, never as HTML.',
  });

const StockBadge = z
  .object({
    ticker: z.string(),
    provenance: z.string(),
    market_state: MarketState,
    ...StockReference,
  })
  .openapi('StockBadge');

const TokenDetail = TokenItem.extend({
  position_id: Decimal,
  initial_tick: z.number().int(),
  guard_seconds: z.number().int(),
  guard_ends_at: UnixSeconds,
  payout_wallet: Address,
  creator_wallet_bps: z.number().int(),
  pool_key: PoolKey.openapi({
    description:
      'The launch pool, as the Launcher created it: what a swap of the token routes through.',
  }),
  meme_is_token0: z.boolean().openapi({ description: 'Whether the token is `pool_key.token0`.' }),
  metadata: Metadata.nullable().openapi({
    description: 'Null until fetched, when unavailable, and for a hidden token.',
  }),
  stock: StockBadge.optional().openapi({ description: 'Present for stock-paired tokens.' }),
}).openapi('TokenDetail');

const tokenRoute = createRoute({
  method: 'get',
  path: '/v1/tokens/{address}',
  tags: ['tokens'],
  summary: 'One launch token',
  request: { params },
  responses: { ...ok(envelope(TokenDetail), 'The token.'), ...responses },
});

// ---------------------------------------------------------------------------------------
// Trades
// ---------------------------------------------------------------------------------------

export const TRADES_MAX_LIMIT = 100;

const tradesRoute = createRoute({
  method: 'get',
  path: '/v1/tokens/{address}/trades',
  tags: ['tokens'],
  summary: 'Trades, newest first',
  request: {
    params,
    query: z.object({ cursor: cursorQuery, limit: limitQuery(TRADES_MAX_LIMIT, 50) }),
  },
  responses: { ...ok(pageEnvelope(Trade), 'One page of trades.'), ...responses },
});

// ---------------------------------------------------------------------------------------
// Holders
// ---------------------------------------------------------------------------------------

export const HOLDER_LABELS = [
  'pool',
  'positions',
  'launcher',
  'trade_router',
  'fee_router',
  'treasury',
  'growth',
] as const;
type HolderLabel = (typeof HOLDER_LABELS)[number];

const Holder = z
  .object({
    account: Address,
    amount: Decimal,
    pct: Percent.openapi({ description: 'Share of the supply not burned.' }),
    label: z.enum(HOLDER_LABELS).optional().openapi({
      description: 'Set for protocol accounts: `pool` is Ekubo Core, which holds pool liquidity.',
    }),
  })
  .openapi('Holder');

const holdersRoute = createRoute({
  method: 'get',
  path: '/v1/tokens/{address}/holders',
  tags: ['tokens'],
  summary: 'Largest holders',
  request: { params, query: z.object({ limit: limitQuery(100, 50) }) },
  responses: { ...ok(envelope(z.array(Holder)), 'Holders, largest first.'), ...responses },
});

async function holderLabels(ctx: ApiContext, scope: ReadScope): Promise<Map<string, HolderLabel>> {
  const n = ctx.network;
  const labels = new Map<string, HolderLabel>([
    [n.ekubo.core, 'pool'],
    [n.ekubo.positions, 'positions'],
    [n.launcher, 'launcher'],
    [n.tradeRouter, 'trade_router'],
    [n.feeRouter, 'fee_router'],
  ]);
  const config = await protocolConfigRow(scope.tx, n.name);
  if (config !== null) {
    labels.set(config.treasury, 'treasury');
    labels.set(config.growth, 'growth');
  }
  return labels;
}

// ---------------------------------------------------------------------------------------
// Chart
// ---------------------------------------------------------------------------------------

/** Buckets served when `from` is absent. */
const DEFAULT_BUCKETS = 300;

const ohlcRoute = createRoute({
  method: 'get',
  path: '/v1/tokens/{address}/ohlc',
  tags: ['tokens'],
  summary: 'Gap-filled candles',
  description: `At most ${MAX_BUCKETS} buckets per request. A bucket without trades repeats the previous close with volume 0; buckets before the first trade are omitted, and none is served after now.`,
  request: {
    params,
    query: z.object({
      interval: enumQueryOr('interval', CANDLE_INTERVALS, '1h'),
      currency: enumQueryOr('currency', CANDLE_CURRENCIES, 'usd'),
      from: timeQuery('from'),
      to: timeQuery('to'),
    }),
  },
  responses: { ...ok(envelope(z.array(Candle)), 'Candles, oldest first.'), ...responses },
});

const invalidRange = (message: string) => new ApiError(400, 'invalid_range', message);

// ---------------------------------------------------------------------------------------
// Earnings
// ---------------------------------------------------------------------------------------

const Earnings = z
  .object({
    quote: QuoteRef,
    collected: z.object({
      creator_meme: Decimal,
      burn_meme: Decimal,
      creator_quote: Decimal,
      creator_buyback_quote: Decimal,
      protocol_quote: Decimal,
      collections: z.number().int(),
    }),
    claimed: z.object({ quote: Decimal, meme: Decimal, claims: z.number().int() }),
    claimable: z.object({ quote: Decimal, meme: Decimal }).openapi({
      description: 'Credited to the creator by fee collections and not yet claimed.',
    }),
    buyback_burns: z.array(
      z.object({
        token_in: Address,
        amount_in: Decimal,
        burned: Decimal,
        burns: z.number().int(),
      }),
    ),
    burned: Decimal.openapi({ description: 'Every token of this launch ever burned.' }),
  })
  .openapi('Earnings', {
    description:
      'Creator-side fee totals. Meme amounts in whole tokens, quote amounts in whole quote.',
  });

const earningsRoute = createRoute({
  method: 'get',
  path: '/v1/tokens/{address}/earnings',
  tags: ['tokens'],
  summary: 'Creator fees collected, claimed and burned',
  request: { params },
  responses: { ...ok(envelope(Earnings), 'Fee totals.'), ...responses },
});

// ---------------------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------------------

export function tokensRoutes(ctx: ApiContext) {
  return router()
    .openapi(tokenRoute, async (c) => {
      const address = normalizeAddress(c.req.valid('param').address);
      const now = nowSec(ctx);
      const { data, meta, stock, stockUsdRay } = await read(ctx, async (scope) => {
        const row = await existing(scope, address, geoOf(c).stocks);
        const stats = await marketStats(scope.tx, [address], now);
        const item = await tokenItem(scope, row, stats.get(address), ctx.ipfsGateway);
        const poolKey = await launchPoolKey(scope.tx, address);
        // The indexer stores a launch pool in the transaction that stores its token.
        if (poolKey === null) throw new Error(`launch pool of ${address} is not indexed`);
        const hidden = statusOf(row) === 'hidden';
        const stockAsset = ctx.network.stocks.find((s) => s.address === row.quote);
        return {
          meta: scope.meta,
          stock: stockAsset,
          stockUsdRay: stockAsset === undefined ? null : await scope.quoteUsd(stockAsset.address),
          data: {
            ...item,
            position_id: row.positionId.toString(),
            initial_tick: Number(row.initialTick),
            guard_seconds: row.guardSeconds,
            guard_ends_at: row.launchedAt + row.guardSeconds,
            payout_wallet: row.payoutWallet,
            creator_wallet_bps: row.creatorWalletBps,
            pool_key: poolKeyView(poolKey),
            meme_is_token0: row.memeIsToken0,
            metadata:
              hidden || row.metadata === null
                ? null
                : publicMetadata(row.metadata, ctx.ipfsGateway),
          },
        };
      });
      if (stock === undefined) return c.json({ data, meta }, 200);
      const badge = {
        ticker: stock.ticker,
        provenance: PROVENANCE,
        market_state: marketStateView(ctx.nowMs()),
        ...(await referenceView(ctx, stock, stockUsdRay)),
      };
      return c.json({ data: { ...data, stock: badge }, meta }, 200);
    })
    .openapi(tradesRoute, async (c) => {
      const address = normalizeAddress(c.req.valid('param').address);
      const { cursor, limit } = c.req.valid('query');
      const before =
        cursor === undefined
          ? null
          : decodeCursor(cursor, 'trades', [
              KEY.safeNonNegative,
              KEY.int4NonNegative,
              KEY.int4NonNegative,
            ]).map(Number);
      const body = await read(ctx, async (scope) => {
        const row = await existing(scope, address, geoOf(c).stocks);
        const rows = await trades(
          scope.tx,
          address,
          before === null ? null : [before[0] ?? 0, before[1] ?? 0, before[2] ?? 0],
          limit + 1,
        );
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          // Scaled per trade, so an empty page needs no quote decimals.
          data: page.map((t) => tradeItem(t, scope.quoteDecimals(row.quote))),
          meta: {
            ...scope.meta,
            next_cursor:
              rows.length > limit && last !== undefined
                ? encodeCursor('trades', [last.blockNumber, last.txIndex, last.eventIndex])
                : null,
          },
        };
      });
      return c.json(body, 200);
    })
    .openapi(holdersRoute, async (c) => {
      const address = normalizeAddress(c.req.valid('param').address);
      const { limit } = c.req.valid('query');
      const body = await read(ctx, async (scope) => {
        const row = await existing(scope, address, geoOf(c).stocks);
        const labels = await holderLabels(ctx, scope);
        const supply = TOTAL_SUPPLY - row.burned;
        const rows = await holders(scope.tx, address, limit);
        return {
          data: rows.map((h) => {
            const label = labels.get(h.account);
            return {
              account: h.account,
              amount: units(h.amount, MEME_DECIMALS),
              pct: percent(h.amount, supply) ?? '0',
              ...(label === undefined ? {} : { label }),
            };
          }),
          meta: scope.meta,
        };
      });
      return c.json(body, 200);
    })
    .openapi(ohlcRoute, async (c) => {
      const address = normalizeAddress(c.req.valid('param').address);
      const q = c.req.valid('query');
      const step = CANDLE_INTERVAL_SECONDS[q.interval];
      const now = nowSec(ctx);
      const to = q.to ?? now;
      const from = q.from ?? to - (DEFAULT_BUCKETS - 1) * step;
      if (from > to) {
        throw invalidRange('from is later than to; send a from at or before to.');
      }
      const first = from - (from % step);
      const buckets = (to - (to % step) - first) / step + 1;
      if (buckets > MAX_BUCKETS) {
        throw invalidRange(
          `the range spans ${buckets} ${q.interval} buckets, more than ${MAX_BUCKETS}; narrow the range or use a longer interval.`,
        );
      }
      const lastTo = Math.min(to, now);
      const last = lastTo - (lastTo % step);
      const body = await read(ctx, async (scope) => {
        await existing(scope, address, geoOf(c).stocks);
        const series = { token: address, currency: q.currency, interval: q.interval };
        const rows = last < first ? [] : await candleRange(scope.tx, series, first, last);
        const previous = last < first ? null : await candleBefore(scope.tx, series, first);
        return {
          data: fillCandles(rows, previous, first, last, step).map(candleItem),
          meta: scope.meta,
        };
      });
      return c.json(body, 200);
    })
    .openapi(earningsRoute, async (c) => {
      const address = normalizeAddress(c.req.valid('param').address);
      const body = await read(ctx, async (scope) => {
        const row = await existing(scope, address, geoOf(c).stocks);
        const qd = scope.quoteDecimals(row.quote);
        const meme = (v: bigint) => units(v, MEME_DECIMALS);
        const quote = (v: bigint) => units(v, qd);
        const e = await earnings(scope.tx, address);
        return {
          data: {
            quote: quoteRef(scope, row.quote),
            collected: {
              creator_meme: meme(e.collected.creatorMeme),
              burn_meme: meme(e.collected.burnMeme),
              creator_quote: quote(e.collected.creatorQuote),
              creator_buyback_quote: quote(e.collected.creatorBuybackQuote),
              protocol_quote: quote(e.collected.protocolQuote),
              collections: e.collected.collections,
            },
            claimed: {
              quote: quote(e.claimed.quote),
              meme: meme(e.claimed.meme),
              claims: e.claimed.claims,
            },
            claimable: {
              quote: quote(e.collected.creatorQuote - e.claimed.quote),
              meme: meme(e.collected.creatorMeme - e.claimed.meme),
            },
            buyback_burns: e.buybacks.map((b) => ({
              token_in: b.tokenIn,
              amount_in: units(b.amountIn, scope.quoteDecimals(b.tokenIn)),
              burned: meme(b.burned),
              burns: b.burns,
            })),
            burned: meme(row.burned),
          },
          meta: scope.meta,
        };
      });
      return c.json(body, 200);
    });
}
