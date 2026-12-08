/**
 * Decoders for every event the indexer tracks: the Starkets contracts, LaunchToken ERC20
 * transfers, Ekubo Positions NFT transfers and Ekubo Core pool events.
 *
 * Cairo `#[derive(starknet::Event)]` serialisation: `keys` holds the selector, then the
 * `#[key]` fields in declaration order; `data` holds every other field in declaration order.
 * Each field is read through a `FeltCursor`, which checks every value's range and fails on
 * missing or leftover felts, so nothing is truncated silently.
 *
 * Value types: addresses are `0x` plus 64 lowercase hex digits; u64, u128, u256, felt252 and
 * i129 are `bigint` (i129 signed); u8 and u16 are `number`.
 */
import type { Network, PoolKey } from './networks.ts';
import { SELECTORS } from './selectors.ts';

// Starknet field prime, 2^251 + 17 * 2^192 + 1.
const FELT_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;
// Contract addresses lie in [0, 2^251).
const ADDRESS_LIMIT = 2n ** 251n;
const HEX_FELT = /^0x[0-9a-fA-F]{1,64}$/;
const BYTES31_LIMIT = 2n ** 248n;

export type FeltSection = 'keys' | 'data';

/**
 * A tracked event whose felts do not match its Cairo layout: the wrong number of felts in
 * `keys` (selector excluded) or `data`, or a value out of its type's range.
 */
export class DecodeError extends Error {
  override readonly name = 'DecodeError';
  /** The decoded event kind, such as `EkuboSwapped`. */
  readonly kind: string;
  readonly section: FeltSection;
  /** The number of felts the layout needs (a minimum, when the message says "at least"). */
  readonly expected: number;
  /** The number of felts present. */
  readonly actual: number;

  constructor(
    kind: string,
    section: FeltSection,
    expected: number,
    actual: number,
    message: string,
  ) {
    super(message);
    this.kind = kind;
    this.section = section;
    this.expected = expected;
    this.actual = actual;
  }
}

/** Reads Cairo-serialised values from a felt array, front to back. */
export class FeltCursor {
  readonly #kind: string;
  readonly #section: FeltSection;
  readonly #felts: readonly string[];
  #pos = 0;

  constructor(kind: string, section: FeltSection, felts: readonly string[]) {
    this.#kind = kind;
    this.#section = section;
    this.#felts = felts;
  }

  #overrun(needed: number): DecodeError {
    const expected = this.#pos + needed;
    const actual = this.#felts.length;
    return new DecodeError(
      this.#kind,
      this.#section,
      expected,
      actual,
      `${this.#kind} ${this.#section}: expected at least ${expected} felts, got ${actual}`,
    );
  }

  /** A range error for the felt at `index`. */
  #invalid(index: number, reason: string): DecodeError {
    const n = this.#felts.length;
    return new DecodeError(
      this.#kind,
      this.#section,
      n,
      n,
      `${this.#kind} ${this.#section}[${index}]: ${reason}`,
    );
  }

  /** A felt252. */
  readFelt(): bigint {
    const index = this.#pos;
    const raw = this.#felts[index];
    if (raw === undefined) throw this.#overrun(1);
    if (!HEX_FELT.test(raw)) throw this.#invalid(index, `not a hex felt: ${JSON.stringify(raw)}`);
    const v = BigInt(raw);
    if (v >= FELT_PRIME) throw this.#invalid(index, `not below the field prime: ${raw}`);
    this.#pos++;
    return v;
  }

  #readBelow(limit: bigint, type: string): bigint {
    const index = this.#pos;
    const v = this.readFelt();
    if (v >= limit) throw this.#invalid(index, `${type} out of range: ${v}`);
    return v;
  }

  readU8(): number {
    return Number(this.#readBelow(2n ** 8n, 'u8'));
  }

  readU16(): number {
    return Number(this.#readBelow(2n ** 16n, 'u16'));
  }

  readU64(): bigint {
    return this.#readBelow(2n ** 64n, 'u64');
  }

  readU128(): bigint {
    return this.#readBelow(2n ** 128n, 'u128');
  }

  /** A u256 as `low`, `high`; each half must be a u128. */
  readU256(): bigint {
    if (this.#pos + 2 > this.#felts.length) throw this.#overrun(2);
    const low = this.readU128();
    const high = this.readU128();
    return (high << 128n) | low;
  }

  /** A bool, which must be exactly 0 or 1. */
  readBool(): boolean {
    const index = this.#pos;
    const v = this.readFelt();
    if (v === 0n) return false;
    if (v === 1n) return true;
    throw this.#invalid(index, `bool is not 0 or 1: ${v}`);
  }

  /** An Ekubo i129 as `mag` (u128), `sign` (bool, true = negative). A negative zero is 0. */
  readI129(): bigint {
    if (this.#pos + 2 > this.#felts.length) throw this.#overrun(2);
    const mag = this.readU128();
    const negative = this.readBool();
    return negative && mag !== 0n ? -mag : mag;
  }

  /** A ContractAddress, as `0x` plus 64 lowercase hex digits. */
  readAddress(): string {
    const v = this.#readBelow(ADDRESS_LIMIT, 'address');
    return `0x${v.toString(16).padStart(64, '0')}`;
  }

  /**
   * A ByteArray (`data: Array<bytes31>`, `pending_word`, `pending_word_len`) as its raw bytes.
   * The bytes are not decoded as text here, so no byte is lost or replaced.
   */
  readByteArray(): Uint8Array {
    const words = this.readFelt();
    // The full words, then pending_word and pending_word_len, must all be present.
    const remaining = BigInt(this.#felts.length - this.#pos);
    if (words + 2n > remaining) throw this.#overrun(Number(words) + 2);
    const out: number[] = [];
    for (let i = 0n; i < words; i++) {
      pushBytes(out, this.#readBelow(BYTES31_LIMIT, 'bytes31'), 31);
    }
    const pendingIndex = this.#pos;
    const pending = this.readFelt();
    const pendingLen = this.#readBelow(31n, 'ByteArray pending_word_len');
    if (pending >= 2n ** (8n * pendingLen)) {
      throw this.#invalid(pendingIndex, `pending_word exceeds ${pendingLen} bytes`);
    }
    pushBytes(out, pending, Number(pendingLen));
    return Uint8Array.from(out);
  }

  /** Fails unless every felt was read. */
  end(): void {
    const n = this.#felts.length;
    if (this.#pos !== n) {
      throw new DecodeError(
        this.#kind,
        this.#section,
        this.#pos,
        n,
        `${this.#kind} ${this.#section}: expected ${this.#pos} felts, got ${n}`,
      );
    }
  }
}

/** Appends `v` as `len` big-endian bytes. */
function pushBytes(out: number[], v: bigint, len: number): void {
  for (let i = len - 1; i >= 0; i--) out.push(Number((v >> BigInt(8 * i)) & 0xffn));
}

// ---------------------------------------------------------------------------------------
// Decoded events
// ---------------------------------------------------------------------------------------

/** Fees collected from a position (Cairo `FeeSplit`). */
export interface FeeSplit {
  creatorMeme: bigint;
  burnMeme: bigint;
  creatorQuote: bigint;
  creatorBuybackQuote: bigint;
  protocolQuote: bigint;
}

/** Launch parameters of one quote token in QuoteRegistry events (Cairo `QuoteConfig`). */
export interface RegistryQuoteConfig {
  startTick: bigint;
  isStock: boolean;
  enabled: boolean;
}

/** Tick range of an Ekubo position. */
export interface Bounds {
  lower: bigint;
  upper: bigint;
}

/** Ekubo balance changes from the pool's side: positive is paid into the pool. */
export interface Delta {
  amount0: bigint;
  amount1: bigint;
}

export type DecodedEvent =
  // Launcher
  | {
      kind: 'TokenLaunched';
      token: string;
      creator: string;
      quoteToken: string;
      taxBps: number;
      creatorWalletBps: number;
      guardSeconds: bigint;
      positionId: bigint;
      initialTick: bigint;
      memeIsToken0: boolean;
      devBuyOut: bigint;
      viaAgent: boolean;
    }
  | { kind: 'FeesCollected'; token: string; split: FeeSplit }
  | { kind: 'Claimed'; token: string; payoutWallet: string; quote: bigint; meme: bigint }
  | { kind: 'GradArmed'; token: string; at: bigint }
  | { kind: 'GradReset'; token: string }
  | { kind: 'Graduated'; token: string; at: bigint }
  // FeeRouter
  | {
      kind: 'Notified';
      meme: string;
      quote: string;
      creatorBuybackQuote: bigint;
      protocolQuote: bigint;
    }
  | { kind: 'Split'; stage: number; buyback: bigint; treasury: bigint; growth: bigint }
  | { kind: 'StageAdvanced'; atInflow: bigint }
  | { kind: 'ProtocolConverted'; quote: string; amountIn: bigint; usdcOut: bigint }
  | { kind: 'BuybackBurned'; token: string; tokenIn: string; amountIn: bigint; burned: bigint }
  | { kind: 'FeeWalletsUpdated'; treasury: string; growth: string }
  | { kind: 'PlatformTokenSet'; token: string }
  // TradeRouter
  | {
      kind: 'TradeRouterSwapped';
      trader: string;
      tokenIn: string;
      amountIn: bigint;
      tokenOut: string;
      amountOut: bigint;
      fee: bigint;
    }
  // QuoteRegistry
  | { kind: 'QuoteProposed'; token: string; config: RegistryQuoteConfig; eta: bigint }
  | { kind: 'QuoteExecuted'; token: string; config: RegistryQuoteConfig }
  | { kind: 'QuoteCancelled'; token: string }
  | { kind: 'QuoteEnabled'; token: string; enabled: boolean }
  // LaunchToken (ERC20)
  | { kind: 'Transfer'; from: string; to: string; value: bigint }
  // Ekubo Positions NFT (ERC721)
  | { kind: 'NftTransfer'; from: string; to: string; tokenId: bigint }
  // Ekubo Core
  | { kind: 'PoolInitialized'; poolKey: PoolKey; initialTick: bigint; sqrtRatio: bigint }
  | {
      kind: 'PositionUpdated';
      locker: string;
      poolKey: PoolKey;
      /** `params.salt`; for positions minted by Ekubo Positions, the position id. */
      salt: bigint;
      bounds: Bounds;
      liquidityDelta: bigint;
      delta: Delta;
    }
  | {
      kind: 'EkuboSwapped';
      locker: string;
      poolKey: PoolKey;
      /** `params.amount`: exact input when positive, exact output when negative. */
      amount: bigint;
      isToken1: boolean;
      sqrtRatioLimit: bigint;
      skipAhead: bigint;
      delta: Delta;
      sqrtRatioAfter: bigint;
      tickAfter: bigint;
      liquidityAfter: bigint;
    };

export type DecodedKind = DecodedEvent['kind'];

/** A decoded event and the normalised address of the contract that emitted it. */
export type EmittedEvent = DecodedEvent & { emitter: string };

/** An event as `starknet_getEvents` and transaction receipts return it. */
export interface RawEvent {
  from_address: string;
  keys: readonly string[];
  data: readonly string[];
}

export interface DecodeContext {
  network: Network;
  /** Whether `address` (normalised) is a Starkets LaunchToken. */
  isLaunchToken(address: string): boolean;
}

// ---------------------------------------------------------------------------------------
// Layouts
// ---------------------------------------------------------------------------------------

interface Layout {
  kind: DecodedKind;
  /** Felts in `keys` after the selector. */
  keys: number;
  /** Felts in `data`. */
  data: number;
  decode(k: FeltCursor, d: FeltCursor): DecodedEvent;
}

type Fields<K extends DecodedKind> = Omit<Extract<DecodedEvent, { kind: K }>, 'kind'>;

function layout<K extends DecodedKind>(
  kind: K,
  keys: number,
  data: number,
  decode: (k: FeltCursor, d: FeltCursor) => Fields<K>,
): Layout {
  return {
    kind,
    keys,
    data,
    // `Fields<K>` plus its own `kind` is exactly the `K` member of the union; the compiler
    // cannot narrow a generic spread, hence the cast.
    decode: (k, d) => ({ kind, ...decode(k, d) }) as unknown as DecodedEvent,
  };
}

/** Ekubo `PoolKey`: 5 felts. */
function readPoolKey(c: FeltCursor): PoolKey {
  return {
    token0: c.readAddress(),
    token1: c.readAddress(),
    fee: c.readU128(),
    tickSpacing: c.readU128(),
    extension: c.readAddress(),
  };
}

/** Ekubo `Delta`: 4 felts. */
function readDelta(c: FeltCursor): Delta {
  return { amount0: c.readI129(), amount1: c.readI129() };
}

/** `QuoteConfig`: 4 felts. */
function readQuoteConfig(c: FeltCursor): RegistryQuoteConfig {
  return { startTick: c.readI129(), isStock: c.readBool(), enabled: c.readBool() };
}

/**
 * Accepted layouts per selector. An event matches the layout with its exact key and data
 * counts; more than one layout is listed only where real contracts emit more than one shape.
 */
type LayoutTable = ReadonlyMap<string, readonly Layout[]>;

function table(entries: [string, Layout | readonly Layout[]][]): LayoutTable {
  return new Map(entries.map(([sel, l]) => [sel, Array.isArray(l) ? l : [l as Layout]]));
}

const S = SELECTORS;

const LAUNCHER = table([
  [
    S.TokenLaunched,
    layout('TokenLaunched', 2, 11, (k, d) => ({
      token: k.readAddress(),
      creator: k.readAddress(),
      quoteToken: d.readAddress(),
      taxBps: d.readU16(),
      creatorWalletBps: d.readU16(),
      guardSeconds: d.readU64(),
      positionId: d.readU64(),
      initialTick: d.readI129(),
      memeIsToken0: d.readBool(),
      devBuyOut: d.readU256(),
      viaAgent: d.readBool(),
    })),
  ],
  [
    S.FeesCollected,
    layout('FeesCollected', 1, 10, (k, d) => ({
      token: k.readAddress(),
      split: {
        creatorMeme: d.readU256(),
        burnMeme: d.readU256(),
        creatorQuote: d.readU256(),
        creatorBuybackQuote: d.readU256(),
        protocolQuote: d.readU256(),
      },
    })),
  ],
  [
    S.Claimed,
    layout('Claimed', 2, 4, (k, d) => ({
      token: k.readAddress(),
      payoutWallet: k.readAddress(),
      quote: d.readU256(),
      meme: d.readU256(),
    })),
  ],
  [S.GradArmed, layout('GradArmed', 1, 1, (k, d) => ({ token: k.readAddress(), at: d.readU64() }))],
  [S.GradReset, layout('GradReset', 1, 0, (k) => ({ token: k.readAddress() }))],
  [S.Graduated, layout('Graduated', 1, 1, (k, d) => ({ token: k.readAddress(), at: d.readU64() }))],
]);

const FEE_ROUTER = table([
  [
    S.Notified,
    layout('Notified', 2, 4, (k, d) => ({
      meme: k.readAddress(),
      quote: k.readAddress(),
      creatorBuybackQuote: d.readU256(),
      protocolQuote: d.readU256(),
    })),
  ],
  [
    S.Split,
    layout('Split', 0, 7, (_, d) => ({
      stage: d.readU8(),
      buyback: d.readU256(),
      treasury: d.readU256(),
      growth: d.readU256(),
    })),
  ],
  [S.StageAdvanced, layout('StageAdvanced', 0, 2, (_, d) => ({ atInflow: d.readU256() }))],
  [
    S.ProtocolConverted,
    layout('ProtocolConverted', 1, 4, (k, d) => ({
      quote: k.readAddress(),
      amountIn: d.readU256(),
      usdcOut: d.readU256(),
    })),
  ],
  [
    S.BuybackBurned,
    layout('BuybackBurned', 1, 5, (k, d) => ({
      token: k.readAddress(),
      tokenIn: d.readAddress(),
      amountIn: d.readU256(),
      burned: d.readU256(),
    })),
  ],
  [
    S.FeeWalletsUpdated,
    layout('FeeWalletsUpdated', 0, 2, (_, d) => ({
      treasury: d.readAddress(),
      growth: d.readAddress(),
    })),
  ],
  [S.PlatformTokenSet, layout('PlatformTokenSet', 0, 1, (_, d) => ({ token: d.readAddress() }))],
]);

const TRADE_ROUTER = table([
  [
    S.Swapped,
    // Keys are trader, token_in, token_out: `#[key]` fields in declaration order.
    layout('TradeRouterSwapped', 3, 6, (k, d) => {
      const trader = k.readAddress();
      const tokenIn = k.readAddress();
      const tokenOut = k.readAddress();
      return {
        trader,
        tokenIn,
        amountIn: d.readU256(),
        tokenOut,
        amountOut: d.readU256(),
        fee: d.readU256(),
      };
    }),
  ],
]);

const QUOTE_REGISTRY = table([
  [
    S.QuoteProposed,
    layout('QuoteProposed', 1, 5, (k, d) => ({
      token: k.readAddress(),
      config: readQuoteConfig(d),
      eta: d.readU64(),
    })),
  ],
  [
    S.QuoteExecuted,
    layout('QuoteExecuted', 1, 4, (k, d) => ({
      token: k.readAddress(),
      config: readQuoteConfig(d),
    })),
  ],
  [S.QuoteCancelled, layout('QuoteCancelled', 1, 0, (k) => ({ token: k.readAddress() }))],
  [
    S.QuoteEnabled,
    layout('QuoteEnabled', 1, 1, (k, d) => ({ token: k.readAddress(), enabled: d.readBool() })),
  ],
]);

/** OpenZeppelin ERC20 `Transfer`: keys `from`, `to`; data `value` (u256). */
const LAUNCH_TOKEN = table([
  [
    S.Transfer,
    layout('Transfer', 2, 2, (k, d) => ({
      from: k.readAddress(),
      to: k.readAddress(),
      value: d.readU256(),
    })),
  ],
]);

/**
 * Ekubo Positions NFT `Transfer`, in either of two shapes:
 * - unkeyed: keys are the selector only; data is `from`, `to`, `token_id` (u256). This is
 *   what the Ekubo NFT emits on both Sepolia (launch receipt) and mainnet (captured event).
 * - keyed, as OpenZeppelin ERC721 emits it: keys are `from`, `to`, `token_id`; data is empty.
 * Any other shape is a `DecodeError`.
 */
const readNftTransfer = (c: FeltCursor) => ({
  from: c.readAddress(),
  to: c.readAddress(),
  tokenId: c.readU256(),
});

const POSITIONS_NFT = table([
  [
    S.Transfer,
    [
      layout('NftTransfer', 0, 4, (_, d) => readNftTransfer(d)),
      layout('NftTransfer', 4, 0, (k) => readNftTransfer(k)),
    ],
  ],
]);

const EKUBO_CORE = table([
  [
    S.PoolInitialized,
    layout('PoolInitialized', 0, 9, (_, d) => ({
      poolKey: readPoolKey(d),
      initialTick: d.readI129(),
      sqrtRatio: d.readU256(),
    })),
  ],
  [
    S.PositionUpdated,
    // locker, pool_key, params { salt, bounds, liquidity_delta }, delta.
    layout('PositionUpdated', 0, 17, (_, d) => ({
      locker: d.readAddress(),
      poolKey: readPoolKey(d),
      salt: d.readFelt(),
      bounds: { lower: d.readI129(), upper: d.readI129() },
      liquidityDelta: d.readI129(),
      delta: readDelta(d),
    })),
  ],
  [
    S.Swapped,
    // locker, pool_key, params { amount, is_token1, sqrt_ratio_limit, skip_ahead }, delta,
    // sqrt_ratio_after, tick_after, liquidity_after.
    layout('EkuboSwapped', 0, 21, (_, d) => ({
      locker: d.readAddress(),
      poolKey: readPoolKey(d),
      amount: d.readI129(),
      isToken1: d.readBool(),
      sqrtRatioLimit: d.readU256(),
      skipAhead: d.readU128(),
      delta: readDelta(d),
      sqrtRatioAfter: d.readU256(),
      tickAfter: d.readI129(),
      liquidityAfter: d.readU128(),
    })),
  ],
]);

/** The layouts an emitter may use, or null when the emitter is not tracked. */
function layoutsFor(emitter: string, ctx: DecodeContext): LayoutTable | null {
  const n = ctx.network;
  if (emitter === n.launcher) return LAUNCHER;
  if (emitter === n.feeRouter) return FEE_ROUTER;
  if (emitter === n.tradeRouter) return TRADE_ROUTER;
  if (emitter === n.quoteRegistry) return QUOTE_REGISTRY;
  if (emitter === n.ekubo.core) return EKUBO_CORE;
  if (emitter === n.ekubo.positionsNft) return POSITIONS_NFT;
  if (ctx.isLaunchToken(emitter)) return LAUNCH_TOKEN;
  return null;
}

/** `0x` plus 64 lowercase hex digits, or null when `felt` is not a hex felt. */
function canonicalFelt(felt: string): string | null {
  if (!HEX_FELT.test(felt)) return null;
  const v = BigInt(felt);
  return v < FELT_PRIME ? `0x${v.toString(16).padStart(64, '0')}` : null;
}

/** The error for an event whose key and data counts match none of its accepted layouts. */
function shapeError(variants: readonly Layout[], keys: number, data: number): DecodeError {
  const first = variants[0] as Layout;
  const sameKeys = variants.find((v) => v.keys === keys);
  if (sameKeys !== undefined) {
    return new DecodeError(
      first.kind,
      'data',
      sameKeys.data,
      data,
      `${first.kind} data: expected ${sameKeys.data} felts with ${keys} keys, got ${data}`,
    );
  }
  const accepted = variants.map((v) => v.keys).join(' or ');
  return new DecodeError(
    first.kind,
    'keys',
    first.keys,
    keys,
    `${first.kind} keys: expected ${accepted} felts after the selector, got ${keys}`,
  );
}

/**
 * Decodes one event. Dispatch is on the emitter and the selector together, since `Swapped`
 * and `Transfer` are emitted by more than one contract. Returns null for an event this system
 * does not track; throws `DecodeError` when a tracked event does not match its layout.
 */
export function decodeEvent(ev: RawEvent, ctx: DecodeContext): EmittedEvent | null {
  const emitter = canonicalFelt(ev.from_address);
  if (emitter === null || BigInt(emitter) >= ADDRESS_LIMIT) {
    throw new Error(`event from_address is not a contract address: ${ev.from_address}`);
  }
  const selector = ev.keys[0];
  if (selector === undefined) return null;
  const layouts = layoutsFor(emitter, ctx);
  if (layouts === null) return null;
  const sel = canonicalFelt(selector);
  const variants = sel === null ? undefined : layouts.get(sel);
  if (variants === undefined) return null;

  const keys = ev.keys.length - 1;
  const spec = variants.find((v) => v.keys === keys && v.data === ev.data.length);
  if (spec === undefined) throw shapeError(variants, keys, ev.data.length);
  const k = new FeltCursor(spec.kind, 'keys', ev.keys.slice(1));
  const d = new FeltCursor(spec.kind, 'data', ev.data);
  const decoded = spec.decode(k, d);
  k.end();
  d.end();
  return { ...decoded, emitter };
}
