/**
 * Every row the handlers write, table by table, in a stable order: two databases hold the same
 * indexed state exactly when their dumps are equal.
 */
import {
  balances,
  buybackBurns,
  candles,
  claims,
  type Db,
  feeCollections,
  feeWallets,
  graduationEvents,
  pools,
  positions,
  positionTransfers,
  positionUpdates,
  protocolConfig,
  protocolSplits,
  quoteConfigs,
  swaps,
  tokens,
  tradeRouterSwaps,
  transfers,
} from '@starkets/db';

export const HANDLER_TABLES = {
  tokens,
  pools,
  swaps,
  transfers,
  balances,
  candles,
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
  positions,
  protocolConfig,
};

export type TableDump = Record<keyof typeof HANDLER_TABLES, Record<string, unknown>[]>;

const stable = (row: Record<string, unknown>) =>
  JSON.stringify(row, (_, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));

export async function dumpTables(db: Db): Promise<TableDump> {
  const out: Partial<TableDump> = {};
  for (const [name, table] of Object.entries(HANDLER_TABLES)) {
    const rows: Record<string, unknown>[] = await db.select().from(table);
    out[name as keyof TableDump] = rows.sort((a, b) => stable(a).localeCompare(stable(b)));
  }
  return out as TableDump;
}
