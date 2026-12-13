/**
 * QuoteRegistry state per quote token, from the indexed config events: whether the latest event
 * enables it, and the start tick of its latest executed config.
 */
import { sql } from 'drizzle-orm';
import type { Db, DbTx } from '../client.ts';
import { queryRows } from '../client.ts';

type Reader = Db | DbTx;

export interface QuoteConfigState {
  /** As the latest config event of the token sets it. */
  enabled: boolean;
  /** Launch start tick of the latest executed config; null before any is executed. */
  startTick: bigint | null;
}

/** The state of each of `tokens` that has any config event; tokens without one are absent. */
export async function quoteConfigStates(
  db: Reader,
  tokens: readonly string[],
): Promise<Map<string, QuoteConfigState>> {
  const out = new Map<string, QuoteConfigState>();
  if (tokens.length === 0) return out;
  const list = sql.join(
    tokens.map((t) => sql`${t}`),
    sql`, `,
  );
  const rows = await queryRows<{ token: string; enabled: boolean; start_tick: string | null }>(
    db,
    sql`select l.token, l.enabled, (select e.start_tick from quote_configs e
          where e.token = l.token and e.event = 'executed'
          order by e.block_number desc, e.tx_index desc, e.event_index desc
          limit 1)::text as start_tick
      from (select distinct on (c.token) c.token, c.enabled from quote_configs c
        where c.token in (${list})
        order by c.token, c.block_number desc, c.tx_index desc, c.event_index desc) l`,
  );
  for (const r of rows) {
    out.set(r.token, {
      enabled: r.enabled,
      startTick: r.start_tick === null ? null : BigInt(r.start_tick),
    });
  }
  return out;
}
