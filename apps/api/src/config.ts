/**
 * The API's environment: where the database is, which network it serves, the port and the IPFS
 * gateway image links are rewritten onto. Invalid values fail at startup, never on a request.
 */
import type { NetworkName } from '@starkets/chain';

type Env = Record<string, string | undefined>;

export interface ApiConfig {
  databaseUrl: string;
  network: NetworkName;
  port: number;
  ipfsGateway: string;
}

export const DEFAULT_PORT = 3000;
export const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/';

const value = (env: Env, key: string): string | undefined => {
  const v = env[key];
  return v === undefined || v === '' ? undefined : v;
};

export function parseApiConfig(env: Env): ApiConfig {
  const databaseUrl = value(env, 'DATABASE_URL');
  if (databaseUrl === undefined) {
    throw new Error('DATABASE_URL is not set; set it to the PostgreSQL URL the indexer writes to.');
  }
  const network = value(env, 'STARKETS_NETWORK') ?? 'sepolia';
  if (network !== 'sepolia' && network !== 'mainnet') {
    throw new Error(`STARKETS_NETWORK must be sepolia or mainnet; got ${JSON.stringify(network)}.`);
  }
  const portText = value(env, 'PORT') ?? String(DEFAULT_PORT);
  const port = Number(portText);
  if (!/^\d{1,5}$/.test(portText) || port < 1 || port > 65_535) {
    throw new Error(
      `PORT must be a whole number from 1 to 65535; got ${JSON.stringify(portText)}.`,
    );
  }
  const ipfsGateway = value(env, 'IPFS_GATEWAY') ?? DEFAULT_IPFS_GATEWAY;
  if (!URL.canParse(ipfsGateway)) throw gatewayError(ipfsGateway);
  const url = new URL(ipfsGateway);
  if (
    url.protocol !== 'https:' ||
    url.search !== '' ||
    url.hash !== '' ||
    !ipfsGateway.endsWith('/')
  ) {
    throw gatewayError(ipfsGateway);
  }
  return { databaseUrl, network, port, ipfsGateway };
}

const gatewayError = (raw: string) =>
  new Error(`IPFS_GATEWAY must be an https URL ending in "/"; got ${JSON.stringify(raw)}.`);
