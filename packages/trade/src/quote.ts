/**
 * On-chain quotes through the Ekubo Router's `quote_multihop_swap` view, and the calldata
 * encoding shared with the swap calls.
 *
 * Router ABI (Ekubo Router on Starknet):
 * - `quote_multihop_swap(route: Array<RouteNode>, token_amount: TokenAmount) -> Array<Delta>`
 * - `RouteNode { pool_key: PoolKey, sqrt_ratio_limit: u256, skip_ahead: u128 }`
 * - `PoolKey { token0, token1, fee: u128, tick_spacing: u128, extension }`
 * - `TokenAmount { token: ContractAddress, amount: i129 }`, `i129 { mag: u128, sign: bool }`
 * - `Delta { amount0: i129, amount1: i129 }`, seen from the pool: positive is paid in.
 *
 * The Router swaps through the route in order. A positive `token_amount` is an exact input of
 * `token`; each hop's output becomes the next hop's input. A negative one (`sign = true`) is an
 * exact output of `token`: the route starts at the pool that pays `token` out, and each hop's
 * required input becomes the exact output asked of the next pool. Exact-output routes are
 * therefore encoded from the output side.
 */
import { MAX_SQRT_RATIO, MIN_SQRT_RATIO, normalizeAddress, selectorOf } from '@starkets/chain';
import { U128_LIMIT } from './protocol.ts';
import { checkPoolKey, type Route } from './routes.ts';

/** A contract call, in the shape wallets and starknet.js accept. */
export interface Call {
  contractAddress: string;
  entrypoint: string;
  calldata: string[];
}

/** A read-only `starknet_call`. Resolves to the returned felts. */
export interface QuoteRpc {
  call(call: Call): Promise<string[]>;
}

export type QuoteErrorCode =
  /** The route cannot fill the whole amount: the pools ran out of liquidity in range. */
  | 'insufficient_liquidity'
  /** The amount is so small that the route pays out nothing. */
  | 'too_small'
  /** The call reverted; the message carries the revert data. */
  | 'reverted'
  /** The RPC could not be reached or answered with something other than a result. */
  | 'unavailable'
  /** The Router's answer does not decode as the expected `Array<Delta>`. */
  | 'bad_response';

export class QuoteError extends Error {
  readonly code: QuoteErrorCode;

  constructor(code: QuoteErrorCode, message: string) {
    super(message);
    this.name = 'QuoteError';
    this.code = code;
  }
}

/** Longest a quote may be relied on before signing, in milliseconds. */
export const QUOTE_MAX_AGE_MS = 15_000;

/** True when a quote taken at `quotedAt` is at most 15 s old at `now` (both epoch ms). */
export function isQuoteFresh(quotedAt: number, now: number): boolean {
  if (!Number.isFinite(quotedAt) || !Number.isFinite(now)) return false;
  return now >= quotedAt && now - quotedAt <= QUOTE_MAX_AGE_MS;
}

/** A felt as calldata: `0x` and lowercase hex without leading zeros. */
export function felt(v: bigint): string {
  if (v < 0n) throw new RangeError(`a felt cannot be negative: ${v}`);
  return `0x${v.toString(16)}`;
}

/** An address as a calldata felt. */
export function addressFelt(address: string): string {
  return felt(BigInt(normalizeAddress(address)));
}

/** A u256 as calldata: low then high 128 bits. */
export function u256Calldata(v: bigint): string[] {
  if (v < 0n || v >= 1n << 256n) throw new RangeError(`not a u256: ${v}`);
  return [felt(v & (U128_LIMIT - 1n)), felt(v >> 128n)];
}

/** Throws unless `v` is a positive u128, the range of an Ekubo i129 swap amount. */
export function checkAmount(name: string, v: bigint): void {
  if (v <= 0n || v >= U128_LIMIT) {
    throw new RangeError(`${name} must be a positive u128, got ${v}`);
  }
}

/**
 * The route with validated pool keys and normalised addresses. Throws unless every hop crosses
 * its pool and hands its output to the next hop.
 */
export function normalizeRoute(route: Route): Route {
  if (route.length === 0) throw new Error('the route is empty');
  const hops = route.map((hop) => ({
    pool: checkPoolKey(hop.pool),
    tokenIn: normalizeAddress(hop.tokenIn),
    tokenOut: normalizeAddress(hop.tokenOut),
  }));
  hops.forEach((hop, i) => {
    const { token0, token1 } = hop.pool;
    const crosses =
      (hop.tokenIn === token0 && hop.tokenOut === token1) ||
      (hop.tokenIn === token1 && hop.tokenOut === token0);
    if (!crosses) throw new Error(`route hop ${i} does not cross its pool`);
    const next = hops[i + 1];
    if (next !== undefined && next.tokenIn !== hop.tokenOut) {
      throw new Error(`route hop ${i + 1} does not start where hop ${i} ends`);
    }
  });
  return hops;
}

/**
 * The sqrt ratio limit that lets a swap run as far as the pool allows. Ekubo moves the price
 * up (token1 per token0) when the specified token is token1 for an exact input, or token0 for an
 * exact output; a limit on the wrong side reverts with `LIMIT_DIRECTION`.
 */
function sqrtRatioLimit(specifiedIsToken1: boolean, exactOutput: boolean): bigint {
  return specifiedIsToken1 !== exactOutput ? MAX_SQRT_RATIO : MIN_SQRT_RATIO;
}

/**
 * Calldata for `(route: Array<RouteNode>, token_amount: TokenAmount)`. An exact input is
 * encoded in trade order with a positive amount of the first hop's input; an exact output from
 * the output side with a negative amount of the last hop's output. `skip_ahead` is 0.
 */
export function multihopCalldata(route: Route, amount: bigint, exactOutput: boolean): string[] {
  checkAmount(exactOutput ? 'amountOut' : 'amountIn', amount);
  const ordered = normalizeRoute(route);
  const hops = exactOutput ? ordered.reverse() : ordered;
  const out: string[] = [felt(BigInt(hops.length))];
  for (const hop of hops) {
    const k = hop.pool;
    const specified = exactOutput ? hop.tokenOut : hop.tokenIn;
    const limit = sqrtRatioLimit(specified === k.token1, exactOutput);
    out.push(
      addressFelt(k.token0),
      addressFelt(k.token1),
      felt(k.fee),
      felt(k.tickSpacing),
      addressFelt(k.extension),
      ...u256Calldata(limit),
      felt(0n),
    );
  }
  const first = hops[0];
  if (first === undefined) throw new Error('the route is empty');
  const token = exactOutput ? first.tokenOut : first.tokenIn;
  out.push(addressFelt(token), felt(amount), exactOutput ? '0x1' : '0x0');
  return out;
}

const HEX = /^0x[0-9a-fA-F]{1,64}$/;

/** Decodes `Array<Delta>` as signed `[amount0, amount1]` pairs. */
function decodeDeltas(felts: readonly string[], hops: number): [bigint, bigint][] {
  const values = felts.map((f) => {
    if (typeof f !== 'string' || !HEX.test(f)) {
      throw new QuoteError('bad_response', `not a felt in the Router response: ${String(f)}`);
    }
    return BigInt(f);
  });
  if (values.length !== 1 + 4 * hops || values[0] !== BigInt(hops)) {
    throw new QuoteError(
      'bad_response',
      `expected ${hops} deltas from the Router, got ${values.length} felts`,
    );
  }
  const i129 = (mag: bigint, sign: bigint): bigint => {
    if (mag >= U128_LIMIT || sign > 1n) {
      throw new QuoteError('bad_response', `not an i129: mag ${mag}, sign ${sign}`);
    }
    return sign === 1n ? -mag : mag;
  };
  const deltas: [bigint, bigint][] = [];
  for (let i = 0; i < hops; i++) {
    const [m0, s0, m1, s1] = values.slice(1 + 4 * i, 5 + 4 * i) as [bigint, bigint, bigint, bigint];
    deltas.push([i129(m0, s0), i129(m1, s1)]);
  }
  return deltas;
}

/**
 * Splits a pool's delta into what the pool received of `tokenIn` and paid out of `tokenOut`.
 * Throws when the signs say the pool paid the input or received the output.
 */
function legs(delta: [bigint, bigint], hop: Route[number]): { paidIn: bigint; paidOut: bigint } {
  const inIs0 = hop.tokenIn === hop.pool.token0;
  const dIn = inIs0 ? delta[0] : delta[1];
  const dOut = inIs0 ? delta[1] : delta[0];
  if (dIn < 0n || dOut > 0n) {
    throw new QuoteError('bad_response', `the Router delta runs the wrong way: ${dIn}, ${dOut}`);
  }
  return { paidIn: dIn, paidOut: -dOut };
}

async function callQuote(rpc: QuoteRpc, router: string, calldata: string[]): Promise<string[]> {
  return rpc.call({
    contractAddress: normalizeAddress(router),
    entrypoint: 'quote_multihop_swap',
    calldata,
  });
}

/**
 * The output of selling exactly `amountIn` of the route's first token along `route`, quoted by
 * the Router at the latest block. `quotedAt` is the epoch ms at which the request was sent.
 * Throws `QuoteError` `insufficient_liquidity` when any hop cannot take its whole input, and
 * `too_small` when the output rounds down to nothing.
 */
export async function quoteExactIn(
  rpc: QuoteRpc,
  routerAddress: string,
  route: Route,
  amountIn: bigint,
): Promise<{ amountOut: bigint; quotedAt: number }> {
  const calldata = multihopCalldata(route, amountIn, false);
  const hops = normalizeRoute(route);
  const quotedAt = Date.now();
  const deltas = decodeDeltas(await callQuote(rpc, routerAddress, calldata), hops.length);
  let amount = amountIn;
  hops.forEach((hop, i) => {
    const { paidIn, paidOut } = legs(deltas[i] as [bigint, bigint], hop);
    if (paidIn !== amount) {
      throw new QuoteError(
        'insufficient_liquidity',
        `hop ${i} takes ${paidIn} of ${amount}: not enough liquidity in range`,
      );
    }
    amount = paidOut;
  });
  if (amount === 0n) {
    throw new QuoteError('too_small', `${amountIn} is too small: the route pays out nothing`);
  }
  return { amountOut: amount, quotedAt };
}

/**
 * The input needed to receive exactly `amountOut` of the route's last token along `route`
 * (given in trade order), quoted by the Router at the latest block. The request names the
 * output token with a negative amount and walks the route from the output side.
 * Throws `QuoteError` `insufficient_liquidity` when any hop cannot pay its whole output.
 */
export async function quoteExactOut(
  rpc: QuoteRpc,
  routerAddress: string,
  route: Route,
  amountOut: bigint,
): Promise<{ amountIn: bigint; quotedAt: number }> {
  const calldata = multihopCalldata(route, amountOut, true);
  const hops = normalizeRoute(route).reverse();
  const quotedAt = Date.now();
  const deltas = decodeDeltas(await callQuote(rpc, routerAddress, calldata), hops.length);
  let amount = amountOut;
  hops.forEach((hop, j) => {
    const { paidIn, paidOut } = legs(deltas[j] as [bigint, bigint], hop);
    if (paidOut !== amount) {
      throw new QuoteError(
        'insufficient_liquidity',
        `hop ${hops.length - 1 - j} pays ${paidOut} of ${amount}: not enough liquidity in range`,
      );
    }
    amount = paidIn;
  });
  return { amountIn: amount, quotedAt };
}

/** The parts of `fetch` a JSON-RPC quote needs; the global `fetch` satisfies it. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type BlockId =
  | 'latest'
  | 'pre_confirmed'
  | { block_number: number }
  | { block_hash: string };

/**
 * A `QuoteRpc` over Starknet JSON-RPC `starknet_call`. Read-only: it sends no transaction and
 * holds no key. A contract error becomes `QuoteError` `reverted` with the revert data in its
 * message; any other failure becomes `unavailable`.
 */
export function jsonRpcQuoteRpc(
  url: string,
  opts: { fetch?: FetchLike; blockId?: BlockId } = {},
): QuoteRpc {
  const fetchFn: FetchLike = opts.fetch ?? ((u, init) => globalThis.fetch(u, init));
  const blockId = opts.blockId ?? 'latest';
  let id = 1;
  return {
    async call(call) {
      const body = {
        jsonrpc: '2.0',
        id: id++,
        method: 'starknet_call',
        params: {
          request: {
            contract_address: addressFelt(call.contractAddress),
            entry_point_selector: felt(BigInt(selectorOf(call.entrypoint))),
            calldata: call.calldata,
          },
          block_id: blockId,
        },
      };
      let res: Awaited<ReturnType<FetchLike>>;
      let json: unknown;
      try {
        res = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new QuoteError('unavailable', `the RPC answered HTTP ${res.status}`);
        json = await res.json();
      } catch (e) {
        if (e instanceof QuoteError) throw e;
        throw new QuoteError('unavailable', `the RPC could not be reached: ${String(e)}`);
      }
      const { result, error } = (json ?? {}) as { result?: unknown; error?: unknown };
      if (error !== undefined) {
        const data = (error as { data?: { revert_error?: unknown } }).data;
        const revert = data?.revert_error;
        if (revert !== undefined) {
          const text = typeof revert === 'string' ? revert : JSON.stringify(revert);
          throw new QuoteError('reverted', `the quote reverted: ${text}`);
        }
        throw new QuoteError('unavailable', `the RPC returned an error: ${JSON.stringify(error)}`);
      }
      if (!Array.isArray(result) || !result.every((f) => typeof f === 'string')) {
        throw new QuoteError('bad_response', 'the RPC result is not a list of felts');
      }
      return result;
    },
  };
}
