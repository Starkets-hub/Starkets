/**
 * Pools a trade may cross, and the route search over them.
 *
 * The graph holds three kinds of Ekubo pool:
 * - the network's official pools: each stock's entry pool (stock/USDC) and each pool-priced
 *   quote's pricing pool, both from `@starkets/chain`'s network config;
 * - launch pools, one per launched token, pairing the token with its quote.
 *
 * A pool with a stock token on either side is a stock hop. Routes cross at most three pools.
 */
import { type Network, normalizeAddress, type PoolKey } from '@starkets/chain';
import { U128_LIMIT } from './protocol.ts';

/** One pool crossing: `tokenIn` is paid into `pool` and `tokenOut` is received from it. */
export type Hop = { pool: PoolKey; tokenIn: string; tokenOut: string };

/** Hops in trade order: each hop's `tokenOut` is the next hop's `tokenIn`. */
export type Route = Hop[];

export interface GraphPool {
  /** Normalised pool key. */
  key: PoolKey;
  /** True for a network-config pool: a stock entry pool or a quote's pricing pool. */
  official: boolean;
  /** True when either token is a stock. */
  stock: boolean;
}

export interface PoolGraph {
  /** Pools in preference order: official pools first, then launch pools as given. */
  readonly pools: readonly GraphPool[];
  /** Indexes into `pools` of every pool listing the token, ascending. */
  readonly poolsByToken: ReadonlyMap<string, readonly number[]>;
  /**
   * Tokens a route may pass through: the network's quote assets, stocks included. A launched
   * token is only ever a route's start or end.
   */
  readonly hubs: ReadonlySet<string>;
}

/** Most pools a route may cross. */
export const MAX_HOPS = 3;

const DECIMAL = /^(0|[1-9][0-9]*)$/;

/** A pool key as the API serialises it: integers as decimal strings. */
export interface ApiPoolKey {
  token0: string;
  token1: string;
  fee: string;
  tick_spacing: string;
  extension: string;
}

function u128FromDecimal(field: string, text: string): bigint {
  if (!DECIMAL.test(text)) {
    throw new Error(`pool key ${field}: expected a decimal integer, got ${JSON.stringify(text)}`);
  }
  const v = BigInt(text);
  if (v >= U128_LIMIT) throw new Error(`pool key ${field} is not a u128: ${text}`);
  return v;
}

/** Validates a pool key and returns it with normalised addresses. */
export function checkPoolKey(k: PoolKey): PoolKey {
  const token0 = normalizeAddress(k.token0);
  const token1 = normalizeAddress(k.token1);
  if (BigInt(token0) >= BigInt(token1)) {
    throw new Error(`pool key token0 must be below token1: ${token0}, ${token1}`);
  }
  if (k.fee < 0n || k.fee >= U128_LIMIT) throw new Error(`pool key fee is not a u128: ${k.fee}`);
  if (k.tickSpacing <= 0n || k.tickSpacing >= U128_LIMIT) {
    throw new Error(`pool key tick spacing must be a positive u128: ${k.tickSpacing}`);
  }
  return {
    token0,
    token1,
    fee: k.fee,
    tickSpacing: k.tickSpacing,
    extension: normalizeAddress(k.extension),
  };
}

/**
 * The one conversion from an API pool key (decimal strings) to a chain `PoolKey` (bigints,
 * normalised addresses). Throws on anything that is not a valid Ekubo pool key.
 */
export function poolKeyFromApi(api: ApiPoolKey): PoolKey {
  return checkPoolKey({
    token0: api.token0,
    token1: api.token1,
    fee: u128FromDecimal('fee', api.fee),
    tickSpacing: u128FromDecimal('tick_spacing', api.tick_spacing),
    extension: api.extension,
  });
}

function poolKeyId(k: PoolKey): string {
  return `${k.token0}:${k.token1}:${k.fee}:${k.tickSpacing}:${k.extension}`;
}

/**
 * The pools of `network` plus `launchPools`. Each pool appears once; a launch pool equal to an
 * official pool stays official. Throws on an invalid launch pool key.
 */
export function buildPoolGraph(network: Network, launchPools: readonly PoolKey[]): PoolGraph {
  const stocks = new Set(network.stocks.map((s) => s.address));
  const seen = new Set<string>();
  const pools: GraphPool[] = [];
  const add = (raw: PoolKey, official: boolean): void => {
    const key = checkPoolKey(raw);
    const id = poolKeyId(key);
    if (seen.has(id)) return;
    seen.add(id);
    pools.push({ key, official, stock: stocks.has(key.token0) || stocks.has(key.token1) });
  };
  for (const s of network.stocks) add(s.entryPool, true);
  for (const q of network.quotes) if (q.usd.source === 'pool') add(q.usd.poolKey, true);
  for (const k of launchPools) add(k, false);
  const poolsByToken = new Map<string, number[]>();
  pools.forEach(({ key }, index) => {
    for (const token of [key.token0, key.token1]) {
      const list = poolsByToken.get(token);
      if (list === undefined) poolsByToken.set(token, [index]);
      else list.push(index);
    }
  });
  return { pools, poolsByToken, hubs: new Set(network.quotes.map((q) => q.address)) };
}

interface Path {
  hops: Hop[];
  /** Graph index of each hop's pool, for the final tie-break. */
  indexes: number[];
  /** Tokens visited, `tokenIn` included; a route never revisits a token. */
  visited: Set<string>;
  token: string;
}

function officialCount(graph: PoolGraph, p: Path): number {
  return p.indexes.filter((i) => graph.pools[i]?.official === true).length;
}

/** Negative when `a` is preferred: more official pools, then lower graph indexes in order. */
function compare(graph: PoolGraph, a: Path, b: Path): number {
  const official = officialCount(graph, b) - officialCount(graph, a);
  if (official !== 0) return official;
  for (let i = 0; i < a.indexes.length; i++) {
    const d = (a.indexes[i] ?? 0) - (b.indexes[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The best route from `tokenIn` to `tokenOut`, or null when none crosses at most `MAX_HOPS`
 * pools. With `allowStocks` false, no pool with a stock on either side is used. Routes pass
 * only through the graph's hubs (quote assets); launched tokens are never intermediates. Each
 * step reads the token's pools from `poolsByToken`, so the cost grows with the pools of the
 * tokens visited, not with every pool in the graph.
 *
 * The search is breadth-first, so the first level that reaches `tokenOut` has the fewest hops.
 * Among routes of that length, ties go to the route crossing more official pools, then to the
 * route whose pools come first in the graph's order (official pools before launch pools),
 * compared hop by hop. The result is deterministic for a given graph.
 */
export function findRoute(
  graph: PoolGraph,
  tokenIn: string,
  tokenOut: string,
  opts: { allowStocks: boolean },
): Route | null {
  const from = normalizeAddress(tokenIn);
  const to = normalizeAddress(tokenOut);
  if (from === to) return null;
  let level: Path[] = [{ hops: [], indexes: [], visited: new Set([from]), token: from }];
  for (let depth = 1; depth <= MAX_HOPS && level.length > 0; depth++) {
    const next: Path[] = [];
    const arrived: Path[] = [];
    for (const path of level) {
      for (const index of graph.poolsByToken.get(path.token) ?? []) {
        const pool = graph.pools[index];
        if (pool === undefined || (pool.stock && !opts.allowStocks)) continue;
        const { token0, token1 } = pool.key;
        const other = path.token === token0 ? token1 : token0;
        if (path.visited.has(other)) continue;
        // Only the target and quote assets are worth reaching: a launched token is a dead end.
        const arrives = other === to;
        if (!arrives && (depth === MAX_HOPS || !graph.hubs.has(other))) continue;
        const extended: Path = {
          hops: [...path.hops, { pool: pool.key, tokenIn: path.token, tokenOut: other }],
          indexes: [...path.indexes, index],
          visited: new Set([...path.visited, other]),
          token: other,
        };
        (arrives ? arrived : next).push(extended);
      }
    }
    if (arrived.length > 0) {
      const best = arrived.reduce((a, b) => (compare(graph, b, a) < 0 ? b : a));
      return best.hops;
    }
    level = next;
  }
  return null;
}
