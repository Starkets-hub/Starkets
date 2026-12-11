/**
 * Builders for synthetic events in the exact Cairo layouts the decoders read, and the
 * serialised view results the launch handler reads over `starknet_call`.
 */
import { type Network, type PoolKey, SELECTORS } from '@starkets/chain';
import { type FakeEvent, felt } from './fake-rpc.ts';

const U128 = 2n ** 128n;

export const u256 = (v: bigint): string[] => [felt(v % U128), felt(v / U128)];
export const i129 = (v: bigint): string[] => (v < 0n ? [felt(-v), felt(1)] : [felt(v), felt(0)]);
const bool = (b: boolean) => felt(b ? 1 : 0);

const poolKeyFelts = (k: PoolKey): string[] => [
  k.token0,
  k.token1,
  felt(k.fee),
  felt(k.tickSpacing),
  k.extension,
];

/** A Cairo `ByteArray`: full 31-byte words, then the pending word and its length. */
export function byteArrayFelts(text: string): string[] {
  const bytes = new TextEncoder().encode(text);
  const word = (from: number, to: number) =>
    felt(bytes.subarray(from, to).reduce((acc, b) => (acc << 8n) | BigInt(b), 0n));
  const full = Math.floor(bytes.length / 31);
  const words = Array.from({ length: full }, (_, i) => word(i * 31, i * 31 + 31));
  return [felt(full), ...words, word(full * 31, bytes.length), felt(bytes.length - full * 31)];
}

export interface LaunchSpec {
  token: string;
  creator: string;
  quote: string;
  taxBps: number;
  creatorWalletBps: number;
  guardSeconds: bigint;
  positionId: bigint;
  initialTick: bigint;
  memeIsToken0: boolean;
  devBuyOut: bigint;
  viaAgent: boolean;
}

export function tokenLaunched(network: Network, s: LaunchSpec): FakeEvent {
  return {
    from_address: network.launcher,
    keys: [SELECTORS.TokenLaunched, s.token, s.creator],
    data: [
      s.quote,
      felt(s.taxBps),
      felt(s.creatorWalletBps),
      felt(s.guardSeconds),
      felt(s.positionId),
      ...i129(s.initialTick),
      bool(s.memeIsToken0),
      ...u256(s.devBuyOut),
      bool(s.viaAgent),
    ],
  };
}

export function poolInitialized(
  network: Network,
  key: PoolKey,
  tick: bigint,
  sqrt: bigint,
): FakeEvent {
  return {
    from_address: network.ekubo.core,
    keys: [SELECTORS.PoolInitialized],
    data: [...poolKeyFelts(key), ...i129(tick), ...u256(sqrt)],
  };
}

export interface SwapSpec {
  delta0: bigint;
  delta1: bigint;
  sqrtRatioAfter: bigint;
  tickAfter: bigint;
  liquidityAfter: bigint;
}

export function ekuboSwapped(network: Network, key: PoolKey, s: SwapSpec): FakeEvent {
  return {
    from_address: network.ekubo.core,
    keys: [SELECTORS.Swapped],
    data: [
      network.ekubo.router,
      ...poolKeyFelts(key),
      ...i129(s.delta0 > 0n ? s.delta0 : s.delta1), // amount
      bool(s.delta0 <= 0n), // is_token1
      ...u256(0n), // sqrt_ratio_limit
      felt(0), // skip_ahead
      ...i129(s.delta0),
      ...i129(s.delta1),
      ...u256(s.sqrtRatioAfter),
      ...i129(s.tickAfter),
      felt(s.liquidityAfter),
    ],
  };
}

export function positionUpdated(
  network: Network,
  key: PoolKey,
  positionId: bigint,
  bounds: { lower: bigint; upper: bigint },
  liquidityDelta: bigint,
): FakeEvent {
  return {
    from_address: network.ekubo.core,
    keys: [SELECTORS.PositionUpdated],
    data: [
      network.ekubo.positions,
      ...poolKeyFelts(key),
      felt(positionId),
      ...i129(bounds.lower),
      ...i129(bounds.upper),
      ...i129(liquidityDelta),
      ...i129(0n),
      ...i129(0n),
    ],
  };
}

export function nftTransfer(network: Network, from: string, to: string, id: bigint): FakeEvent {
  return {
    from_address: network.ekubo.positionsNft,
    keys: [SELECTORS.Transfer],
    data: [from, to, ...u256(id)],
  };
}

const launcherEvent = (network: Network, keys: string[], data: string[]): FakeEvent => ({
  from_address: network.launcher,
  keys,
  data,
});

export const gradArmed = (network: Network, token: string, at: bigint) =>
  launcherEvent(network, [SELECTORS.GradArmed, token], [felt(at)]);
export const gradReset = (network: Network, token: string) =>
  launcherEvent(network, [SELECTORS.GradReset, token], []);
export const graduated = (network: Network, token: string, at: bigint) =>
  launcherEvent(network, [SELECTORS.Graduated, token], [felt(at)]);

const feeRouterEvent = (network: Network, keys: string[], data: string[]): FakeEvent => ({
  from_address: network.feeRouter,
  keys,
  data,
});

export const split = (
  network: Network,
  stage: number,
  buyback: bigint,
  treasury: bigint,
  growth: bigint,
) =>
  feeRouterEvent(
    network,
    [SELECTORS.Split],
    [felt(stage), ...u256(buyback), ...u256(treasury), ...u256(growth)],
  );
export const buybackBurned = (
  network: Network,
  token: string,
  tokenIn: string,
  amountIn: bigint,
  burned: bigint,
) =>
  feeRouterEvent(
    network,
    [SELECTORS.BuybackBurned, token],
    [tokenIn, ...u256(amountIn), ...u256(burned)],
  );
export const feeWalletsUpdated = (network: Network, treasury: string, growth: string) =>
  feeRouterEvent(network, [SELECTORS.FeeWalletsUpdated], [treasury, growth]);
export const stageAdvanced = (network: Network, atInflow: bigint) =>
  feeRouterEvent(network, [SELECTORS.StageAdvanced], u256(atInflow));
export const platformTokenSet = (network: Network, token: string) =>
  feeRouterEvent(network, [SELECTORS.PlatformTokenSet], [token]);

/** The TradeRouter's `Swapped`: trader and both tokens in the keys, the amounts in the data. */
export const tradeRouterSwapped = (
  network: Network,
  s: { trader: string; tokenIn: string; tokenOut: string; amountIn: bigint; amountOut: bigint },
): FakeEvent => ({
  from_address: network.tradeRouter,
  keys: [SELECTORS.Swapped, s.trader, s.tokenIn, s.tokenOut],
  data: [...u256(s.amountIn), ...u256(s.amountOut), ...u256(0n)],
});

export const quoteExecuted = (
  network: Network,
  token: string,
  startTick: bigint,
  isStock: boolean,
  enabled: boolean,
): FakeEvent => ({
  from_address: network.quoteRegistry,
  keys: [SELECTORS.QuoteExecuted, token],
  data: [...i129(startTick), bool(isStock), bool(enabled)],
});
export const quoteEnabled = (network: Network, token: string, enabled: boolean): FakeEvent => ({
  from_address: network.quoteRegistry,
  keys: [SELECTORS.QuoteEnabled, token],
  data: [bool(enabled)],
});

/** The serialised `LaunchInfo` the Launcher's `info(token)` view returns. */
export function launchInfoFelts(
  s: LaunchSpec,
  payoutWallet: string,
  poolKey: PoolKey,
  bounds: { lower: bigint; upper: bigint },
  launchedAt: number,
): string[] {
  return [
    s.creator,
    payoutWallet,
    s.quote,
    ...poolKeyFelts(poolKey),
    ...i129(bounds.lower),
    ...i129(bounds.upper),
    felt(s.positionId),
    bool(s.memeIsToken0),
    ...i129(s.initialTick),
    felt(s.taxBps),
    felt(s.creatorWalletBps),
    felt(launchedAt),
    bool(false), // graduated
    felt(0), // grad_first_seen
    bool(s.viaAgent),
  ];
}
