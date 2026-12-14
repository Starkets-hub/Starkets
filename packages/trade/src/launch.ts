/**
 * Launch calls: input validation that mirrors the Launcher, `LaunchParams` calldata, the dev
 * buy approval and its optional conversion from another token, and the launched token's
 * address from the receipt.
 *
 * `LaunchParams` (contracts/src/interfaces.cairo), serialised in this field order:
 *   name: ByteArray, symbol: ByteArray, metadata_uri: ByteArray, quote_token: ContractAddress,
 *   tax_bps: u16, creator_wallet_bps: u16, payout_wallet: ContractAddress, guard_seconds: u64,
 *   dev_buy_quote_amount: u128, dev_buy_min_out: u128, salt: felt252, via_agent: bool.
 *
 * The dev buy: `Launcher.launch` pulls `dev_buy_quote_amount` of the quote from the caller with
 * `quote.transfer_from(creator, router, amount)` (contracts/src/launcher.cairo, launch step 5),
 * so the Launcher itself is the spender. The caller approves it for exactly that amount.
 */
import {
  decodeEvent,
  type Network,
  normalizeAddress,
  type RawEvent,
  SELECTORS,
} from '@starkets/chain';
import {
  DEV_BUY_SAFE_MAX_OUT,
  DEV_BUY_SLIPPAGE_BPS,
  estimateDevBuy,
  launchTick,
} from './preview.ts';
import {
  BPS_DENOMINATOR,
  FELT_PRIME,
  GUARD_OPTIONS,
  type GuardSeconds,
  isValidTax,
  NAME_MAX_BYTES,
  SYMBOL_MAX_BYTES,
  U128_LIMIT,
} from './protocol.ts';
import {
  addressFelt,
  type Call,
  checkAmount,
  felt,
  multihopCalldata,
  normalizeRoute,
  u256Calldata,
} from './quote.ts';
import type { Route } from './routes.ts';
import { DEV_BUY_CAP_MESSAGE, minOut } from './swap-calls.ts';

export type { GuardSeconds } from './protocol.ts';

/** What the launch form collects. Amounts are raw units of the quote and of the meme. */
export interface LaunchInput {
  name: string;
  symbol: string;
  metadataUri: string;
  /** The quote token address; must be one of the network's launch quotes. */
  quote: string;
  taxBps: number;
  creatorWalletBps: number;
  payoutWallet: string;
  guardSeconds: GuardSeconds;
  /** Quote spent on the dev buy; 0 skips it. */
  devBuyQuoteAmount: bigint;
  /** Least meme the dev buy must return; from `estimateDevBuy`. */
  devBuyMinOut: bigint;
  salt: bigint;
  /** Recorded on-chain; this front end never launches as an agent. */
  viaAgent: false;
  /**
   * The quote's registry start tick (`QuoteRegistry.get_quote(quote).start_tick`, the tick of
   * quote raw per meme raw with the meme as token0). Not sent: the Launcher reads it itself.
   * It places the launch position, so validation can check the dev buy against the 5% cap.
   */
  startTick: number;
}

/** How the dev buy is paid when the wallet pays in a token other than the quote. */
export interface DevBuyPayment {
  /** The token the wallet pays with. */
  payToken: string;
  /** Trade-order route from `payToken` to the quote; empty when paying in the quote. */
  route: Route;
  /** Most `payToken` the conversion may spend, in raw units. */
  maxIn: bigint;
}

const SYMBOL = /^[A-Z0-9]+$/;

/** The largest minimum `estimateDevBuy` gives for an output within `DEV_BUY_SAFE_MAX_OUT`. */
const MAX_DEV_BUY_MIN_OUT = minOut(DEV_BUY_SAFE_MAX_OUT, DEV_BUY_SLIPPAGE_BPS);

function isValidStartTick(startTick: number): boolean {
  try {
    launchTick(startTick);
    return true;
  } catch {
    return false;
  }
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const utf8 = new TextEncoder();

/** A ByteArray as calldata: full 31-byte words, then the pending word and its byte length. */
export function byteArrayCalldata(text: string): string[] {
  const bytes = utf8.encode(text);
  const word = (from: number, to: number): bigint => {
    let v = 0n;
    for (let i = from; i < to; i++) v = (v << 8n) | BigInt(bytes[i] as number);
    return v;
  };
  const full = Math.floor(bytes.length / 31);
  const out = [felt(BigInt(full))];
  for (let i = 0; i < full; i++) out.push(felt(word(i * 31, i * 31 + 31)));
  const rest = bytes.length - full * 31;
  out.push(felt(word(full * 31, bytes.length)), felt(BigInt(rest)));
  return out;
}

function addressOrNull(address: string): string | null {
  try {
    return normalizeAddress(address);
  } catch {
    return null;
  }
}

/**
 * The first problem with `input` as one sentence naming the cause and the fix, or null when
 * the Launcher would accept it. The rules, and the contract assertion each one mirrors:
 * - name 1 to 32 UTF-8 bytes: `NAME_LENGTH` (`params.name.len()`, a byte count);
 * - symbol 1 to 10 of `A-Z` and `0-9`: `SYMBOL_LENGTH` for the length; the character set is
 *   this front end's own rule (ruling R9), stricter than the contract, against look-alikes;
 * - tax 30 to 500 bps in steps of 10: `TAX_RANGE` and `TAX_STEP` in `tax_bps_to_pool_fee`;
 * - creator wallet share 0 to 10000 bps: `WALLET_BPS`;
 * - guard 0, 300, 600 or 1800 seconds: `GUARD_OPTION` (`is_guard_option`);
 * - a non-zero payout wallet: `ZERO_PAYOUT`;
 * - a dev buy whose expected output stays under 5% of supply: `DEV_BUY_CAP` compares the
 *   realised output, not the minimum, with `DEV_BUY_MAX_OUT`. The output is estimated with
 *   exact bigint math over the launch position at `startTick` and must stay at least one whole
 *   token under the cap, the bound `maxDevBuyQuote` gives the form; the minimum may not exceed
 *   the minimum of that largest output either;
 * - a dev buy minimum at or below the expected output: below the minimum the Router's
 *   `clear_minimum_to_recipient` reverts `CLEAR_AT_LEAST_MINIMUM`.
 * The quote must also be enabled in the QuoteRegistry (`QUOTE_DISABLED`); `buildLaunchCalls`
 * checks it against the network's quote list. The remaining checks keep each value inside its
 * Cairo type and keep the dev buy guarded by a non-zero minimum.
 */
export function validateLaunch(input: LaunchInput): string | null {
  const { name, symbol } = input;
  if (name.length === 0) return 'The name is empty; enter a name for your token.';
  if (LONE_SURROGATE.test(name)) return 'The name contains a broken character; retype it.';
  if (utf8.encode(name).length > NAME_MAX_BYTES) {
    return 'The name is longer than 32 bytes; shorten it, keeping in mind that accented letters and emoji take more than one byte.';
  }
  if (symbol.length === 0) return 'The ticker is empty; enter 1 to 10 letters or digits.';
  if (!SYMBOL.test(symbol)) {
    return 'The ticker can use only the letters A to Z and the digits 0 to 9; remove any other characters.';
  }
  if (symbol.length > SYMBOL_MAX_BYTES) {
    return 'The ticker is longer than 10 characters; shorten it.';
  }
  if (!isValidTax(input.taxBps)) {
    return 'The tax must be between 0.3% and 5% in steps of 0.1%; pick a value such as 1%.';
  }
  const wallet = input.creatorWalletBps;
  if (!Number.isInteger(wallet) || wallet < 0 || wallet > BPS_DENOMINATOR) {
    return 'The earnings split must send between 0% and 100% to your wallet; move the slider back into range.';
  }
  if (!(GUARD_OPTIONS as readonly number[]).includes(input.guardSeconds)) {
    return 'The launch guard must be off, 5, 10 or 30 minutes; pick one of those options.';
  }
  const payout = addressOrNull(input.payoutWallet);
  if (payout === null) {
    return 'The payout wallet is not a valid Starknet address; paste the full 0x address.';
  }
  if (BigInt(payout) === 0n) {
    return 'The payout wallet cannot be the zero address; enter the wallet that should receive your earnings.';
  }
  if (addressOrNull(input.quote) === null) {
    return 'The pair token is not a valid Starknet address; pick a pair from the list.';
  }
  if (LONE_SURROGATE.test(input.metadataUri)) {
    return 'The metadata link contains a broken character; upload the token details again.';
  }
  const amount = input.devBuyQuoteAmount;
  if (amount < 0n || amount >= U128_LIMIT) {
    return 'The dev buy amount is out of range; enter a smaller amount.';
  }
  const min = input.devBuyMinOut;
  if (min < 0n || min >= U128_LIMIT || (amount > 0n && min === 0n)) {
    return 'The dev buy has no valid minimum output; refresh the estimate and try again.';
  }
  if (!isValidStartTick(input.startTick)) {
    return 'The opening price of this pair is not available; reload the pair and try again.';
  }
  if (min > MAX_DEV_BUY_MIN_OUT) return DEV_BUY_CAP_MESSAGE;
  if (amount > 0n) {
    const expected = estimateDevBuy({
      startTick: input.startTick,
      taxBps: input.taxBps,
      quoteIn: amount,
    }).memeOutRaw;
    if (expected > DEV_BUY_SAFE_MAX_OUT) return DEV_BUY_CAP_MESSAGE;
    if (min > expected) {
      return 'The dev buy minimum is above the expected output; refresh the estimate and try again.';
    }
  }
  if (input.salt < 0n || input.salt >= FELT_PRIME) {
    return 'The launch salt is out of range; start the launch again.';
  }
  if (input.viaAgent !== false) {
    return 'Agent launches are not supported in this app; launch from the form instead.';
  }
  return null;
}

/** `LaunchParams` calldata, in contract field order. Assumes `input` is valid. */
function launchParamsCalldata(input: LaunchInput): string[] {
  return [
    ...byteArrayCalldata(input.name),
    ...byteArrayCalldata(input.symbol),
    ...byteArrayCalldata(input.metadataUri),
    addressFelt(input.quote),
    felt(BigInt(input.taxBps)),
    felt(BigInt(input.creatorWalletBps)),
    addressFelt(input.payoutWallet),
    felt(BigInt(input.guardSeconds)),
    felt(input.devBuyQuoteAmount),
    felt(input.devBuyMinOut),
    felt(input.salt),
    input.viaAgent ? '0x1' : '0x0',
  ];
}

/**
 * The launch multicall. Throws the `validateLaunch` sentence for invalid input, and an error
 * for a quote the network does not list or a payment that does not fit.
 *
 * - No dev buy: `launcher.launch(params)`.
 * - A dev buy paid in the quote (no `devBuy`, or `devBuy.payToken` is the quote, with an empty
 *   route and a `maxIn` that covers the amount): `quote.approve(launcher, amount)`, then
 *   `launch`.
 * - A dev buy paid in another token: an exact-output swap through the Ekubo Router to exactly
 *   `devBuyQuoteAmount` of the quote, then approve and launch:
 *   1. `payToken.transfer(router, maxIn)`;
 *   2. `router.multihop_swap(route, { token: quote, amount: -devBuyQuoteAmount })`;
 *   3. `router.clear_minimum(quote, devBuyQuoteAmount)` pays the quote to the caller;
 *   4. `router.clear(payToken)` returns the unspent `payToken` to the caller;
 *   5. `quote.approve(launcher, devBuyQuoteAmount)`;
 *   6. `launcher.launch(params)`.
 */
export function buildLaunchCalls(
  network: Network,
  input: LaunchInput,
  devBuy?: DevBuyPayment,
): Call[] {
  const problem = validateLaunch(input);
  if (problem !== null) throw new Error(problem);
  const quote = normalizeAddress(input.quote);
  if (!network.quotes.some((q) => q.address === quote)) {
    throw new Error(`${quote} is not a launch quote on ${network.name}`);
  }
  const launcher = network.launcher;
  const launch: Call = {
    contractAddress: launcher,
    entrypoint: 'launch',
    calldata: launchParamsCalldata(input),
  };
  const amount = input.devBuyQuoteAmount;
  if (amount === 0n) {
    if (devBuy !== undefined) throw new Error('a launch with no dev buy takes no payment');
    return [launch];
  }
  const approve: Call = {
    contractAddress: quote,
    entrypoint: 'approve',
    calldata: [addressFelt(launcher), ...u256Calldata(amount)],
  };
  if (devBuy === undefined) return [approve, launch];

  const payToken = normalizeAddress(devBuy.payToken);
  checkAmount('maxIn', devBuy.maxIn);
  if (payToken === quote) {
    if (devBuy.route.length > 0) throw new Error('a dev buy paid in the quote needs no route');
    // The Launcher pulls exactly the dev buy amount, so the spending limit must cover it.
    if (devBuy.maxIn < amount) {
      throw new Error(`maxIn ${devBuy.maxIn} is below the dev buy amount ${amount}`);
    }
    return [approve, launch];
  }
  const hops = normalizeRoute(devBuy.route);
  const first = hops[0];
  const last = hops[hops.length - 1];
  if (first === undefined || last === undefined) throw new Error('the route is empty');
  if (first.tokenIn !== payToken) {
    throw new Error(`the route does not start at the pay token ${payToken}`);
  }
  if (last.tokenOut !== quote) throw new Error(`the route does not end at the quote ${quote}`);
  const router = normalizeAddress(network.ekubo.router);
  return [
    {
      contractAddress: payToken,
      entrypoint: 'transfer',
      calldata: [addressFelt(router), ...u256Calldata(devBuy.maxIn)],
    },
    {
      contractAddress: router,
      entrypoint: 'multihop_swap',
      calldata: multihopCalldata(hops, amount, true),
    },
    {
      contractAddress: router,
      entrypoint: 'clear_minimum',
      calldata: [addressFelt(quote), ...u256Calldata(amount)],
    },
    {
      contractAddress: router,
      entrypoint: 'clear',
      calldata: [addressFelt(payToken)],
    },
    approve,
    launch,
  ];
}

const SALT_MASK = (1n << 251n) - 1n;

/** A uniformly random 251-bit launch salt from `crypto.getRandomValues`; always a felt. */
export function randomSalt(): bigint {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v & SALT_MASK;
}

/** The parts of a transaction receipt the launch lookup reads. */
export interface LaunchReceipt {
  execution_status?: string;
  events: readonly RawEvent[];
}

export type LaunchReceiptErrorCode =
  /** A Launcher `TokenLaunched` event does not match its Cairo layout. */
  | 'malformed_launch'
  /** The receipt holds more than one launch, which `buildLaunchCalls` never sends. */
  | 'multiple_launches';

export class LaunchReceiptError extends Error {
  readonly code: LaunchReceiptErrorCode;

  constructor(code: LaunchReceiptErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LaunchReceiptError';
    this.code = code;
  }
}

/**
 * The address of the token a launch transaction deployed, read from the Launcher's
 * `TokenLaunched` event (keys: selector, token, creator; launcher.cairo `TokenLaunched`).
 *
 * Only events whose emitter is the network's Launcher and whose first key is the
 * `TokenLaunched` selector are read; every other event, including one with a non-address
 * emitter or a non-felt selector, is skipped. Returns null for a reverted receipt or one with
 * no launch. Throws only `LaunchReceiptError`: `malformed_launch` when a Launcher
 * `TokenLaunched` event does not decode (the `DecodeError` is its `cause`), and
 * `multiple_launches` for a receipt with more than one launch.
 */
export function launchedTokenFromReceipt(receipt: LaunchReceipt, network: Network): string | null {
  if (receipt.execution_status === 'REVERTED') return null;
  const ctx = { network, isLaunchToken: () => false };
  const tokens: string[] = [];
  for (const ev of receipt.events) {
    if (addressOrNull(ev.from_address) !== network.launcher) continue;
    const selector = ev.keys[0];
    // `normalizeAddress` accepts any felt, so it also canonicalises the selector.
    if (selector === undefined || addressOrNull(selector) !== SELECTORS.TokenLaunched) continue;
    let decoded: ReturnType<typeof decodeEvent>;
    try {
      decoded = decodeEvent(ev, ctx);
    } catch (e) {
      throw new LaunchReceiptError(
        'malformed_launch',
        `the Launcher TokenLaunched event does not decode: ${String(e)}`,
        { cause: e },
      );
    }
    if (decoded?.kind === 'TokenLaunched') tokens.push(decoded.token);
  }
  if (tokens.length > 1) {
    throw new LaunchReceiptError('multiple_launches', 'the receipt holds more than one launch');
  }
  return tokens[0] ?? null;
}
