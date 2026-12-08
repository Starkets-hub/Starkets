/**
 * What a `tokens` row needs beyond TokenLaunched: the token's name, symbol and metadata URI, and
 * the payout wallet from the Launcher's launch record. Read over RPC before the range commits.
 */
import { FeltCursor, type Network, type PoolKey } from '@starkets/chain';
import type { Rpc } from '../rpc.ts';

export interface LaunchViews {
  name: string;
  symbol: string;
  metadataUri: string;
  payoutWallet: string;
  /** The pool key the Launcher recorded, checked against the one the indexer derives. */
  poolKey: PoolKey;
}

/** Reads the views of `token` as of `blockNumber`, its launch block. */
export async function readLaunchViews(
  rpc: Rpc,
  network: Network,
  token: string,
  blockNumber: number,
): Promise<LaunchViews> {
  const view = (contract: string, entrypoint: string, calldata: string[] = []) =>
    rpc.call({ contract, entrypoint, calldata, blockNumber });
  const [name, symbol, metadataUri, info] = await Promise.all([
    view(token, 'name'),
    view(token, 'symbol'),
    view(token, 'metadata_uri'),
    view(network.launcher, 'info', [token]),
  ]);
  return {
    name: readText('name', name),
    symbol: readText('symbol', symbol),
    metadataUri: readText('metadata_uri', metadataUri),
    ...readLaunchInfo(info),
  };
}

/**
 * A Cairo ByteArray as text. Invalid UTF-8 becomes U+FFFD, and NUL characters are dropped:
 * Postgres `text` cannot store them, and a creator chooses these bytes freely.
 */
function readText(entrypoint: string, felts: readonly string[]): string {
  const c = new FeltCursor(entrypoint, 'data', felts);
  const bytes = c.readByteArray();
  c.end();
  return new TextDecoder('utf-8').decode(bytes).replaceAll('\u0000', '');
}

/** The payout wallet and pool key of a serialised `LaunchInfo`; its full layout is checked. */
function readLaunchInfo(felts: readonly string[]): Pick<LaunchViews, 'payoutWallet' | 'poolKey'> {
  const c = new FeltCursor('info', 'data', felts);
  c.readAddress(); // creator
  const payoutWallet = c.readAddress();
  c.readAddress(); // quote_token
  const poolKey: PoolKey = {
    token0: c.readAddress(),
    token1: c.readAddress(),
    fee: c.readU128(),
    tickSpacing: c.readU128(),
    extension: c.readAddress(),
  };
  // bounds, position_id, meme_is_token0, initial_tick, tax_bps, creator_wallet_bps,
  // launched_at, graduated, grad_first_seen, via_agent: TokenLaunched carries what is needed.
  c.readI129();
  c.readI129();
  c.readU64();
  c.readBool();
  c.readI129();
  c.readU16();
  c.readU16();
  c.readU64();
  c.readBool();
  c.readU64();
  c.readBool();
  c.end();
  return { payoutWallet, poolKey };
}
