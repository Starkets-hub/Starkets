/**
 * OHLC candles: every swap of a launch or entry pool updates one bucket per interval and
 * currency. Straight-through indexing merges each swap into the stored rows (`upsertCandles`);
 * a rebuild folds the same swaps in memory (`foldCandles`). Both apply one rule, so a rebuild
 * reproduces exactly what indexing left: in chain order, a bucket's first trade opens it, its
 * latest closes it, and high, low, volume and the trade count accumulate.
 */
import {
  CANDLE_INTERVALS,
  type CandleCurrency,
  type CandleInterval,
  candles,
  type DbTx,
} from '@starkets/db';
import { sql } from 'drizzle-orm';

export const INTERVAL_SECONDS: Readonly<Record<CandleInterval, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3_600,
  '4h': 14_400,
  '1d': 86_400,
};

/** One swap as the candles see it. Prices and volumes are RAY-scaled whole units. */
export interface CandleTrade {
  token: string;
  /** Block timestamp, unix seconds. */
  ts: number;
  priceQuoteRay: bigint;
  priceUsdRay: bigint;
  /** `quote_amount` in whole quote tokens (see the `candles` schema comment). */
  volumeQuoteRay: bigint;
  volumeUsdRay: bigint;
}

export type CandleRow = typeof candles.$inferSelect;

/** Start of the UTC bucket of `interval` that holds `ts`. */
export function bucketStart(ts: number, interval: CandleInterval): number {
  return ts - (ts % INTERVAL_SECONDS[interval]);
}

/** The candle each interval and currency would hold if `trade` were its only trade. */
function tradeCandles(trade: CandleTrade): CandleRow[] {
  const sides: [CandleCurrency, bigint, bigint][] = [
    ['quote', trade.priceQuoteRay, trade.volumeQuoteRay],
    ['usd', trade.priceUsdRay, trade.volumeUsdRay],
  ];
  return CANDLE_INTERVALS.flatMap((interval) =>
    sides.map(([currency, price, volume]) => ({
      token: trade.token,
      currency,
      interval,
      bucketStart: bucketStart(trade.ts, interval),
      openRay: price,
      highRay: price,
      lowRay: price,
      closeRay: price,
      volumeRay: volume,
      trades: 1,
    })),
  );
}

/** Merges one trade into its stored buckets. Trades must arrive in chain order. */
export async function upsertCandles(tx: DbTx, trade: CandleTrade): Promise<void> {
  await tx
    .insert(candles)
    .values(tradeCandles(trade))
    .onConflictDoUpdate({
      target: [candles.token, candles.currency, candles.interval, candles.bucketStart],
      set: {
        highRay: sql`greatest(${candles.highRay}, excluded.high_ray)`,
        lowRay: sql`least(${candles.lowRay}, excluded.low_ray)`,
        closeRay: sql`excluded.close_ray`,
        volumeRay: sql`${candles.volumeRay} + excluded.volume_ray`,
        trades: sql`${candles.trades} + 1`,
      },
    });
}

/** The candles `upsertCandles` leaves after `trades`, given in chain order, on an empty table. */
export function foldCandles(trades: Iterable<CandleTrade>): CandleRow[] {
  const book = new Map<string, CandleRow>();
  for (const trade of trades) {
    for (const c of tradeCandles(trade)) {
      const key = `${c.token}|${c.currency}|${c.interval}|${c.bucketStart}`;
      const prev = book.get(key);
      if (prev === undefined) {
        book.set(key, c);
        continue;
      }
      if (c.highRay > prev.highRay) prev.highRay = c.highRay;
      if (c.lowRay < prev.lowRay) prev.lowRay = c.lowRay;
      prev.closeRay = c.closeRay;
      prev.volumeRay += c.volumeRay;
      prev.trades += 1;
    }
  }
  return [...book.values()];
}
