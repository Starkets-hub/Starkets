/**
 * Serves the views the launch handler reads for each new token: the token's `name`, `symbol`
 * and `metadata_uri`, and the Launcher's `info(token)`.
 */
import { type Network, normalizeAddress, type PoolKey } from '@starkets/chain';
import { byteArrayFelts, type LaunchSpec, launchInfoFelts } from './events.ts';
import type { FakeChain } from './fake-rpc.ts';

export interface ServedLaunch {
  spec: LaunchSpec;
  name: string;
  symbol: string;
  metadataUri: string;
  payoutWallet: string;
  poolKey: PoolKey;
  bounds: { lower: bigint; upper: bigint };
}

/** Ekubo's pool fee for a tax in basis points, as the Launcher derives it. */
export const poolFee = (taxBps: number): bigint => (BigInt(taxBps) * 2n ** 128n) / 10_000n;

export class LaunchViews {
  readonly #chain: FakeChain;
  readonly #launches = new Map<string, ServedLaunch>();

  constructor(chain: FakeChain, network: Network) {
    this.#chain = chain;
    chain.onCall(network.launcher, 'info', (calldata, blockNumber) => {
      const launch = this.#launches.get(normalizeAddress(calldata[0] ?? '0x0'));
      if (launch === undefined) throw new Error(`no launch served for ${calldata[0]}`);
      const ts = this.#chain.block(blockNumber).timestamp;
      return launchInfoFelts(launch.spec, launch.payoutWallet, launch.poolKey, launch.bounds, ts);
    });
  }

  add(launch: ServedLaunch): void {
    const token = launch.spec.token;
    this.#launches.set(normalizeAddress(token), launch);
    this.#chain.onCall(token, 'name', () => byteArrayFelts(launch.name));
    this.#chain.onCall(token, 'symbol', () => byteArrayFelts(launch.symbol));
    this.#chain.onCall(token, 'metadata_uri', () => byteArrayFelts(launch.metadataUri));
  }
}
