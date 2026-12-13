import { normalizeAddress, selectorOf } from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import {
  type Call,
  isQuoteFresh,
  jsonRpcQuoteRpc,
  QuoteError,
  type QuoteRpc,
  quoteExactIn,
  quoteExactOut,
} from '../src/quote.ts';
import { poolKeyFromApi, type Route } from '../src/routes.ts';
import exactIn from './fixtures/sepolia/quote-exact-in.json' with { type: 'json' };
import partial from './fixtures/sepolia/quote-exact-in-partial.json' with { type: 'json' };
import exactOut from './fixtures/sepolia/quote-exact-out.json' with { type: 'json' };

type Fixture = typeof exactIn;

const ROUTER = '0x0045f933adf0607292468ad1c1dedaa74d5ad166392590e72676a34d01d7b763';

/** A felt as the calldata carries it: `0x` and lowercase hex with no leading zeros. */
const felt = (v: bigint | string): string => `0x${BigInt(v).toString(16)}`;

/** The fixture's one-hop route over the SMOKE launch pool. */
function routeOf(f: Fixture): Route {
  return [
    {
      pool: poolKeyFromApi(f.pool),
      tokenIn: normalizeAddress(f.tokenIn),
      tokenOut: normalizeAddress(f.tokenOut),
    },
  ];
}

/** An RPC that answers only the fixture's exact request, with the fixture's result. */
function fixtureRpc(f: Fixture): QuoteRpc & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async call(call) {
      calls.push(call);
      expect(call.contractAddress).toBe(normalizeAddress(f.router));
      expect(call.entrypoint).toBe('quote_multihop_swap');
      expect(call.calldata).toEqual(f.request.calldata);
      return f.result;
    },
  };
}

describe('fixtures', () => {
  it('were captured on Sepolia against the SMOKE launch pool through the Ekubo Router', () => {
    for (const f of [exactIn, exactOut, partial]) {
      expect(f.network).toBe('sepolia');
      expect(normalizeAddress(f.router)).toBe(ROUTER);
      expect(f.block).toBeGreaterThan(19315996);
      expect(f.request.entry_point_selector).toBe(felt(selectorOf('quote_multihop_swap')));
      expect(f.request.contract_address).toBe(felt(ROUTER));
    }
  });
});

describe('quoteExactIn', () => {
  it("quoteExactIn decodes the Router's Delta array (fixture captured from a Sepolia call)", async () => {
    const rpc = fixtureRpc(exactIn);
    const before = Date.now();
    const q = await quoteExactIn(rpc, ROUTER, routeOf(exactIn), BigInt(exactIn.amount));
    expect(rpc.calls).toHaveLength(1);
    // One Delta: amount0 (STRK in) is +amount, amount1 (SMOKE out) is negative.
    expect(exactIn.result[0]).toBe('0x1');
    expect(BigInt(exactIn.result[1] ?? '')).toBe(BigInt(exactIn.amount));
    expect(exactIn.result[2]).toBe('0x0');
    expect(exactIn.result[4]).toBe('0x1');
    expect(q.amountOut).toBe(BigInt(exactIn.result[3] ?? ''));
    expect(q.amountOut).toBeGreaterThan(0n);
    expect(q.quotedAt).toBeGreaterThanOrEqual(before);
    expect(q.quotedAt).toBeLessThanOrEqual(Date.now());
  });

  it('throws insufficient_liquidity when the pool fills only part of the input', async () => {
    const rpc = fixtureRpc(partial);
    const err = await quoteExactIn(rpc, ROUTER, routeOf(partial), BigInt(partial.amount)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(QuoteError);
    expect((err as QuoteError).code).toBe('insufficient_liquidity');
  });

  it('rejects malformed Router responses', async () => {
    const route = routeOf(exactIn);
    const amount = BigInt(exactIn.amount);
    const bad: string[][] = [
      [],
      ['0x2', '0x1', '0x0', '0x1', '0x1'],
      ['0x1', '0x1', '0x2', '0x1', '0x1'],
      ['0x1', '0x1', '0x0', '0x1'],
      ['0x1', `0x${(1n << 128n).toString(16)}`, '0x0', '0x1', '0x1'],
      ['0x1', 'zz', '0x0', '0x1', '0x1'],
      // Output with the wrong sign: the pool would be receiving the output token.
      ['0x1', exactIn.result[1] ?? '', '0x0', '0x5', '0x0'],
    ];
    for (const result of bad) {
      const rpc: QuoteRpc = { call: async () => result };
      const err = await quoteExactIn(rpc, ROUTER, route, amount).catch((e: unknown) => e);
      expect(err, JSON.stringify(result)).toBeInstanceOf(QuoteError);
    }
  });

  it('rejects amounts that are not a positive u128 and routes that do not connect', async () => {
    const rpc: QuoteRpc = {
      call: async () => {
        throw new Error('not called');
      },
    };
    const route = routeOf(exactIn);
    await expect(quoteExactIn(rpc, ROUTER, route, 0n)).rejects.toThrow(RangeError);
    await expect(quoteExactIn(rpc, ROUTER, route, 1n << 128n)).rejects.toThrow(RangeError);
    await expect(quoteExactIn(rpc, ROUTER, [], 1n)).rejects.toThrow(/route/);
    const [hop] = route;
    if (hop === undefined) throw new Error('empty route');
    await expect(quoteExactIn(rpc, ROUTER, [hop, hop], 1n)).rejects.toThrow(/route/);
  });
});

describe('quoteExactOut', () => {
  it('quoteExactOut asks for exactly the requested output (fixture captured from a Sepolia call)', async () => {
    const rpc = fixtureRpc(exactOut);
    const want = BigInt(exactOut.amount);
    const q = await quoteExactOut(rpc, ROUTER, routeOf(exactOut), want);
    // The token amount names the output token with a negative i129 (sign = 1)...
    const tail = exactOut.request.calldata.slice(-3);
    expect(tail).toEqual([felt(exactOut.tokenOut), felt(want), '0x1']);
    // ...and the Router's Delta pays out exactly that amount of SMOKE (token1).
    expect(BigInt(exactOut.result[3] ?? '')).toBe(want);
    expect(exactOut.result[4]).toBe('0x1');
    expect(q.amountIn).toBe(BigInt(exactOut.result[1] ?? ''));
    expect(exactOut.result[2]).toBe('0x0');
    expect(q.amountIn).toBeGreaterThan(0n);
  });

  it('walks a multi-hop route from the output side', async () => {
    const A = normalizeAddress('0x1');
    const B = normalizeAddress('0x2');
    const C = normalizeAddress('0x3');
    const pool = (t0: string, t1: string) => ({
      token0: t0,
      token1: t1,
      fee: 0n,
      tickSpacing: 1n,
      extension: normalizeAddress('0x0'),
    });
    const route: Route = [
      { pool: pool(A, B), tokenIn: A, tokenOut: B },
      { pool: pool(B, C), tokenIn: B, tokenOut: C },
    ];
    let seen: Call | undefined;
    const rpc: QuoteRpc = {
      call: async (call) => {
        seen = call;
        // B/C first (C out 50, B in 70), then A/B (B out 70, A in 90).
        return ['0x2', '0x46', '0x0', '0x32', '0x1', '0x5a', '0x0', '0x46', '0x1'];
      },
    };
    const q = await quoteExactOut(rpc, ROUTER, route, 50n);
    expect(q.amountIn).toBe(90n);
    // Route length, then the B/C pool key first.
    expect(seen?.calldata.slice(0, 3)).toEqual(['0x2', '0x2', '0x3']);
    expect(seen?.calldata.slice(-3)).toEqual(['0x3', '0x32', '0x1']);
  });

  it('throws insufficient_liquidity when the pool cannot pay the full output', async () => {
    const rpc: QuoteRpc = {
      call: async () => [
        '0x1',
        '0x10',
        '0x0',
        `0x${(BigInt(exactOut.amount) - 1n).toString(16)}`,
        '0x1',
      ],
    };
    const err = await quoteExactOut(rpc, ROUTER, routeOf(exactOut), BigInt(exactOut.amount)).catch(
      (e: unknown) => e,
    );
    expect((err as QuoteError).code).toBe('insufficient_liquidity');
  });
});

describe('jsonRpcQuoteRpc', () => {
  it('sends the fixture request as a starknet_call and returns its result', async () => {
    const bodies: unknown[] = [];
    const fetchFn = async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: '2.0', id: 1, result: exactIn.result }),
      };
    };
    const rpc = jsonRpcQuoteRpc('https://rpc.invalid', {
      fetch: fetchFn,
      blockId: { block_number: exactIn.block },
    });
    const q = await quoteExactIn(rpc, ROUTER, routeOf(exactIn), BigInt(exactIn.amount));
    expect(q.amountOut).toBe(BigInt(exactIn.result[3] ?? ''));
    expect(bodies).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'starknet_call',
        params: { request: exactIn.request, block_id: { block_number: exactIn.block } },
      },
    ]);
  });

  it('turns a contract error into a reverted QuoteError that keeps the revert data', async () => {
    const revert = '0x4c494d49545f444952454354494f4e, 0x454e545259504f494e545f4641494c4544';
    const fetchFn = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        error: { code: 40, message: 'Contract error', data: { revert_error: revert } },
      }),
    });
    const rpc = jsonRpcQuoteRpc('https://rpc.invalid', { fetch: fetchFn });
    const err = await quoteExactIn(rpc, ROUTER, routeOf(exactIn), 1n).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuoteError);
    expect((err as QuoteError).code).toBe('reverted');
    expect((err as QuoteError).message).toContain(revert);
  });

  it('reports an HTTP failure as unavailable', async () => {
    const fetchFn = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const rpc = jsonRpcQuoteRpc('https://rpc.invalid', { fetch: fetchFn });
    const err = await quoteExactIn(rpc, ROUTER, routeOf(exactIn), 1n).catch((e: unknown) => e);
    expect((err as QuoteError).code).toBe('unavailable');
  });
});

describe('isQuoteFresh', () => {
  it('allows a quote at most 15 s old', () => {
    expect(isQuoteFresh(1_000, 1_000)).toBe(true);
    expect(isQuoteFresh(1_000, 16_000)).toBe(true);
    expect(isQuoteFresh(1_000, 16_001)).toBe(false);
    // A quote from the future (clock skew) is not trusted.
    expect(isQuoteFresh(2_000, 1_000)).toBe(false);
    expect(isQuoteFresh(Number.NaN, 1_000)).toBe(false);
  });
});
