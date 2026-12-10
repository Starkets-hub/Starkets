/**
 * The market item: one launch token as every list and the token page show it.
 *
 * Price rule: `price_quote` is the launch pool's current state (which already reflects the
 * latest stored swap), and `price_usd` is that times the quote's USD price at the end of the
 * indexed block. Both are always at least as fresh as the latest swap's stored USD price. A quote
 * without a fresh USD price makes every USD field null rather than failing.
 */
import { z } from '@hono/zod-openapi';
import { memePriceRay, mulDiv, RAY } from '@starkets/chain';
import { TOKEN_FLAGS, type TokenMetadata } from '@starkets/db';
import { type MarketStats, marketStats, type TokenRow, tokenRows } from '@starkets/db/queries';
import type { ReadScope } from '../read.ts';
import { Address, Decimal, Percent, QuoteRef, UnixSeconds } from '../schemas.ts';
import { change, MEME_DECIMALS, marketCapUsdRay, progress, ray, rayOrNull } from '../serialize.ts';

export const TOKEN_STATUSES = ['visible', 'flagged', 'hidden'] as const;

export const TokenItem = z
  .object({
    token: Address,
    name: z.string(),
    symbol: z.string(),
    image: z.string().nullable().openapi({
      description:
        'https URL of the token image, ipfs links rewritten onto the gateway. Clients should load it through their own image proxy: fetching it directly reveals visitor IPs to its host.',
    }),
    creator: Address,
    quote: QuoteRef,
    price_usd: Decimal.nullable().openapi({
      description:
        "USD per whole token: `price_quote`, from the launch pool's current price, times the quote's USD price at the end of the indexed block. Null while the quote has no fresh USD price.",
    }),
    price_quote: Decimal.nullable().openapi({
      description:
        "Quote per whole token, from the launch pool's current price. Null before the pool has one.",
    }),
    market_cap_usd: Decimal.nullable(),
    volume_24h_usd: Decimal,
    change_24h_pct: Percent.nullable(),
    trades_24h: z.number().int(),
    graduation_progress: z
      .string()
      .openapi({ description: 'Share of the way to graduation, from 0 to 1.', example: '0.25' }),
    graduated: z.boolean(),
    launched_at: UnixSeconds,
    tax_bps: z.number().int(),
    via_agent: z.boolean(),
    flags: z.array(z.enum(TOKEN_FLAGS)),
    status: z.enum(TOKEN_STATUSES).openapi({
      description: 'Moderation: listed as is, listed with a warning, or hidden from every list.',
    }),
  })
  .openapi('TokenItem');
export type TokenItem = z.infer<typeof TokenItem>;

export type TokenStatus = (typeof TOKEN_STATUSES)[number];

export const statusOf = (row: TokenRow): TokenStatus => row.moderation ?? 'visible';

/** `ipfs://<cid>/<path>` on the gateway; stored links were validated when fetched. */
export function imageUrl(link: string | undefined, gateway: string): string | null {
  if (link === undefined) return null;
  return link.startsWith('ipfs://') ? `${gateway}${link.slice('ipfs://'.length)}` : link;
}

/** Stored metadata with every link a client may load directly. */
export function publicMetadata(metadata: TokenMetadata, gateway: string): TokenMetadata {
  const image = imageUrl(metadata.image, gateway);
  return image === null ? { ...metadata } : { ...metadata, image };
}

export interface TokenPrices {
  quoteRay: bigint | null;
  usdRay: bigint | null;
}

/** The token's price in its quote and in USD (see the module header). */
export async function tokenPrices(scope: ReadScope, row: TokenRow): Promise<TokenPrices> {
  const asset = scope.quote(row.quote);
  if (row.sqrtRatio === null || asset === undefined) return { quoteRay: null, usdRay: null };
  const quoteRay = memePriceRay(row.sqrtRatio, row.memeIsToken0, MEME_DECIMALS, asset.decimals);
  const quoteUsd = await scope.quoteUsd(row.quote);
  return { quoteRay, usdRay: quoteUsd === null ? null : mulDiv(quoteRay, quoteUsd, RAY) };
}

export function quoteRef(scope: ReadScope, address: string): z.infer<typeof QuoteRef> {
  const asset = scope.quote(address);
  return { address, symbol: asset?.symbol ?? null, kind: asset?.kind ?? null };
}

export async function tokenItem(
  scope: ReadScope,
  row: TokenRow,
  stats: MarketStats | undefined,
  gateway: string,
): Promise<TokenItem> {
  const prices = await tokenPrices(scope, row);
  const status = statusOf(row);
  return {
    token: row.address,
    name: row.name,
    symbol: row.symbol,
    image: status === 'hidden' ? null : imageUrl(row.metadata?.image, gateway),
    creator: row.creator,
    quote: quoteRef(scope, row.quote),
    price_usd: rayOrNull(prices.usdRay),
    price_quote: rayOrNull(prices.quoteRay),
    market_cap_usd: rayOrNull(
      prices.usdRay === null ? null : marketCapUsdRay(prices.usdRay, row.burned),
    ),
    volume_24h_usd: ray(stats?.volumeUsdRay ?? 0n),
    change_24h_pct: change(prices.usdRay, stats?.baseUsdRay ?? null),
    trades_24h: stats?.trades ?? 0,
    graduation_progress:
      row.graduatedAt !== null ? '1' : progress(row.initialTick, row.tick, row.memeIsToken0),
    graduated: row.graduatedAt !== null,
    launched_at: row.launchedAt,
    tax_bps: row.taxBps,
    via_agent: row.viaAgent,
    flags: row.flags,
    status,
  };
}

/** Items for `addresses` in that order, with their 24 h statistics; unknown addresses drop out. */
export async function tokenItems(
  scope: ReadScope,
  addresses: readonly string[],
  nowSec: number,
  gateway: string,
): Promise<TokenItem[]> {
  const rows = new Map((await tokenRows(scope.tx, addresses)).map((r) => [r.address, r]));
  const stats = await marketStats(scope.tx, addresses, nowSec);
  const items: TokenItem[] = [];
  for (const address of addresses) {
    const row = rows.get(address);
    if (row !== undefined) items.push(await tokenItem(scope, row, stats.get(address), gateway));
  }
  return items;
}
