/**
 * The swap multicall, its minimum output and the plain-language meaning of a failed trade.
 *
 * A trade goes through the Ekubo Router directly:
 * 1. `tokenIn.transfer(router, amountIn)` pays the Router;
 * 2. `router.multihop_swap(route, { token: tokenIn, amount: +amountIn })` swaps, leaving the
 *    output with the Router;
 * 3. `router.clear_minimum(tokenOut, minOut)` sends the Router's whole `tokenOut` balance to
 *    the caller and reverts with `CLEAR_AT_LEAST_MINIMUM` if it is below `minOut`;
 * 4. `router.clear(tokenIn)` sends any unspent `tokenIn` back to the caller.
 */
import { normalizeAddress } from '@starkets/chain';
import {
  addressFelt,
  type Call,
  checkAmount,
  multihopCalldata,
  normalizeRoute,
  u256Calldata,
} from './quote.ts';
import type { Route } from './routes.ts';

export interface SwapParams {
  route: Route;
  /** The route's first input token. */
  tokenIn: string;
  /** Exact input, in raw units. */
  amountIn: bigint;
  /** Least output accepted, in raw units; never zero. */
  minOut: bigint;
  /** The Ekubo Router address. */
  router: string;
}

/** The four calls of an exact-input trade, in order: transfer, swap, clear-min, clear-rest. */
export function buildSwapCalls({ route, tokenIn, amountIn, minOut, router }: SwapParams): Call[] {
  checkAmount('amountIn', amountIn);
  if (minOut <= 0n) throw new RangeError(`minOut must be positive, got ${minOut}`);
  const hops = normalizeRoute(route);
  const first = hops[0];
  const last = hops[hops.length - 1];
  if (first === undefined || last === undefined) throw new Error('the route is empty');
  const input = normalizeAddress(tokenIn);
  if (first.tokenIn !== input) {
    throw new Error(`tokenIn ${input} is not the route's input ${first.tokenIn}`);
  }
  const routerAddress = normalizeAddress(router);
  return [
    {
      contractAddress: input,
      entrypoint: 'transfer',
      calldata: [addressFelt(routerAddress), ...u256Calldata(amountIn)],
    },
    {
      contractAddress: routerAddress,
      entrypoint: 'multihop_swap',
      calldata: multihopCalldata(hops, amountIn, false),
    },
    {
      contractAddress: routerAddress,
      entrypoint: 'clear_minimum',
      calldata: [addressFelt(last.tokenOut), ...u256Calldata(minOut)],
    },
    {
      contractAddress: routerAddress,
      entrypoint: 'clear',
      calldata: [addressFelt(input)],
    },
  ];
}

const BPS = 10_000n;

function checkBps(bps: number): void {
  if (!Number.isInteger(bps) || bps < 0 || bps >= 10_000) {
    throw new RangeError(`slippage must be an integer in [0, 10000) basis points, got ${bps}`);
  }
}

/**
 * The least output to accept: `amountOut * (10000 - bps) / 10000`, floored, and at least 1 for
 * a non-zero quote so that a trade never runs without a floor.
 */
export function minOut(amountOut: bigint, slippageBps: number): bigint {
  checkBps(slippageBps);
  if (amountOut < 0n) throw new RangeError(`amountOut cannot be negative, got ${amountOut}`);
  if (amountOut === 0n) return 0n;
  const floored = (amountOut * (BPS - BigInt(slippageBps))) / BPS;
  return floored > 0n ? floored : 1n;
}

/** Automatic slippage: 1% for a one-hop route, 2% for two or more hops. */
export function autoSlippageBps(route: Route): number {
  if (route.length === 0) throw new Error('the route is empty');
  return route.length === 1 ? 100 : 200;
}

/** Basis points as an exact percentage: 100 is "1%", 250 is "2.5%", 5 is "0.05%". */
function percent(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = String(bps % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return `${whole}${frac === '' ? '' : `.${frac}`}%`;
}

/** Hex of an ASCII short string, as a felt appears in revert data. */
function shortStringHex(s: string): string {
  return `0x${[...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * True when `reason` carries `error` as text or as its short-string felt. Felts are compared
 * without leading zeros, so a felt printed zero-padded to 64 hex digits matches too.
 */
function carries(reason: string, error: string): boolean {
  const lower = reason.toLowerCase();
  if (lower.includes(error.toLowerCase())) return true;
  const unpadded = lower.replace(/0x0+(?=[0-9a-f])/g, '0x');
  return unpadded.includes(shortStringHex(error));
}

/** Ekubo Router: `clear_minimum` received less than the minimum. */
const CLEAR_AT_LEAST_MINIMUM = 'CLEAR_AT_LEAST_MINIMUM';
/** LaunchToken (contracts/src/token.cairo): a recipient would exceed the launch wallet cap. */
const LAUNCH_GUARD_CAP = 'LAUNCH_GUARD_CAP';
/** OpenZeppelin ERC20, and the u256 underflow of older Cairo ERC20s such as STRK. */
const INSUFFICIENT_BALANCE = ['ERC20: insufficient balance', 'u256_sub Overflow'];
/** Wallet refusals: SNIP wallet API `USER_REFUSED_OP` and the common wallet messages. */
const USER_REJECTED =
  /USER_REFUSED_OP|\buser (?:abort(?:ed)?|rejected|refused|denied|cancel(?:l)?ed)\b|\brejected by (?:the )?user\b/i;

/**
 * Launcher assertions (contracts/src/launcher.cairo `Errors`, and `TAX_RANGE` / `TAX_STEP` in
 * contracts/src/math/fees.cairo) and the sentence each one becomes. `validateLaunch` checks
 * most of them before signing; these cover a launch that still reverts on-chain.
 */
export const DEV_BUY_CAP_MESSAGE =
  'The dev buy would take more than 5% of supply; lower the amount.';
const LAUNCH_REVERTS: readonly (readonly [readonly string[], string])[] = [
  [
    ['NAME_LENGTH', 'SYMBOL_LENGTH'],
    'The name or ticker is too long for the contract; shorten it and launch again.',
  ],
  [['QUOTE_DISABLED'], 'Launches against this pair are paused right now; pick another pair.'],
  [
    ['POOL_PRICE_MISMATCH'],
    'The pool for this token address was opened at another price; start the launch again to get a new address.',
  ],
  [
    ['TAX_RANGE', 'TAX_STEP', 'WALLET_BPS', 'GUARD_OPTION', 'ZERO_PAYOUT'],
    'The contract refused the launch settings; check the tax, split, guard and payout wallet, then launch again.',
  ],
];
const LAUNCH_BELOW_MINIMUM =
  'The price moved before your launch went through, so the dev buy would get less than its minimum; refresh the estimate and launch again.';

export const UNKNOWN_REVERT_MESSAGE =
  'The transaction failed on-chain. Nothing was spent beyond gas; try again.';

/**
 * A one-sentence explanation of a failed trade or launch, naming the cause and the fix.
 * `reason` is the revert or wallet error as reported, in plain text or with hex felts.
 * `action` is `'swap'` (the default) or `'launch'`: in a launch, `CLEAR_AT_LEAST_MINIMUM` means
 * the dev buy fell below its minimum. `DEV_BUY_CAP` and the other Launcher assertions are only
 * raised by a launch and map in either context. The launch guard's wallet cap cannot fail a
 * launch: the Launcher sends the dev buy itself, and its transfers are never capped. Never
 * throws: it runs in error handlers, so a malformed `slippageBps` only drops the percentage.
 */
export function explainRevert(
  reason: string,
  ctx: { slippageBps: number; symbolIn: string; action?: 'swap' | 'launch' },
): string {
  if (carries(reason, 'DEV_BUY_CAP')) return DEV_BUY_CAP_MESSAGE;
  for (const [errors, message] of LAUNCH_REVERTS) {
    if (errors.some((e) => carries(reason, e))) return message;
  }
  if (carries(reason, CLEAR_AT_LEAST_MINIMUM)) {
    if (ctx.action === 'launch') return LAUNCH_BELOW_MINIMUM;
    const bps = ctx.slippageBps;
    const valid = Number.isInteger(bps) && bps >= 0 && bps < 10_000;
    const limit = valid ? percent(bps) : 'your slippage allows';
    return `Price moved more than ${limit}. Try again or raise slippage.`;
  }
  if (carries(reason, LAUNCH_GUARD_CAP)) {
    return 'This buy would take your wallet over the 3% launch cap; buy a smaller amount or wait until the launch window closes.';
  }
  if (INSUFFICIENT_BALANCE.some((e) => carries(reason, e))) {
    return `Your ${ctx.symbolIn} balance is too low for this trade; lower the amount and try again.`;
  }
  if (USER_REJECTED.test(reason)) {
    return 'You declined the request in your wallet, so nothing was sent; try again when you are ready.';
  }
  return UNKNOWN_REVERT_MESSAGE;
}
