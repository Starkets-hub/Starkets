/**
 * Gap-filled chart series. A bucket without trades repeats the previous close as a flat candle
 * with no volume; buckets before the first known close are left out, so a chart never invents a
 * price before the token traded.
 */
import type { CandleRow } from '@starkets/db/queries';

/** Most buckets one request may span: bounds the work of the fill loop and the payload. */
export const MAX_BUCKETS = 1500;

export interface FilledCandle {
  bucketStart: number;
  openRay: bigint;
  highRay: bigint;
  lowRay: bigint;
  closeRay: bigint;
  volumeRay: bigint;
  trades: number;
}

/**
 * Every bucket from `first` to `last` (inclusive, both aligned to `step`), from the stored
 * `rows` in that range (oldest first) and `previous`, the stored candle before `first`.
 */
export function fillCandles(
  rows: readonly CandleRow[],
  previous: CandleRow | null,
  first: number,
  last: number,
  step: number,
): FilledCandle[] {
  const out: FilledCandle[] = [];
  let carry = previous?.closeRay ?? null;
  let next = 0;
  for (let t = first; t <= last; t += step) {
    const row = rows[next];
    if (row !== undefined && row.bucketStart === t) {
      out.push(row);
      carry = row.closeRay;
      next++;
    } else if (carry !== null) {
      out.push({
        bucketStart: t,
        openRay: carry,
        highRay: carry,
        lowRay: carry,
        closeRay: carry,
        volumeRay: 0n,
        trades: 0,
      });
    }
  }
  return out;
}
