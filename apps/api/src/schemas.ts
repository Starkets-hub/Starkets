/**
 * Request and response schemas shared by the routes. Request schemas carry their own error
 * messages, one sentence naming the parameter, the rule and the fix, which the validation hook
 * returns as they are.
 */
import { z } from '@hono/zod-openapi';
import { normalizeAddress } from '@starkets/chain';
import { NETWORKS } from '@starkets/db';
import { ERROR_CODES } from './errors.ts';

// ---------------------------------------------------------------------------------------
// Request parameters
// ---------------------------------------------------------------------------------------

const HEX_FELT = /^0x[0-9a-fA-F]{1,64}$/;

function isFelt(value: string): boolean {
  try {
    normalizeAddress(value);
    return true;
  } catch {
    return false;
  }
}

/** A Starknet address in any spelling `normalizeAddress` accepts; handlers normalise it. */
export const addressParam = (name: string) => {
  const error = `${name} must be a Starknet address, 0x and 1 to 64 hex digits below the field prime; check the address and send it again.`;
  return z
    .string({ error })
    .regex(HEX_FELT, { error })
    .refine(isFelt, { error })
    .openapi({
      param: { name, in: 'path' },
      example: '0x074d3c3a5dee5d336313fdbaa055091fec5bd76374818d68187c551276d0f3d4',
    });
};

/** A whole-number page size from 1; values above `max` are served as `max`. */
export const limitQuery = (max: number, fallback: number) => {
  const error = `limit must be a whole number from 1 to ${max}; send a value in that range.`;
  return z.coerce
    .number({ error })
    .int({ error })
    .min(1, { error })
    .optional()
    .transform((n) => Math.min(n ?? fallback, max))
    .openapi({
      param: { name: 'limit', in: 'query' },
      type: 'integer',
      minimum: 1,
      default: fallback,
      description: `Page size, ${fallback} by default; values above ${max} are served as ${max}.`,
    });
};

export const cursorQuery = z
  .string()
  .optional()
  .openapi({
    param: { name: 'cursor', in: 'query' },
    description: "The previous page's `meta.next_cursor`, sent unchanged.",
  });

const list = (values: readonly string[]) =>
  values.length === 1
    ? values[0]
    : `${values.slice(0, -1).join(', ')} or ${values[values.length - 1]}`;

export const enumSchema = <const T extends readonly [string, ...string[]]>(
  name: string,
  values: T,
) => z.enum(values, { error: `${name} must be one of ${list(values)}; send one of those values.` });

/** One of `values`, or absent. */
export const enumQuery = <const T extends readonly [string, ...string[]]>(
  name: string,
  values: T,
) =>
  enumSchema(name, values)
    .optional()
    .openapi({ param: { name, in: 'query' } });

/** One of `values`, `fallback` when absent. */
export const enumQueryOr = <const T extends readonly [string, ...string[]]>(
  name: string,
  values: T,
  fallback: T[number],
) =>
  enumSchema(name, values)
    .default(fallback)
    .openapi({ param: { name, in: 'query' } });

/** Unix seconds. */
export const timeQuery = (name: string) => {
  const error = `${name} must be a unix time in whole seconds; send a non-negative integer.`;
  return z.coerce
    .number({ error })
    .int({ error })
    .min(0, { error })
    .max(2 ** 40, { error })
    .optional()
    .openapi({ param: { name, in: 'query' }, type: 'integer', minimum: 0 });
};

// ---------------------------------------------------------------------------------------
// Response values
// ---------------------------------------------------------------------------------------

export const Address = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/)
  .openapi({ description: 'A Starknet address: 0x and 64 lowercase hex digits.' });

/** An exact decimal: never an exponent, never a float. */
export const Decimal = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/)
  .openapi({ description: 'An exact decimal string.', example: '0.000000000001' });

export const Percent = z
  .string()
  .regex(/^-?\d+(\.\d{1,6})?$/)
  .openapi({
    description: 'A percentage (12.5 means 12.5%), truncated towards zero at six decimals.',
    example: '2.4',
  });

export const UnixSeconds = z.number().int().openapi({ description: 'Unix time in seconds.' });

export const QuoteRef = z
  .object({
    address: Address,
    symbol: z.string().nullable(),
    kind: z.enum(['crypto', 'stock']).nullable(),
  })
  .openapi('Quote', {
    description: 'A quote asset; symbol and kind are null for an asset the API has no config for.',
  });

export const PoolKey = z
  .object({
    token0: Address,
    token1: Address,
    fee: Decimal.openapi({
      description: 'A 0.128 fixed-point fraction, as an integer: the fee is `fee / 2^128`.',
      example: '340282366920938463463374607431768211',
    }),
    tick_spacing: Decimal.openapi({ example: '1000' }),
    extension: Address,
  })
  .openapi('PoolKey', {
    description:
      'An Ekubo pool key, `token0` below `token1`; `fee` and `tick_spacing` are integers as decimal strings.',
  });

export const MarketState = z
  .object({
    state: z.enum(['open', 'closed']),
    reason: z.enum(['weekend', 'holiday', 'after_hours']).optional(),
    next_open: z.string().openapi({ description: 'ISO 8601 UTC time of the next session open.' }),
    calendar_covered: z.boolean().openapi({
      description:
        'False beyond the NYSE holiday tables: only weekends are known closures then, so show the state as unverified.',
    }),
  })
  .openapi('MarketState');

export const StockReference = {
  reference_price_usd: Decimal.nullable().openapi({
    description:
      'Pyth reference price of one stock token. Null when Pyth cannot be reached, and while the market is open when its latest publication is more than 15 minutes old; while the market is shut it is the last close.',
  }),
  reference_published_at: UnixSeconds.nullable().openapi({
    description: 'When Pyth published the reference, shown even when the price is withheld.',
  }),
  deviation_pct: Percent.nullable(),
  deviation_warn: z.boolean().openapi({ description: 'True from 5 percentage points either way.' }),
};

// ---------------------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------------------

const metaFields = {
  network: z.enum(NETWORKS),
  indexed_block: z.number().int().openapi({ description: 'Last block fully indexed.' }),
  lag_seconds: z.number().int().openapi({
    description:
      'How stale the data is, in seconds: the larger of the time since the indexer last committed or polled and, while it is behind the chain head, the age of the last indexed block.',
  }),
};

export const Meta = z.object(metaFields).openapi('Meta');
export const PageMeta = z
  .object({
    ...metaFields,
    next_cursor: z
      .string()
      .nullable()
      .openapi({ description: 'Send as `cursor` for the next page; null on the last page.' }),
  })
  .openapi('PageMeta');

export const envelope = <T extends z.ZodType>(data: T) => z.object({ data, meta: Meta });
export const pageEnvelope = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), meta: PageMeta });

export const ErrorBody = z
  .object({
    error: z.object({
      code: z.enum(ERROR_CODES),
      message: z.string().openapi({
        description:
          'One English sentence naming the cause and the fix; a 451 carries a fixed notice instead.',
      }),
    }),
  })
  .openapi('Error');

export const errorResponse = (description: string) => ({
  content: { 'application/json': { schema: ErrorBody } },
  description,
});

export const internalErrorResponse = {
  500: errorResponse('The server failed unexpectedly; the cause is logged, never returned.'),
} as const;

/** The error responses every route but `/v1/geo` may give. */
export const errorResponses = {
  400: errorResponse('A parameter is malformed or out of range.'),
  ...internalErrorResponse,
  451: errorResponse(
    'Not available in the region of the request (see `/v1/geo`): `region_unavailable` from a sanctioned country, on every route; `stocks_unavailable` where stock-paired markets are restricted or the country is unknown, on stock routes and stock-paired tokens.',
  ),
  503: errorResponse('The database is unreachable, the query timed out, or nothing is indexed.'),
} as const;

export const notFoundResponse = { 404: errorResponse('No such token or stock.') } as const;

export const ok = <T extends z.ZodType>(schema: T, description: string) => ({
  200: { content: { 'application/json': { schema } }, description },
});
