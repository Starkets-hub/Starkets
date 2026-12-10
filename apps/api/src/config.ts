/**
 * The API's environment: where the database is and how long to wait for it, which network it
 * serves, the port, the IPFS gateway image links are rewritten onto and the geoblocking policy.
 * Invalid values fail at startup, never on a request.
 */
import type { NetworkName } from '@starkets/chain';

type Env = Record<string, string | undefined>;

export interface ApiConfig {
  databaseUrl: string;
  network: NetworkName;
  port: number;
  ipfsGateway: string;
  /** How long opening a database connection may take before a request answers 503. */
  connectTimeoutSeconds: number;
  geo: GeoPolicy;
}

/**
 * Who may use what (spec 7), read once at startup. Country codes are ISO 3166-1 alpha-2, as
 * Cloudflare sends them in `CF-IPCountry`.
 */
export interface GeoPolicy {
  /**
   * Whether `CF-IPCountry` is believed. Only true behind Cloudflare, which sets the header on
   * every request; anywhere else a client could send any country it likes.
   */
  trustCfHeader: boolean;
  /** Countries refused the whole API but `GET /v1/geo`: sanctioned jurisdictions. */
  siteBlocked: ReadonlySet<string>;
  /** Countries refused stocks and stock-paired markets. */
  stocksBlocked: ReadonlySet<string>;
}

/** Sanctioned jurisdictions: Cuba, Iran, North Korea, Syria. */
export const DEFAULT_GEO_SITE_BLOCKED: readonly string[] = ['CU', 'IR', 'KP', 'SY'];

/** The US, Canada, the UK and each of the 27 EU members. */
export const DEFAULT_GEO_STOCKS_BLOCKED: readonly string[] = [
  'US',
  'CA',
  'GB',
  'AT',
  'BE',
  'BG',
  'HR',
  'CY',
  'CZ',
  'DK',
  'EE',
  'FI',
  'FR',
  'DE',
  'GR',
  'HU',
  'IE',
  'IT',
  'LV',
  'LT',
  'LU',
  'MT',
  'NL',
  'PL',
  'PT',
  'RO',
  'SK',
  'SI',
  'ES',
  'SE',
];

/** A country code `CF-IPCountry` can carry; `XX` (unknown) and `T1` (Tor) name no country. */
export const COUNTRY_CODE = /^[A-Z]{2}$/;
export const UNKNOWN_COUNTRIES: ReadonlySet<string> = new Set(['XX', 'T1']);

export const DEFAULT_PORT = 3000;
export const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
// Well under the 30 s driver default: an API request should fail fast and say so, while the
// indexer, which retries on its own, keeps the default.
export const DEFAULT_CONNECT_TIMEOUT_SECONDS = 5;
const MAX_CONNECT_TIMEOUT_SECONDS = 60;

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
  const timeoutText =
    value(env, 'DATABASE_CONNECT_TIMEOUT_SECONDS') ?? String(DEFAULT_CONNECT_TIMEOUT_SECONDS);
  const connectTimeoutSeconds = Number(timeoutText);
  if (
    !/^\d{1,2}$/.test(timeoutText) ||
    connectTimeoutSeconds < 1 ||
    connectTimeoutSeconds > MAX_CONNECT_TIMEOUT_SECONDS
  ) {
    throw new Error(
      `DATABASE_CONNECT_TIMEOUT_SECONDS must be a whole number from 1 to ${MAX_CONNECT_TIMEOUT_SECONDS}; got ${JSON.stringify(timeoutText)}.`,
    );
  }
  return {
    databaseUrl,
    network,
    port,
    ipfsGateway,
    connectTimeoutSeconds,
    geo: parseGeoPolicy(env),
  };
}

/**
 * `TRUST_CF_HEADER`, `GEO_SITE_BLOCKED` and `GEO_STOCKS_BLOCKED`. A list is comma-separated
 * country codes, each trimmed and uppercased, and replaces its default; unset or empty keeps
 * the default. Anything else fails startup: a mistyped switch or code would otherwise open a
 * blocked market without a word.
 */
export function parseGeoPolicy(env: Env): GeoPolicy {
  const trust = value(env, 'TRUST_CF_HEADER') ?? 'false';
  if (trust !== 'true' && trust !== 'false') {
    throw new Error(
      `TRUST_CF_HEADER must be true or false, in lowercase; got ${JSON.stringify(trust)}.`,
    );
  }
  return {
    trustCfHeader: trust === 'true',
    siteBlocked: countryList(env, 'GEO_SITE_BLOCKED', DEFAULT_GEO_SITE_BLOCKED),
    stocksBlocked: countryList(env, 'GEO_STOCKS_BLOCKED', DEFAULT_GEO_STOCKS_BLOCKED),
  };
}

function countryList(env: Env, key: string, fallback: readonly string[]): ReadonlySet<string> {
  const raw = value(env, key);
  if (raw === undefined) return new Set(fallback);
  const codes = raw.split(',').map((c) => c.trim().toUpperCase());
  for (const code of codes) {
    if (!COUNTRY_CODE.test(code) || UNKNOWN_COUNTRIES.has(code)) {
      throw new Error(
        `${key} must list two-letter country codes separated by commas, like US,CA, other than XX and T1; got ${JSON.stringify(raw)}.`,
      );
    }
  }
  return new Set(codes);
}

const gatewayError = (raw: string) =>
  new Error(`IPFS_GATEWAY must be an https URL ending in "/"; got ${JSON.stringify(raw)}.`);
