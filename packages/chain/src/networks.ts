/**
 * Network configuration: RPC, Starkets and Ekubo addresses, quote assets and stock listings.
 * Switching networks or recording a redeployment means editing this file only.
 */
import { hash } from 'starknet';
import sepoliaDeployment from '../../../contracts/deployments/sepolia.json' with { type: 'json' };
import { fromDecimalString, RAY } from './fixed.ts';

export type NetworkName = 'sepolia' | 'mainnet';

/** Ekubo pool key. `token0 < token1` numerically; `fee` is a 0.128 fixed-point fraction. */
export interface PoolKey {
  token0: string;
  token1: string;
  fee: bigint;
  tickSpacing: bigint;
  extension: string;
}

/** How a quote asset is valued in USD. `priceRay` is USD per whole token, scaled by RAY. */
export type UsdSource =
  | { source: 'usdc' }
  | { source: 'pool'; poolKey: PoolKey }
  | { source: 'fixed'; priceRay: bigint };

export interface QuoteAsset {
  address: string;
  symbol: string;
  decimals: number;
  kind: 'crypto' | 'stock';
  usd: UsdSource;
}

export interface StockAsset extends QuoteAsset {
  kind: 'stock';
  ticker: string;
  issuerName: string;
  /** The official stock/USDC Ekubo pool. */
  entryPool: PoolKey;
  /** Pyth price feed ID as Hermes lists it (64 hex digits, no 0x prefix). */
  pythFeedId: string;
  /** Decimal multiplier from the Pyth reference price to the value of one token. */
  referenceMultiplier: string;
  /** Untruncated token name. Starknet copies cut names to 31 bytes. */
  fullName: string;
}

export interface EkuboAddresses {
  core: string;
  positions: string;
  positionsNft: string;
  router: string;
}

/** A loaded network. Every address is normalised (see `normalizeAddress`). */
export interface Network {
  name: NetworkName;
  rpcUrl: string;
  /** Block of the Starkets deployment; indexing starts here. */
  deploymentBlock: number;
  launcher: string;
  quoteRegistry: string;
  feeRouter: string;
  tradeRouter: string;
  /** FeeRouter stage-2 threshold in raw USDC units. The contract has no view for it. */
  stageThresholdUsdc: bigint;
  ekubo: EkuboAddresses;
  /** Every launch quote asset: the crypto quotes, then the enrolled stocks. */
  quotes: QuoteAsset[];
  /** The enrolled stocks, also listed in `quotes`. */
  stocks: StockAsset[];
}

/** A fixed USD price with a default that the environment variable `env` overrides. */
export interface FixedUsdConfig {
  source: 'fixed';
  defaultUsd: string;
  env: string;
}

export type UsdSourceConfig = Exclude<UsdSource, { source: 'fixed' }> | FixedUsdConfig;

export interface QuoteConfig extends Omit<QuoteAsset, 'kind' | 'usd'> {
  kind: 'crypto';
  usd: UsdSourceConfig;
}

/** A stock listing. `address` and `entryPool` stay null until the token is enrolled. */
export interface StockConfig extends Omit<StockAsset, 'address' | 'entryPool' | 'usd'> {
  address: string | null;
  entryPool: PoolKey | null;
}

export interface Deployment {
  launcher: string;
  quoteRegistry: string;
  feeRouter: string;
  tradeRouter: string;
  block: number;
}

export interface NetworkConfig {
  name: NetworkName;
  /** Keyless public RPC, used unless `STARKNET_RPC_URL` is set. */
  defaultRpcUrl: string;
  /** Null until Starkets is deployed on the network. */
  deployment: Deployment | null;
  stageThresholdUsdc: bigint;
  ekubo: EkuboAddresses;
  quotes: QuoteConfig[];
  stocks: StockConfig[];
}

// Quote tokens. STRK and ETH have the same address on mainnet and Sepolia; both were checked
// with read-only `symbol()` and `decimals()` calls on each network.
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const ETH = '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';

/** STRK, Starknet's native fee token, at the same address on every network; normalised. */
export const NATIVE_FEE_TOKEN = STRK;
// Circle native USDC, 6 decimals. Source: https://developers.circle.com/stablecoins/usdc-contract-addresses
const SEPOLIA_USDC = '0x0512feAc6339Ff7889822cb5aA2a86C848e9D392bB0E3E237C008674feeD8343';
const MAINNET_USDC = '0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb';

// FeeRouter stage-2 threshold: 50,000 USDC in raw units, the default and production value in
// contracts/scripts/deploy_sepolia.sh (STAGE_THRESHOLD_DEFAULT).
const STAGE_THRESHOLD_USDC = 50_000_000_000n;

// Ekubo fee of 0.05% as a 0.128 fixed-point fraction, exactly as stored on-chain.
const FEE_0_05_PCT = 170141183460469235273462165868118016n;

/**
 * Official mainnet USD reference pools: the deepest Ekubo USDC pool of each quote, from
 * https://prod-api.ekubo.org/pair/0x534e5f4d41494e/<token>/<usdc>/pools, with non-zero
 * liquidity confirmed by `get_pool_liquidity` on Ekubo Core. USDC sorts below STRK and ETH.
 */
const MAINNET_USDC_POOL = (token: string): PoolKey => ({
  token0: MAINNET_USDC,
  token1: token,
  fee: FEE_0_05_PCT,
  tickSpacing: 1000n,
  extension: '0x0',
});

const ONDO = 'Ondo Global Markets';

/**
 * Ondo Global Markets stock tokens (18 decimals). `fullName` is the token's `name()` on
 * Ethereum. `pythFeedId` is the `Equity.US.<TICKER>/USD` regular-hours feed (09:30-16:00
 * America/New_York), the only US-equity match for the ticker at
 * https://hermes.pyth.network/v2/price_feeds?query=<TICKER>&asset_type=equity
 * (the other match is the 24/7 `Equity.Index` feed). Starknet addresses and entry pools are
 * filled in when each token is enrolled on StarkGate.
 */
const stock = (ticker: string, fullName: string, pythFeedId: string): StockConfig => ({
  address: null,
  symbol: `${ticker}on`,
  decimals: 18,
  kind: 'stock',
  ticker,
  issuerName: ONDO,
  entryPool: null,
  pythFeedId,
  referenceMultiplier: '1',
  fullName,
});

export const NETWORK_CONFIGS: Readonly<Record<NetworkName, NetworkConfig>> = {
  sepolia: {
    name: 'sepolia',
    defaultRpcUrl: 'https://starknet-sepolia.drpc.org',
    // contracts/deployments/sepolia.json, written by contracts/scripts/deploy_sepolia.sh.
    deployment: {
      launcher: sepoliaDeployment.launcher,
      quoteRegistry: sepoliaDeployment.quote_registry,
      feeRouter: sepoliaDeployment.fee_router,
      tradeRouter: sepoliaDeployment.trade_router,
      block: sepoliaDeployment.block,
    },
    stageThresholdUsdc: STAGE_THRESHOLD_USDC,
    // Source: https://ekubo.org/docs/reference/contracts/starknet-sepolia/ (as in
    // contracts/scripts/deploy_sepolia.sh). The NFT address is Positions.get_nft_address().
    ekubo: {
      core: '0x0444a09d96389aa7148f1aada508e30b71299ffe650d9c97fdaae38cb9a23384',
      positions: '0x06a2aee84bb0ed5dded4384ddd0e40e9c1372b818668375ab8e3ec08807417e5',
      positionsNft: '0x04afc78d6fec3b122fc1f60276f074e557749df1a77a93416451be72c435120f',
      router: '0x0045f933adf0607292468ad1c1dedaa74d5ad166392590e72676a34d01d7b763',
    },
    // Sepolia has no Ekubo USDC pools to price STRK and ETH, so both use a fixed USD price.
    // The defaults are overridable with STARKETS_STRK_USD and STARKETS_ETH_USD.
    quotes: [
      {
        address: STRK,
        symbol: 'STRK',
        decimals: 18,
        kind: 'crypto',
        usd: { source: 'fixed', defaultUsd: '0.0595', env: 'STARKETS_STRK_USD' },
      },
      {
        address: SEPOLIA_USDC,
        symbol: 'USDC',
        decimals: 6,
        kind: 'crypto',
        usd: { source: 'usdc' },
      },
      {
        address: ETH,
        symbol: 'ETH',
        decimals: 18,
        kind: 'crypto',
        usd: { source: 'fixed', defaultUsd: '1469.27', env: 'STARKETS_ETH_USD' },
      },
    ],
    stocks: [],
  },
  mainnet: {
    name: 'mainnet',
    defaultRpcUrl: 'https://starknet-rpc.publicnode.com',
    deployment: null,
    stageThresholdUsdc: STAGE_THRESHOLD_USDC,
    // Ekubo Starknet mainnet; the Router is the immutable v3.0.13 release.
    ekubo: {
      core: '0x00000005dd3D2F4429AF886cD1a3b08289DBcEa99A294197E9eB43b0e0325b4b',
      positions: '0x02e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067',
      positionsNft: '0x07b696af58c967c1b14c9dde0ace001720635a660a8e90c565ea459345318b30',
      router: '0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e',
    },
    quotes: [
      {
        address: STRK,
        symbol: 'STRK',
        decimals: 18,
        kind: 'crypto',
        usd: { source: 'pool', poolKey: MAINNET_USDC_POOL(STRK) },
      },
      {
        address: MAINNET_USDC,
        symbol: 'USDC',
        decimals: 6,
        kind: 'crypto',
        usd: { source: 'usdc' },
      },
      {
        address: ETH,
        symbol: 'ETH',
        decimals: 18,
        kind: 'crypto',
        usd: { source: 'pool', poolKey: MAINNET_USDC_POOL(ETH) },
      },
    ],
    stocks: [
      stock(
        'SPY',
        'SPDR S&P 500 ETF (Ondo Tokenized)',
        '19e09bb805456ada3979a7d1cbb4b6d63babc3a0f8e8a9509f68afa5c4c11cd5',
      ),
      stock(
        'NVDA',
        'NVIDIA (Ondo Tokenized)',
        'b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593',
      ),
      stock(
        'TSLA',
        'Tesla (Ondo Tokenized)',
        '16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1',
      ),
      stock(
        'AAPL',
        'Apple (Ondo Tokenized)',
        '49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688',
      ),
      stock(
        'COIN',
        'Coinbase (Ondo Tokenized)',
        'fee33f2a978bf32dd6b662b65ba8083c6773b494f8401194ec1870c640860245',
      ),
    ],
  },
};

// Starknet field prime, 2^251 + 17 * 2^192 + 1. Every address and felt is below it.
const FELT_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;
const U128_LIMIT = 2n ** 128n;
const HEX_FELT = /^0x[0-9a-fA-F]{1,64}$/;
const HTTP_URL = /^https?:\/\/[^\s/?#]+\S*$/i;

/** Canonical address form: `0x` plus 64 lowercase hex digits. */
export function normalizeAddress(address: string): string {
  if (!HEX_FELT.test(address) || BigInt(address) >= FELT_PRIME) {
    throw new Error(`not a Starknet address: ${JSON.stringify(address)}`);
  }
  return `0x${BigInt(address).toString(16).padStart(64, '0')}`;
}

/**
 * Stable pool identifier: the Poseidon hash of the five pool key fields, as `0x` plus 64 hex
 * digits. Address formatting does not change it.
 */
export function poolId(k: PoolKey): string {
  for (const [field, v] of [
    ['fee', k.fee],
    ['tickSpacing', k.tickSpacing],
  ] as const) {
    if (v < 0n || v >= U128_LIMIT) throw new RangeError(`pool key ${field} is not a u128: ${v}`);
  }
  const felts = [k.token0, k.token1, k.extension].map((a) => BigInt(normalizeAddress(a)));
  const [token0, token1, extension] = felts as [bigint, bigint, bigint];
  const h = hash.computePoseidonHashOnElements([token0, token1, k.fee, k.tickSpacing, extension]);
  return `0x${BigInt(h).toString(16).padStart(64, '0')}`;
}

function normalizePoolKey(k: PoolKey): PoolKey {
  return {
    token0: normalizeAddress(k.token0),
    token1: normalizeAddress(k.token1),
    fee: k.fee,
    tickSpacing: k.tickSpacing,
    extension: normalizeAddress(k.extension),
  };
}

type Env = Record<string, string | undefined>;

/** An environment value, with empty strings treated as unset. */
function envValue(env: Env, key: string): string | undefined {
  const v = env[key];
  return v === undefined || v === '' ? undefined : v;
}

function rpcUrl(cfg: NetworkConfig, env: Env): string {
  const url = envValue(env, 'STARKNET_RPC_URL');
  if (url === undefined) return cfg.defaultRpcUrl;
  if (!HTTP_URL.test(url)) {
    throw new Error(`STARKNET_RPC_URL: expected an http(s) URL, got ${JSON.stringify(url)}`);
  }
  return url;
}

function fixedPriceRay(cfg: FixedUsdConfig, env: Env): bigint {
  const value = envValue(env, cfg.env) ?? cfg.defaultUsd;
  let priceRay: bigint;
  try {
    priceRay = fromDecimalString(value, RAY);
  } catch {
    priceRay = 0n;
  }
  if (priceRay <= 0n) {
    throw new Error(
      `${cfg.env}: expected a positive decimal USD price, got ${JSON.stringify(value)}`,
    );
  }
  return priceRay;
}

function usdSource(cfg: UsdSourceConfig, env: Env): UsdSource {
  switch (cfg.source) {
    case 'usdc':
      return { source: 'usdc' };
    case 'pool':
      return { source: 'pool', poolKey: normalizePoolKey(cfg.poolKey) };
    case 'fixed':
      return { source: 'fixed', priceRay: fixedPriceRay(cfg, env) };
  }
}

/** The stock as a launch quote, or null while it is not enrolled. */
function enrolledStock(cfg: StockConfig): StockAsset | null {
  if (cfg.address === null) return null;
  if (cfg.entryPool === null) {
    throw new Error(`stock ${cfg.ticker} has an address but no entry pool`);
  }
  const entryPool = normalizePoolKey(cfg.entryPool);
  return {
    ...cfg,
    address: normalizeAddress(cfg.address),
    entryPool,
    usd: { source: 'pool', poolKey: entryPool },
  };
}

/**
 * Loads a configured network for the indexer and API. Throws when the network has no
 * Starkets deployment. Reads `STARKNET_RPC_URL` and the fixed-price overrides from `env`.
 */
export function loadNetwork(name: NetworkName, env: Env): Network {
  if (!Object.hasOwn(NETWORK_CONFIGS, name)) throw new Error(`unknown network: ${name}`);
  return resolveNetwork(NETWORK_CONFIGS[name], env);
}

/**
 * Turns a network config into a `Network`: validates and normalises every address, applies
 * the environment and keeps only enrolled stocks. `loadNetwork` uses it for the configured
 * networks; tests use it for synthetic ones.
 */
export function resolveNetwork(cfg: NetworkConfig, env: Env): Network {
  const d = cfg.deployment;
  if (d === null) throw new Error(`${cfg.name} has no Starkets deployment`);
  const stocks = cfg.stocks.map(enrolledStock).filter((s): s is StockAsset => s !== null);
  const quotes: QuoteAsset[] = cfg.quotes.map((q) => ({
    address: normalizeAddress(q.address),
    symbol: q.symbol,
    decimals: q.decimals,
    kind: q.kind,
    usd: usdSource(q.usd, env),
  }));
  return {
    name: cfg.name,
    rpcUrl: rpcUrl(cfg, env),
    deploymentBlock: d.block,
    launcher: normalizeAddress(d.launcher),
    quoteRegistry: normalizeAddress(d.quoteRegistry),
    feeRouter: normalizeAddress(d.feeRouter),
    tradeRouter: normalizeAddress(d.tradeRouter),
    stageThresholdUsdc: cfg.stageThresholdUsdc,
    ekubo: {
      core: normalizeAddress(cfg.ekubo.core),
      positions: normalizeAddress(cfg.ekubo.positions),
      positionsNft: normalizeAddress(cfg.ekubo.positionsNft),
      router: normalizeAddress(cfg.ekubo.router),
    },
    quotes: [...quotes, ...stocks],
    stocks,
  };
}
