/**
 * Protocol-wide reads for the transparency page: the FeeRouter state the indexer copies from
 * the chain and running totals over the fee tables (small enough to scan).
 */
import { eq, sql } from 'drizzle-orm';
import type { Db, DbTx } from '../client.ts';
import { queryRows } from '../client.ts';
import { protocolConfig } from '../schema.ts';

type Reader = Db | DbTx;

export type ProtocolConfigRow = typeof protocolConfig.$inferSelect;

/** The network's FeeRouter state, or null before the indexer stored it. */
export async function protocolConfigRow(
  db: Reader,
  network: ProtocolConfigRow['network'],
): Promise<ProtocolConfigRow | null> {
  const [row] = await db.select().from(protocolConfig).where(eq(protocolConfig.network, network));
  return row ?? null;
}

export interface ProtocolTotals {
  /** Sum of the protocol share of every fee collection, raw units, per quote token. */
  protocolQuote: { quote: string; amount: bigint }[];
  /** Sum of Instant Trading fees in USD at each swap's block, RAY-scaled. */
  instantFeesUsdRay: bigint;
  /** Sum of tokens burned by buybacks of `platformToken`, raw units; 0 while it is unset. */
  burnedPlatformToken: bigint;
}

export async function protocolTotals(
  db: Reader,
  platformToken: string | null,
): Promise<ProtocolTotals> {
  const byQuote = await queryRows<{ quote: string; amount: string }>(
    db,
    sql`select t.quote, sum(f.protocol_quote)::text as amount
      from fee_collections f join tokens t on t.address = f.token
      group by t.quote order by t.quote`,
  );
  const [fees] = await queryRows<{ usd: string }>(
    db,
    sql`select coalesce(sum(fee_usd_ray), 0)::text as usd from trade_router_swaps`,
  );
  const [burned] = await queryRows<{ burned: string }>(
    db,
    platformToken === null
      ? sql`select '0' as burned`
      : sql`select coalesce(sum(burned), 0)::text as burned from buyback_burns
          where token = ${platformToken}`,
  );
  return {
    protocolQuote: byQuote.map((r) => ({ quote: r.quote, amount: BigInt(r.amount) })),
    instantFeesUsdRay: BigInt(fees?.usd ?? '0'),
    burnedPlatformToken: BigInt(burned?.burned ?? '0'),
  };
}
