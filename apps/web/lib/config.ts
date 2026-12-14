/**
 * The web app's settings, read from the environment. Unset or empty keeps the keyless default
 * that .env.example lists; a bad value fails the build with one sentence that names the
 * variable. NEXT_PUBLIC_ values are built into the browser bundle, so none may carry
 * credentials.
 */

export type Network = 'sepolia' | 'mainnet';

/** The settings the browser sees: each is built into the page. */
export interface PublicConfig {
  /** Base URL of the Starkets API (NEXT_PUBLIC_API_URL). */
  apiUrl: string;
  /** Live stream WebSocket URL (NEXT_PUBLIC_WS_URL). */
  wsUrl: string;
  network: Network;
  /** Starknet JSON-RPC endpoint the browser reads from (NEXT_PUBLIC_RPC_URL). */
  rpcUrl: string;
  /** SNIP-29 paymaster (NEXT_PUBLIC_PAYMASTER_URL). */
  paymasterUrl: string;
}

export interface WebConfig extends PublicConfig {
  /** Server only: the gateway creator images are fetched through by next/image (IPFS_GATEWAY). */
  ipfsGateway: URL;
}

export type WebEnv = Readonly<Record<string, string | undefined>>;

const DEFAULT_API_URL = 'http://localhost:3000';
const DEFAULT_WS_URL = 'ws://localhost:3000/v1/stream';
const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
const DEFAULT_RPC_URL: Record<Network, string> = {
  sepolia: 'https://starknet-sepolia.drpc.org',
  mainnet: 'https://starknet-rpc.publicnode.com',
};
const DEFAULT_PAYMASTER_URL: Record<Network, string> = {
  sepolia: 'https://sepolia.paymaster.avnu.fi',
  mainnet: 'https://starknet.paymaster.avnu.fi',
};

export function parseWebConfig(env: WebEnv): WebConfig {
  return { ...parsePublicConfig(env), ipfsGateway: ipfsGateway(env) };
}

export function parsePublicConfig(env: WebEnv): PublicConfig {
  const network = value(env, 'NEXT_PUBLIC_NETWORK') ?? 'sepolia';
  if (network !== 'sepolia' && network !== 'mainnet') {
    throw new Error(
      `NEXT_PUBLIC_NETWORK must be sepolia or mainnet; got ${JSON.stringify(network)}.`,
    );
  }
  return {
    apiUrl: publicUrl(env, 'NEXT_PUBLIC_API_URL', DEFAULT_API_URL, ['http:', 'https:']),
    wsUrl: publicUrl(env, 'NEXT_PUBLIC_WS_URL', DEFAULT_WS_URL, ['ws:', 'wss:']),
    network,
    rpcUrl: publicUrl(env, 'NEXT_PUBLIC_RPC_URL', DEFAULT_RPC_URL[network], ['http:', 'https:']),
    paymasterUrl: publicUrl(env, 'NEXT_PUBLIC_PAYMASTER_URL', DEFAULT_PAYMASTER_URL[network], [
      'http:',
      'https:',
    ]),
  };
}

let current: PublicConfig | undefined;

/**
 * The public settings of this build. Each NEXT_PUBLIC_ variable is named in full so that Next.js
 * inlines it: the browser bundle and the server see the same values, which the build validated.
 * Server-only settings stay out, so a runtime value the build never saw cannot break a page.
 */
export function publicConfig(): PublicConfig {
  current ??= parsePublicConfig({
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
    NEXT_PUBLIC_WS_URL: process.env.NEXT_PUBLIC_WS_URL,
    NEXT_PUBLIC_NETWORK: process.env.NEXT_PUBLIC_NETWORK,
    NEXT_PUBLIC_RPC_URL: process.env.NEXT_PUBLIC_RPC_URL,
    NEXT_PUBLIC_PAYMASTER_URL: process.env.NEXT_PUBLIC_PAYMASTER_URL,
  });
  return current;
}

function value(env: WebEnv, key: string): string | undefined {
  const raw = env[key]?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function publicUrl(env: WebEnv, key: string, fallback: string, protocols: string[]): string {
  const raw = value(env, key);
  if (raw === undefined) return fallback;
  const url = parseUrl(raw);
  const schemes = protocols.map((p) => p.slice(0, -1)).join(' or ');
  if (url === null || !protocols.includes(url.protocol)) {
    throw new Error(`${key} must be an absolute ${schemes} URL; got ${JSON.stringify(raw)}.`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(
      `${key} must not carry credentials, because it is built into the page every visitor loads.`,
    );
  }
  return raw;
}

/** The same rule as the API's: an https URL ending in "/", so `<cid>` appends to it. */
function ipfsGateway(env: WebEnv): URL {
  const raw = value(env, 'IPFS_GATEWAY') ?? DEFAULT_IPFS_GATEWAY;
  const url = parseUrl(raw);
  if (
    url === null ||
    url.protocol !== 'https:' ||
    !url.pathname.endsWith('/') ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error(`IPFS_GATEWAY must be an https URL ending in "/"; got ${JSON.stringify(raw)}.`);
  }
  return url;
}
