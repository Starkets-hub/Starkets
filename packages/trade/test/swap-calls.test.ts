import { MAX_SQRT_RATIO, MIN_SQRT_RATIO, normalizeAddress, type PoolKey } from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import { poolKeyFromApi, type Route } from '../src/routes.ts';
import {
  autoSlippageBps,
  buildSwapCalls,
  explainRevert,
  minOut,
  UNKNOWN_REVERT_MESSAGE,
} from '../src/swap-calls.ts';
import exactIn from './fixtures/sepolia/quote-exact-in.json' with { type: 'json' };

const N = normalizeAddress;
const felt = (v: bigint | string): string => `0x${BigInt(v).toString(16)}`;
const u256 = (v: bigint): string[] => [felt(v & ((1n << 128n) - 1n)), felt(v >> 128n)];

const ROUTER = N('0x0045f933adf0607292468ad1c1dedaa74d5ad166392590e72676a34d01d7b763');
const USDC = N('0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343');
const NVDAON = N('0x05a0b1c2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbccddee');
const MEME = N('0x0777');

const pool = (a: string, b: string, fee: bigint, tickSpacing: bigint): PoolKey => {
  const [token0, token1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return { token0, token1, fee, tickSpacing, extension: N('0x0') };
};
const ENTRY = pool(USDC, NVDAON, 170141183460469235273462165868118016n, 1000n);
const LAUNCH = pool(MEME, NVDAON, (1n << 128n) / 100n, 1000n);
const ROUTE: Route = [
  { pool: ENTRY, tokenIn: USDC, tokenOut: NVDAON },
  { pool: LAUNCH, tokenIn: NVDAON, tokenOut: MEME },
];

/** A route node as calldata: pool key, sqrt ratio limit (u256), skip_ahead. */
const node = (k: PoolKey, limit: bigint): string[] => [
  felt(k.token0),
  felt(k.token1),
  felt(k.fee),
  felt(k.tickSpacing),
  felt(k.extension),
  ...u256(limit),
  '0x0',
];

describe('buildSwapCalls', () => {
  it("buildSwapCalls orders transfer, swap, clear-min, clear-rest and uses the route's pools", () => {
    const amountIn = 25_000_000n;
    const calls = buildSwapCalls({
      route: ROUTE,
      tokenIn: USDC,
      amountIn,
      minOut: 7n,
      router: ROUTER,
    });
    expect(calls.map((c) => [c.contractAddress, c.entrypoint])).toEqual([
      [USDC, 'transfer'],
      [ROUTER, 'multihop_swap'],
      [ROUTER, 'clear_minimum'],
      [ROUTER, 'clear'],
    ]);
    const [transfer, swap, clearMin, clearRest] = calls;
    expect(transfer?.calldata).toEqual([felt(ROUTER), ...u256(amountIn)]);
    // USDC is token0 of the entry pool: selling token0 moves the price down. NVDAon is token1 of
    // the launch pool only if it sorts above MEME, which it does: selling token1 moves it up.
    expect(BigInt(USDC) < BigInt(NVDAON) && BigInt(MEME) < BigInt(NVDAON)).toBe(true);
    expect(swap?.calldata).toEqual([
      '0x2',
      ...node(ENTRY, MIN_SQRT_RATIO),
      ...node(LAUNCH, MAX_SQRT_RATIO),
      felt(USDC),
      felt(amountIn),
      '0x0',
    ]);
    expect(clearMin?.calldata).toEqual([felt(MEME), ...u256(7n)]);
    expect(clearRest?.calldata).toEqual([felt(USDC)]);
  });

  it('swaps with the calldata the Router quoted (fixture captured from a Sepolia call)', () => {
    const route: Route = [
      {
        pool: poolKeyFromApi(exactIn.pool),
        tokenIn: N(exactIn.tokenIn),
        tokenOut: N(exactIn.tokenOut),
      },
    ];
    const calls = buildSwapCalls({
      route,
      tokenIn: exactIn.tokenIn,
      amountIn: BigInt(exactIn.amount),
      minOut: 1n,
      router: exactIn.router,
    });
    expect(calls[1]?.calldata).toEqual(exactIn.request.calldata);
  });

  it('refuses a zero minimum, a bad amount and an input token the route does not start with', () => {
    const base = { route: ROUTE, tokenIn: USDC, amountIn: 1n, minOut: 1n, router: ROUTER };
    expect(() => buildSwapCalls({ ...base, minOut: 0n })).toThrow(/minOut/);
    expect(() => buildSwapCalls({ ...base, amountIn: 0n })).toThrow(/amountIn/);
    expect(() => buildSwapCalls({ ...base, amountIn: 1n << 128n })).toThrow(/amountIn/);
    expect(() => buildSwapCalls({ ...base, tokenIn: MEME })).toThrow(/tokenIn/);
    expect(() => buildSwapCalls({ ...base, route: [] })).toThrow(/route/);
  });
});

describe('minOut', () => {
  it('minOut never returns 0 for a non-zero quote', () => {
    expect(minOut(1n, 100)).toBe(1n);
    expect(minOut(1n, 9_999)).toBe(1n);
    expect(minOut(99n, 200)).toBe(97n);
    expect(minOut(0n, 100)).toBe(0n);
  });

  it('floors amountOut * (10000 - bps) / 10000 exactly on huge amounts', () => {
    const big = 10n ** 30n + 7n;
    expect(minOut(big, 100)).toBe((big * 9_900n) / 10_000n);
    expect(minOut(big, 0)).toBe(big);
  });

  it('rejects slippage outside [0, 10000) basis points and negative quotes', () => {
    expect(() => minOut(100n, -1)).toThrow(RangeError);
    expect(() => minOut(100n, 10_000)).toThrow(RangeError);
    expect(() => minOut(100n, 1.5)).toThrow(RangeError);
    expect(() => minOut(-1n, 100)).toThrow(RangeError);
  });
});

describe('autoSlippageBps', () => {
  it('is 1% for one hop and 2% for two or more', () => {
    const [first] = ROUTE;
    if (first === undefined) throw new Error('empty route');
    expect(autoSlippageBps([first])).toBe(100);
    expect(autoSlippageBps(ROUTE)).toBe(200);
    expect(autoSlippageBps([...ROUTE, first])).toBe(200);
    expect(() => autoSlippageBps([])).toThrow(/route/);
  });
});

describe('explainRevert', () => {
  const ctx = { slippageBps: 100, symbolIn: 'USDC' };
  const hex = (s: string): string =>
    `0x${[...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}`;

  it('explainRevert maps CLEAR_AT_LEAST_MINIMUM to "Price moved more than 1%. Try again or raise slippage."', () => {
    expect(explainRevert('CLEAR_AT_LEAST_MINIMUM', ctx)).toBe(
      'Price moved more than 1%. Try again or raise slippage.',
    );
    // As a wallet reports it: hex felts in the revert data.
    const raw = `Execution failed. Failure reason: (${hex('CLEAR_AT_LEAST_MINIMUM')}, ${hex('ENTRYPOINT_FAILED')}).`;
    expect(explainRevert(raw, ctx)).toBe('Price moved more than 1%. Try again or raise slippage.');
    expect(explainRevert('CLEAR_AT_LEAST_MINIMUM', { ...ctx, slippageBps: 250 })).toBe(
      'Price moved more than 2.5%. Try again or raise slippage.',
    );
    expect(explainRevert('CLEAR_AT_LEAST_MINIMUM', { ...ctx, slippageBps: 5 })).toBe(
      'Price moved more than 0.05%. Try again or raise slippage.',
    );
  });

  it('never throws: a malformed slippage gives the CLEAR sentence without a percentage', () => {
    for (const slippageBps of [Number.NaN, -1, 1.5, 10_000, Number.POSITIVE_INFINITY]) {
      expect(
        explainRevert('CLEAR_AT_LEAST_MINIMUM', { ...ctx, slippageBps }),
        String(slippageBps),
      ).toBe('Price moved more than your slippage allows. Try again or raise slippage.');
    }
  });

  it("maps an insufficient balance, the launch guard's wallet cap and a user rejection", () => {
    const balance = 'Your USDC balance is too low for this trade; lower the amount and try again.';
    expect(explainRevert('ERC20: insufficient balance', ctx)).toBe(balance);
    expect(explainRevert(hex('ERC20: insufficient balance'), ctx)).toBe(balance);
    expect(explainRevert(`(${hex('u256_sub Overflow')})`, ctx)).toBe(balance);
    const cap =
      'This buy would take your wallet over the 3% launch cap; buy a smaller amount or wait until the launch window closes.';
    expect(explainRevert('LAUNCH_GUARD_CAP', ctx)).toBe(cap);
    expect(explainRevert(`Failure reason: ${hex('LAUNCH_GUARD_CAP')}`, ctx)).toBe(cap);
    const rejected =
      'You declined the request in your wallet, so nothing was sent; try again when you are ready.';
    for (const reason of ['User abort', 'USER_REFUSED_OP', 'User rejected the request.']) {
      expect(explainRevert(reason, ctx), reason).toBe(rejected);
    }
  });

  it('matches revert felts zero-padded to 64 hex digits', () => {
    const padded = (s: string): string => `0x${hex(s).slice(2).padStart(64, '0')}`;
    expect(explainRevert(`[${padded('CLEAR_AT_LEAST_MINIMUM')}]`, ctx)).toBe(
      'Price moved more than 1%. Try again or raise slippage.',
    );
    expect(
      explainRevert(padded('LAUNCH_GUARD_CAP').toUpperCase().replace('0X', '0x'), ctx),
    ).toMatch(/launch cap/);
    expect(explainRevert(`(${padded('ERC20: insufficient balance')})`, ctx)).toMatch(/balance/);
  });

  it('falls back to the unknown message', () => {
    expect(UNKNOWN_REVERT_MESSAGE).toBe(
      'The transaction failed on-chain. Nothing was spent beyond gas; try again.',
    );
    expect(explainRevert('', ctx)).toBe(UNKNOWN_REVERT_MESSAGE);
    expect(explainRevert('0x1234, something else', ctx)).toBe(UNKNOWN_REVERT_MESSAGE);
  });

  it('uses no banned words and no exclamation marks', () => {
    const banned =
      /revolutionary|seamless|unleash|moon|guaranteed|dividend|shares|profit|yield|reward|airdrop|!/i;
    for (const reason of [
      'CLEAR_AT_LEAST_MINIMUM',
      'ERC20: insufficient balance',
      'LAUNCH_GUARD_CAP',
      'User abort',
      '',
    ]) {
      expect(explainRevert(reason, ctx)).not.toMatch(banned);
    }
  });
});

describe('explainRevert in a launch', () => {
  const launch = { slippageBps: 200, symbolIn: 'STRK', action: 'launch' as const };
  const hex = (s: string) => `0x${[...s].map((c) => c.charCodeAt(0).toString(16)).join('')}`;

  it('maps DEV_BUY_CAP to the 5% sentence, as text or as a felt, in any context', () => {
    const cap = 'The dev buy would take more than 5% of supply; lower the amount.';
    expect(explainRevert("Failure reason: 'DEV_BUY_CAP'", launch)).toBe(cap);
    expect(explainRevert(`execution failed: ${hex('DEV_BUY_CAP')}`, launch)).toBe(cap);
    expect(explainRevert('DEV_BUY_CAP', { slippageBps: 100, symbolIn: 'STRK' })).toBe(cap);
  });

  it('says a dev buy below its minimum is a launch problem, not a swap slippage', () => {
    const msg = explainRevert('CLEAR_AT_LEAST_MINIMUM', launch);
    expect(msg).toBe(
      'The price moved before your launch went through, so the dev buy would get less than its minimum; refresh the estimate and launch again.',
    );
    expect(explainRevert('CLEAR_AT_LEAST_MINIMUM', { ...launch, action: 'swap' })).toBe(
      'Price moved more than 2%. Try again or raise slippage.',
    );
  });

  it('maps the Launcher checks the form cannot see in advance', () => {
    expect(explainRevert('NAME_LENGTH', launch)).toBe(
      'The name or ticker is too long for the contract; shorten it and launch again.',
    );
    expect(explainRevert(hex('SYMBOL_LENGTH'), launch)).toBe(
      'The name or ticker is too long for the contract; shorten it and launch again.',
    );
    expect(explainRevert('QUOTE_DISABLED', launch)).toBe(
      'Launches against this pair are paused right now; pick another pair.',
    );
    expect(explainRevert('POOL_PRICE_MISMATCH', launch)).toBe(
      'The pool for this token address was opened at another price; start the launch again to get a new address.',
    );
    for (const reason of ['TAX_RANGE', 'TAX_STEP', 'WALLET_BPS', 'GUARD_OPTION', 'ZERO_PAYOUT']) {
      expect(explainRevert(reason, launch)).toBe(
        'The contract refused the launch settings; check the tax, split, guard and payout wallet, then launch again.',
      );
    }
  });

  it('keeps the balance and rejection sentences and uses no banned words', () => {
    expect(explainRevert('ERC20: insufficient balance', launch)).toMatch(/Your STRK balance/);
    expect(explainRevert('User abort', launch)).toMatch(/You declined/);
    expect(explainRevert('', launch)).toBe(UNKNOWN_REVERT_MESSAGE);
    const banned =
      /revolutionary|seamless|unleash|moon|guaranteed|dividend|shares|profit|yield|reward|airdrop|!/i;
    for (const reason of [
      'DEV_BUY_CAP',
      'CLEAR_AT_LEAST_MINIMUM',
      'NAME_LENGTH',
      'QUOTE_DISABLED',
      'POOL_PRICE_MISMATCH',
      'TAX_STEP',
    ]) {
      expect(explainRevert(reason, launch)).not.toMatch(banned);
    }
  });
});
