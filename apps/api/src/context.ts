/**
 * What the routes share: the database, the network config and the services built once at app
 * construction (the quote price source and the Pyth reference cache), plus the clock.
 */
import type { Network, QuoteAsset, StockAsset } from '@starkets/chain';
import type { Db } from '@starkets/db';
import {
  createQuoteUsdAt,
  type FetchFn,
  type QuoteUsdAt,
  StockReferenceCache,
} from '@starkets/market';
import type { GeoPolicy } from './config.ts';
import type { Pinner } from './pinning.ts';
import type { StreamDeps } from './stream.ts';

/** Per-request statement timeout: no request can keep a query running longer. */
export const STATEMENT_TIMEOUT_MS = 5_000;

export interface ApiDeps {
  db: Db;
  network: Network;
  /** Milliseconds since the epoch; `Date.now` by default. */
  now?: () => number;
  /** The fetch the Pyth Hermes client uses. */
  hermesFetch: FetchFn;
  /** `https://` URL ending in `/` that `ipfs://` image links are rewritten onto. */
  ipfsGateway: string;
  statementTimeoutMs?: number;
  /** Who may use what, parsed once at startup. */
  geo: GeoPolicy;
  /** Web app origins CORS lets in; `DEFAULT_WEB_ORIGINS` by default. */
  webOrigins?: readonly string[];
  /** The live stream's notifier; without it `/v1/stream` answers every request with 426. */
  stream?: StreamDeps;
  /** The IPFS node launch metadata is pinned to; without it `POST /v1/metadata` answers 503. */
  pinner?: Pinner | null;
  /** Uploads one process handles at once; `DEFAULT_MAX_UPLOADS_IN_FLIGHT` by default. */
  maxUploadsInFlight?: number;
  /** Longest an upload's body may take to arrive; 30 s by default. */
  uploadBodyDeadlineMs?: number;
}

export interface ApiContext {
  db: Db;
  network: Network;
  nowMs: () => number;
  quoteUsdAt: QuoteUsdAt;
  references: StockReferenceCache;
  hermesFetch: FetchFn;
  ipfsGateway: string;
  statementTimeoutMs: number;
  quotes: ReadonlyMap<string, QuoteAsset>;
  stocksByTicker: ReadonlyMap<string, StockAsset>;
}

export function createContext(deps: ApiDeps): ApiContext {
  const nowMs = deps.now ?? Date.now;
  return {
    db: deps.db,
    network: deps.network,
    nowMs,
    quoteUsdAt: createQuoteUsdAt(deps.network),
    references: new StockReferenceCache(nowMs),
    hermesFetch: deps.hermesFetch,
    ipfsGateway: deps.ipfsGateway,
    statementTimeoutMs: deps.statementTimeoutMs ?? STATEMENT_TIMEOUT_MS,
    quotes: new Map(deps.network.quotes.map((q) => [q.address, q])),
    stocksByTicker: new Map(deps.network.stocks.map((s) => [s.ticker, s])),
  };
}

export const nowSec = (ctx: ApiContext): number => Math.floor(ctx.nowMs() / 1000);
