/**
 * The indexer's environment, read once at startup: the database, the network and its RPC, the
 * poll and Points intervals and the metadata gateway. Every invalid value fails startup with
 * one sentence that names the variable. URLs can carry credentials or API keys, so an error
 * shows only a URL's scheme and host (`maskUrl`), never the value as given.
 */
import { loadNetwork, NETWORK_CONFIGS, type Network } from '@starkets/chain';
import { parseIpfsGateway } from './safe-fetch.ts';

type Env = Readonly<Record<string, string | undefined>>;

export interface IndexerConfig {
  databaseUrl: string;
  /** The network, with `STARKNET_RPC_URL` and the fixed-price overrides applied. */
  network: Network;
  /** Pause after a poll that found nothing new, or a node that lags. */
  pollIntervalMs: number;
  /** Time between two runs of the Points epochs. */
  pointsIntervalMs: number;
  /** Where `ipfs://` metadata URIs are fetched from. */
  ipfsGateway: URL;
}

/** A second is short enough to follow the chain closely and cheap on a public RPC. */
export const DEFAULT_POLL_INTERVAL_MS = 1000;
const MIN_POLL_INTERVAL_MS = 100;
const MAX_POLL_INTERVAL_MS = 600_000;
/**
 * Epochs are whole UTC hours, so a run every five minutes writes each one within minutes of its
 * end, and an idle run costs a few reads.
 */
export const DEFAULT_POINTS_INTERVAL_SECONDS = 300;
const MIN_POINTS_INTERVAL_SECONDS = 10;
const MAX_POINTS_INTERVAL_SECONDS = 86_400;

const value = (env: Env, key: string): string | undefined => {
  const v = env[key];
  return v === undefined || v === '' ? undefined : v;
};

/**
 * `raw` reduced to its scheme and host, for messages: credentials, path, query and fragment,
 * where keys live, are replaced by `***`. A value that is no URL is not repeated at all.
 */
export function maskUrl(raw: string): string {
  if (!URL.canParse(raw)) return '(not a URL)';
  const url = new URL(raw);
  const host = url.host;
  const hidden =
    url.username !== '' ||
    url.password !== '' ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search !== '' ||
    url.hash !== '';
  return `${url.protocol}//${host}/${hidden ? '***' : ''}`;
}

/** A whole number from `min` to `max` in `key`, or `fallback` when unset. */
function wholeNumber(env: Env, key: string, fallback: number, min: number, max: number): number {
  const text = value(env, key) ?? String(fallback);
  const n = Number(text);
  if (!/^\d{1,9}$/.test(text) || n < min || n > max) {
    throw new Error(
      `${key} must be a whole number from ${min} to ${max}; got ${JSON.stringify(text)}.`,
    );
  }
  return n;
}

function databaseUrl(env: Env): string {
  const url = value(env, 'DATABASE_URL');
  if (url === undefined) {
    throw new Error('DATABASE_URL is not set; set it to the PostgreSQL URL the indexer writes to.');
  }
  const protocol = URL.canParse(url) ? new URL(url).protocol : '';
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new Error(
      `DATABASE_URL must be a postgres:// or postgresql:// URL; got ${maskUrl(url)}.`,
    );
  }
  return url;
}

function network(env: Env): Network {
  const name = value(env, 'STARKETS_NETWORK') ?? 'sepolia';
  if (name !== 'sepolia' && name !== 'mainnet') {
    throw new Error(`STARKETS_NETWORK must be sepolia or mainnet; got ${JSON.stringify(name)}.`);
  }
  if (NETWORK_CONFIGS[name].deployment === null) {
    throw new Error(
      `STARKETS_NETWORK is ${name}, which has no Starkets deployment yet, so there is nothing to index.`,
    );
  }
  // Checked here, before `loadNetwork`, whose message would repeat the URL with its key.
  const rpc = value(env, 'STARKNET_RPC_URL');
  if (rpc !== undefined) {
    const protocol = URL.canParse(rpc) ? new URL(rpc).protocol : '';
    if (protocol !== 'https:' && protocol !== 'http:') {
      throw new Error(`STARKNET_RPC_URL must be an http(s) URL; got ${maskUrl(rpc)}.`);
    }
  }
  return loadNetwork(name, env);
}

function ipfsGateway(env: Env): URL {
  const raw = value(env, 'IPFS_GATEWAY');
  try {
    return parseIpfsGateway(raw);
  } catch {
    throw new Error(
      `IPFS_GATEWAY must be an https URL on the default port ending in "/", without credentials, query or fragment; got ${maskUrl(raw ?? '')}.`,
    );
  }
}

export function parseIndexerConfig(env: Env): IndexerConfig {
  return {
    databaseUrl: databaseUrl(env),
    network: network(env),
    pollIntervalMs: wholeNumber(
      env,
      'INDEXER_POLL_INTERVAL_MS',
      DEFAULT_POLL_INTERVAL_MS,
      MIN_POLL_INTERVAL_MS,
      MAX_POLL_INTERVAL_MS,
    ),
    pointsIntervalMs:
      wholeNumber(
        env,
        'POINTS_EPOCH_INTERVAL_SECONDS',
        DEFAULT_POINTS_INTERVAL_SECONDS,
        MIN_POINTS_INTERVAL_SECONDS,
        MAX_POINTS_INTERVAL_SECONDS,
      ) * 1000,
    ipfsGateway: ipfsGateway(env),
  };
}
