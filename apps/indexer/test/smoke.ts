/**
 * The Sepolia smoke launch replayed at its real block numbers, with the token views served the
 * way the chain answers them. Values come from the captured receipts and the launch calldata.
 */
import { type Network, type PoolKey, poolId } from '@starkets/chain';
import { ZERO_FELT } from '@starkets/db';
import type { LaunchSpec } from './events.ts';
import { FakeChain, type FixtureName, fixtureTx, SMOKE_TOKEN, type TxInput } from './fake-rpc.ts';
import { LaunchViews } from './launches.ts';

export const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
/** The deployer account: creator, payout wallet and trader of the smoke launch. */
export const DEPLOYER = '0x0258407ea3ad71b20f4c0d41b187d405ad31ea66b68541e5b3960b7b85add981';

/** Blocks of the captured transactions. */
export const SMOKE_BLOCKS: Readonly<Record<FixtureName, number>> = {
  launch: 19315996,
  buy: 19316012,
  sell: 19316016,
  collect: 19316017,
  claim: 19316019,
};

export const SMOKE_POOL_KEY: PoolKey = {
  token0: STRK,
  token1: SMOKE_TOKEN,
  fee: 3402823669209384634633746074317682114n,
  tickSpacing: 1000n,
  extension: ZERO_FELT,
};
export const SMOKE_POOL_ID = poolId(SMOKE_POOL_KEY);

export const SMOKE_LAUNCH: LaunchSpec = {
  token: SMOKE_TOKEN,
  creator: DEPLOYER,
  quote: STRK,
  taxBps: 100,
  creatorWalletBps: 5000,
  guardSeconds: 600n,
  positionId: 11418n,
  initialTick: 9490000n,
  memeIsToken0: false,
  devBuyOut: 13094293777256364258034n,
  viaAgent: false,
};

/** Appends `tx` at block `n`, after empty blocks up to it. */
export function addAt(chain: FakeChain, n: number, ...txs: TxInput[]): void {
  chain.addEmptyBlocks(n - chain.head - 1);
  chain.addBlock(...txs);
}

/** A chain from just below the deployment holding the five smoke transactions up to `last`. */
export function smokeChain(
  network: Network,
  last: FixtureName = 'claim',
): { chain: FakeChain; views: LaunchViews } {
  const chain = new FakeChain(network.deploymentBlock - 1);
  const views = new LaunchViews(chain, network);
  views.add({
    spec: SMOKE_LAUNCH,
    // From the launch calldata: name, symbol and metadata URI as passed to `launch`.
    name: 'Starkets Smoke',
    symbol: 'SMOKE',
    metadataUri: '',
    payoutWallet: DEPLOYER,
    poolKey: SMOKE_POOL_KEY,
    bounds: { lower: -88722000n, upper: 9490000n },
  });
  for (const [name, block] of Object.entries(SMOKE_BLOCKS) as [FixtureName, number][]) {
    addAt(chain, block, fixtureTx(name));
    if (name === last) break;
  }
  return { chain, views };
}
