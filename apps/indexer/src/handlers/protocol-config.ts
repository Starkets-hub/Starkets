/**
 * FeeRouter state in `protocol_config`. The contract emits no event for its initial wallets and
 * none carries the stage or inflow in full, so the state is read through its views: at startup
 * when there is no row (`seedProtocolConfig`), and after each FeeWalletsUpdated, StageAdvanced
 * or PlatformTokenSet (the fee router handler).
 */
import { FeltCursor, type Network } from '@starkets/chain';
import { type Db, type DbTx, protocolConfig, ZERO_FELT } from '@starkets/db';
import { eq } from 'drizzle-orm';
import type { Rpc } from '../rpc.ts';

export interface ProtocolState {
  treasury: string;
  growth: string;
  stage: number;
  treasuryInflowUsdc: bigint;
  /** Null until the owner sets it. */
  platformToken: string | null;
}

/** Reads the FeeRouter state as of the end of `blockNumber`. */
export async function readProtocolState(
  rpc: Rpc,
  network: Network,
  blockNumber: number,
): Promise<ProtocolState> {
  const view = async (entrypoint: string) =>
    new FeltCursor(
      entrypoint,
      'data',
      await rpc.call({ contract: network.feeRouter, entrypoint, blockNumber }),
    );
  const read = async <T>(entrypoint: string, decode: (c: FeltCursor) => T): Promise<T> => {
    const c = await view(entrypoint);
    const v = decode(c);
    c.end();
    return v;
  };
  const [treasury, growth, stage, treasuryInflowUsdc, platformToken] = await Promise.all([
    read('treasury', (c) => c.readAddress()),
    read('growth', (c) => c.readAddress()),
    read('stage', (c) => c.readU8()),
    read('treasury_inflow_usdc', (c) => c.readU256()),
    read('platform_token', (c) => c.readAddress()),
  ]);
  return {
    treasury,
    growth,
    stage,
    treasuryInflowUsdc,
    platformToken: platformToken === ZERO_FELT ? null : platformToken,
  };
}

/** Upserts the network's row; the stage threshold comes from the network config. */
export async function writeProtocolConfig(
  db: Db | DbTx,
  network: Network,
  state: ProtocolState,
  blockNumber: number,
): Promise<void> {
  const fields = {
    ...state,
    stageThresholdUsdc: network.stageThresholdUsdc,
    updatedBlock: blockNumber,
  };
  await db
    .insert(protocolConfig)
    .values({ network: network.name, ...fields })
    .onConflictDoUpdate({ target: protocolConfig.network, set: fields });
}

/**
 * Startup seeding: reads and stores the FeeRouter state at `blockNumber` when the network has no
 * row yet. Returns whether it wrote one. The indexer passes `max(cursor, deploymentBlock)`: the
 * indexed cursor, except on a fresh database, whose cursor is the block below the deployment,
 * where the FeeRouter does not exist yet.
 */
export async function seedProtocolConfig(
  db: Db,
  rpc: Rpc,
  network: Network,
  blockNumber: number,
): Promise<boolean> {
  const existing = await db
    .select({ network: protocolConfig.network })
    .from(protocolConfig)
    .where(eq(protocolConfig.network, network.name));
  if (existing.length > 0) return false;
  await writeProtocolConfig(
    db,
    network,
    await readProtocolState(rpc, network, blockNumber),
    blockNumber,
  );
  return true;
}
