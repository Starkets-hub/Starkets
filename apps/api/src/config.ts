/**
 * The API's environment: where the database is and how long to wait for it, where the live
 * stream listens for the indexer, which network it serves, the port, the IPFS gateway image
 * links are rewritten onto, the IPFS node launch metadata is pinned to, the geoblocking policy
 * and the web origins CORS lets in. Invalid values fail at startup, never on a request; a URL
 * in an error shows only its scheme and host (`maskUrl`), and a secret is never echoed.
 */
import type { NetworkName } from '@starkets/chain';
import { maskUrl } from '@starkets/db';
import type { PinningConfig } from './pinning.ts';

type Env = Record<string, string | undefined>;

export interface ApiConfig {
  databaseUrl: string;
  /**
   * Where the live stream listens for the indexer's notifications: `DATABASE_LISTEN_URL`, or
   * `DATABASE_URL` when unset. LISTEN needs a session of its own, so this must reach Postgres
   * directly or through a session-mode pool, never a transaction-mode PgBouncer.
   */
  listenUrl: string;
  network: NetworkName;
  port: number;
  ipfsGateway: string;
  /** How long opening a database connection may take before a request answers 503. */
  connectTimeoutSeconds: number;
  /** Limits of the live stream, and how long its listen may stay silent while blocks commit. */
  stream: { maxConnections: number; seedConcurrency: number; listenWatchdogSeconds: number };
  geo: GeoPolicy;
  /** Origins of the web app that browsers may call the API from (`WEB_ORIGINS`). */
  webOrigins: readonly string[];
  /** The IPFS node `POST /v1/metadata` pins to (`IPFS_PIN_*`); null when uploads are off. */
  pinning: PinningConfig | null;
  /** Uploads to `POST /v1/metadata` one process handles at once (`METADATA_MAX_UPLOADS_IN_FLIGHT`). */
  maxUploadsInFlight: number;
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

/**
 * The 249 officially assigned ISO 3166-1 alpha-2 codes. A list may name only these and `XK`
 * (see `LISTABLE_COUNTRIES`): any other code (a user-assigned one such as `QO`, or a common
 * mistake such as `UK`) matches no visitor, and would leave that country open without a word.
 */
export const ISO_COUNTRIES: ReadonlySet<string> = new Set(
  [
    'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ',
    'BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ',
    'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ',
    'DE DJ DK DM DO DZ',
    'EC EE EG EH ER ES ET',
    'FI FJ FK FM FO FR',
    'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY',
    'HK HM HN HR HT HU',
    'ID IE IL IM IN IO IQ IR IS IT',
    'JE JM JO JP',
    'KE KG KH KI KM KN KP KR KW KY KZ',
    'LA LB LC LI LK LR LS LT LU LV LY',
    'MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ',
    'NA NC NE NF NG NI NL NO NP NR NU NZ',
    'OM',
    'PA PE PF PG PH PK PL PM PN PR PS PT PW PY',
    'QA',
    'RE RO RS RU RW',
    'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ',
    'TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ',
    'UA UG UM US UY UZ',
    'VA VC VE VG VI VN VU',
    'WF WS',
    'YE YT',
    'ZA ZM ZW',
  ]
    .join(' ')
    .split(' '),
);

/**
 * The codes a `GEO_*` list may name: the assigned ones plus `XK`, the user-assigned code
 * Cloudflare sends for Kosovo, so that Kosovo can be listed. Every other user-assigned code
 * stays refused.
 */
export const LISTABLE_COUNTRIES: ReadonlySet<string> = new Set([...ISO_COUNTRIES, 'XK']);

/** The fix for well-formed codes that name no ISO country but are often meant as one. */
const CODE_FIXES: Readonly<Record<string, string>> = {
  UK: 'use GB',
  EL: 'use GR',
  EU: 'list each member state instead',
};

export const DEFAULT_PORT = 3000;
/** The web app in development, on port 3001: the API itself defaults to 3000. */
export const DEFAULT_WEB_ORIGINS: readonly string[] = ['http://localhost:3001'];
export const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
// Well under the 30 s driver default: an API request should fail fast and say so, while the
// indexer, which retries on its own, keeps the default.
export const DEFAULT_CONNECT_TIMEOUT_SECONDS = 5;
const MAX_CONNECT_TIMEOUT_SECONDS = 60;
/** Stream sockets one process serves at once. */
export const DEFAULT_STREAM_MAX_CONNECTIONS = 10_000;
const MAX_STREAM_MAX_CONNECTIONS = 1_000_000;
/** Stream subscription reads run at once: the rest of the query pool (10) stays for REST. */
export const DEFAULT_STREAM_SEED_CONCURRENCY = 4;
const MAX_STREAM_SEED_CONCURRENCY = 64;
/**
 * Seconds the indexer's cursor may stand above the last notification's block before the stream
 * takes its listen connection for dead and opens a new one.
 */
export const DEFAULT_LISTEN_WATCHDOG_SECONDS = 60;
const MIN_LISTEN_WATCHDOG_SECONDS = 10;
const MAX_LISTEN_WATCHDOG_SECONDS = 3600;
/** Longest one pin to the IPFS node may take: a 2 MiB upload to a node across the internet. */
export const DEFAULT_IPFS_PIN_TIMEOUT_MS = 20_000;
const MIN_IPFS_PIN_TIMEOUT_MS = 1_000;
const MAX_IPFS_PIN_TIMEOUT_MS = 120_000;
/**
 * Uploads one process handles at once. Each holds up to about 10 MiB while it is parsed and
 * pinned, so the default keeps uploads well under 100 MiB of the process's memory.
 */
export const DEFAULT_MAX_UPLOADS_IN_FLIGHT = 4;
const MAX_MAX_UPLOADS_IN_FLIGHT = 64;

/** A whole number from `min` to `max` in `key`, or `fallback` when unset; anything else throws. */
function wholeNumber(env: Env, key: string, fallback: number, max: number, min = 1): number {
  const text = value(env, key) ?? String(fallback);
  const n = Number(text);
  if (!/^\d{1,7}$/.test(text) || n < min || n > max) {
    throw new Error(
      `${key} must be a whole number from ${min} to ${max}; got ${JSON.stringify(text)}.`,
    );
  }
  return n;
}

/** Whether `url` parses as a `postgres://` or `postgresql://` URL. */
function isPostgresUrl(url: string): boolean {
  const protocol = URL.canParse(url) ? new URL(url).protocol : '';
  return protocol === 'postgres:' || protocol === 'postgresql:';
}

/** `DATABASE_LISTEN_URL`, checked, or `fallback` when unset. */
function listenUrl(env: Env, fallback: string): string {
  const url = value(env, 'DATABASE_LISTEN_URL');
  if (url === undefined) return fallback;
  if (!isPostgresUrl(url)) {
    throw new Error(
      `DATABASE_LISTEN_URL must be a postgres:// or postgresql:// URL; got ${maskUrl(url)}.`,
    );
  }
  return url;
}

const value = (env: Env, key: string): string | undefined => {
  const v = env[key];
  return v === undefined || v === '' ? undefined : v;
};

export function parseApiConfig(env: Env): ApiConfig {
  const databaseUrl = value(env, 'DATABASE_URL');
  if (databaseUrl === undefined) {
    throw new Error('DATABASE_URL is not set; set it to the PostgreSQL URL the indexer writes to.');
  }
  if (!isPostgresUrl(databaseUrl)) {
    throw new Error(
      `DATABASE_URL must be a postgres:// or postgresql:// URL; got ${maskUrl(databaseUrl)}.`,
    );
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
    listenUrl: listenUrl(env, databaseUrl),
    network,
    port,
    ipfsGateway,
    connectTimeoutSeconds,
    stream: {
      maxConnections: wholeNumber(
        env,
        'STREAM_MAX_CONNECTIONS',
        DEFAULT_STREAM_MAX_CONNECTIONS,
        MAX_STREAM_MAX_CONNECTIONS,
      ),
      seedConcurrency: wholeNumber(
        env,
        'STREAM_SEED_CONCURRENCY',
        DEFAULT_STREAM_SEED_CONCURRENCY,
        MAX_STREAM_SEED_CONCURRENCY,
      ),
      listenWatchdogSeconds: wholeNumber(
        env,
        'STREAM_LISTEN_WATCHDOG_SECONDS',
        DEFAULT_LISTEN_WATCHDOG_SECONDS,
        MAX_LISTEN_WATCHDOG_SECONDS,
        MIN_LISTEN_WATCHDOG_SECONDS,
      ),
    },
    geo: parseGeoPolicy(env),
    webOrigins: webOrigins(env),
    pinning: pinning(env),
    maxUploadsInFlight: wholeNumber(
      env,
      'METADATA_MAX_UPLOADS_IN_FLIGHT',
      DEFAULT_MAX_UPLOADS_IN_FLIGHT,
      MAX_MAX_UPLOADS_IN_FLIGHT,
    ),
  };
}

/**
 * `IPFS_PIN_URL`, `IPFS_PIN_AUTHORIZATION` and `IPFS_PIN_TIMEOUT_MS`; null when the URL is
 * unset. The URL is the node's RPC base, http or https, and may carry credentials (sent as
 * Basic auth); the authorization is a whole header value, such as `Bearer <token>`. Errors
 * show the URL masked and never the authorization.
 */
function pinning(env: Env): PinningConfig | null {
  const url = value(env, 'IPFS_PIN_URL');
  const authHeader = value(env, 'IPFS_PIN_AUTHORIZATION');
  const timeoutMs = wholeNumber(
    env,
    'IPFS_PIN_TIMEOUT_MS',
    DEFAULT_IPFS_PIN_TIMEOUT_MS,
    MAX_IPFS_PIN_TIMEOUT_MS,
    MIN_IPFS_PIN_TIMEOUT_MS,
  );
  if (url === undefined) {
    if (authHeader !== undefined) {
      throw new Error(
        'IPFS_PIN_AUTHORIZATION is set but IPFS_PIN_URL is not; set IPFS_PIN_URL to the IPFS node, or unset both.',
      );
    }
    return null;
  }
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (
    parsed === null ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname === '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error(
      `IPFS_PIN_URL must be the http or https RPC URL of an IPFS node, like http://127.0.0.1:5001, with no query; got ${maskUrl(url)}.`,
    );
  }
  for (const part of [parsed.username, parsed.password]) {
    try {
      decodeURIComponent(part);
    } catch {
      throw new Error(
        'IPFS_PIN_URL has a malformed percent escape in its user name or password; write a literal % as %25.',
      );
    }
  }
  const credentials = parsed.username !== '' || parsed.password !== '' || authHeader !== undefined;
  if (credentials && parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      'IPFS_PIN_URL is plain http to another machine, so its credentials would cross the network in cleartext; use https, or a node on 127.0.0.1.',
    );
  }
  if (authHeader === undefined) return { url, timeoutMs };
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(
      'IPFS_PIN_URL carries credentials and IPFS_PIN_AUTHORIZATION is set too; keep only one of them.',
    );
  }
  if (!/^[\x21-\x7e][\x20-\x7e]*$/.test(authHeader)) {
    throw new Error(
      'IPFS_PIN_AUTHORIZATION must be one line of printable ASCII, like "Bearer <token>"; check its value.',
    );
  }
  return { url, authHeader, timeoutMs };
}

/**
 * `WEB_ORIGINS`: comma-separated origins, each trimmed, replacing the default; unset or empty
 * keeps it. Each must be an http or https origin exactly as a browser sends it in `Origin`
 * (lowercase host, no default port, no path), since CORS compares them as strings: any other
 * spelling would silently match nothing.
 */
function webOrigins(env: Env): readonly string[] {
  const raw = value(env, 'WEB_ORIGINS');
  if (raw === undefined) return DEFAULT_WEB_ORIGINS;
  const origins = raw.split(',').map((o) => o.trim());
  for (const origin of origins) {
    const url = URL.canParse(origin) ? new URL(origin) : null;
    if (
      url === null ||
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.origin !== origin
    ) {
      throw new Error(
        `WEB_ORIGINS must list origins separated by commas, like https://starkets.fun,http://localhost:3001, each a scheme and lowercase host with no path; got ${JSON.stringify(raw)}.`,
      );
    }
  }
  return origins;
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

/**
 * The warning to log once at startup when the policy cannot see countries: every visitor is
 * then unknown, so stocks are closed everywhere and the site tier admits sanctioned countries.
 */
export function geoStartupWarning(policy: GeoPolicy): string | null {
  if (policy.trustCfHeader) return null;
  return 'TRUST_CF_HEADER is not true, so every visitor counts as an unknown country: stock-paired markets are closed to all, and the site is open to sanctioned countries too.';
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
    if (!LISTABLE_COUNTRIES.has(code)) {
      throw new Error(
        `${key} lists ${code}, which is no assigned ISO 3166-1 alpha-2 country code; ${CODE_FIXES[code] ?? 'use the assigned code of the country'}.`,
      );
    }
  }
  return new Set(codes);
}

/** This machine: `localhost`, 127.0.0.0/8 or `[::1]`, as the URL parser spells them. */
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

const gatewayError = (raw: string) =>
  new Error(`IPFS_GATEWAY must be an https URL ending in "/"; got ${JSON.stringify(raw)}.`);
