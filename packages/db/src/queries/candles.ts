/**
 * Chart reads. A range query reads only the stored candles inside the range, through the
 * primary key, plus the single candle before it so the caller can carry its close into
 * leading empty buckets.
 */
import { and, asc, desc, eq, gte, lt, lte } from 'drizzle-orm';
import type { Db, DbTx } from '../client.ts';
import { type CandleCurrency, type CandleInterval, candles } from '../schema.ts';

type Reader = Db | DbTx;

export interface CandleRow {
  bucketStart: number;
  openRay: bigint;
  highRay: bigint;
  lowRay: bigint;
  closeRay: bigint;
  volumeRay: bigint;
  trades: number;
}

export interface CandleSeries {
  token: string;
  currency: CandleCurrency;
  interval: CandleInterval;
}

const columns = {
  bucketStart: candles.bucketStart,
  openRay: candles.openRay,
  highRay: candles.highRay,
  lowRay: candles.lowRay,
  closeRay: candles.closeRay,
  volumeRay: candles.volumeRay,
  trades: candles.trades,
};

const ofSeries = (s: CandleSeries) =>
  and(
    eq(candles.token, s.token),
    eq(candles.currency, s.currency),
    eq(candles.interval, s.interval),
  );

/** Stored candles with `first <= bucket_start <= last`, oldest first. */
export async function candleRange(
  db: Reader,
  series: CandleSeries,
  first: number,
  last: number,
): Promise<CandleRow[]> {
  return db
    .select(columns)
    .from(candles)
    .where(and(ofSeries(series), gte(candles.bucketStart, first), lte(candles.bucketStart, last)))
    .orderBy(asc(candles.bucketStart));
}

/** The latest stored candle starting before `bucket`, or null. */
export async function candleBefore(
  db: Reader,
  series: CandleSeries,
  bucket: number,
): Promise<CandleRow | null> {
  const [row] = await db
    .select(columns)
    .from(candles)
    .where(and(ofSeries(series), lt(candles.bucketStart, bucket)))
    .orderBy(desc(candles.bucketStart))
    .limit(1);
  return row ?? null;
}
