/** The OHLC candle, as the chart endpoint and the stream show it. */
import { z } from '@hono/zod-openapi';
import type { FilledCandle } from '../ohlc.ts';
import { Decimal, UnixSeconds } from '../schemas.ts';
import { ray } from '../serialize.ts';

export const Candle = z
  .object({
    t: UnixSeconds.openapi({ description: 'Bucket start.' }),
    open: Decimal,
    high: Decimal,
    low: Decimal,
    close: Decimal,
    volume: Decimal.openapi({ description: 'Volume in whole units of the chart currency.' }),
    trades: z.number().int(),
  })
  .openapi('Candle');
export type Candle = z.infer<typeof Candle>;

export const candleItem = (k: FilledCandle): Candle => ({
  t: k.bucketStart,
  open: ray(k.openRay),
  high: ray(k.highRay),
  low: ray(k.lowRay),
  close: ray(k.closeRay),
  volume: ray(k.volumeRay),
  trades: k.trades,
});
