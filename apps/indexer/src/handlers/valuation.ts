/**
 * Raw token amounts as RAY-scaled whole units and USD values. Exact integer arithmetic with a
 * single floor, as the Global Constraints require for money.
 */
import { mulDiv, type Network, RAY } from '@starkets/chain';

/** Every launch token has 18 decimals (`WAD` in the contracts). */
export const LAUNCH_TOKEN_DECIMALS = 18;

/** RAY has 27 decimals: whole units of a token with fewer decimals scale up exactly. */
const RAY_DECIMALS = 27;

/**
 * `amount` raw units as whole tokens, RAY-scaled: `amount * 10^(27 - decimals)`, exact for
 * decimals up to 27 (every real token) and floored above.
 */
export function wholeRay(amount: bigint, decimals: number): bigint {
  return decimals <= RAY_DECIMALS
    ? amount * 10n ** BigInt(RAY_DECIMALS - decimals)
    : amount / 10n ** BigInt(decimals - RAY_DECIMALS);
}

/** USD value, RAY-scaled and floored, of `amount` raw units worth `usdPerWholeRay` each. */
export function usdValueRay(amount: bigint, decimals: number, usdPerWholeRay: bigint): bigint {
  return mulDiv(wholeRay(amount, decimals), usdPerWholeRay, RAY);
}

/** Decimals of the network's quote assets (crypto quotes and enrolled stocks) by address. */
export function quoteDecimals(network: Network): ReadonlyMap<string, number> {
  return new Map(network.quotes.map((q) => [q.address, q.decimals]));
}
