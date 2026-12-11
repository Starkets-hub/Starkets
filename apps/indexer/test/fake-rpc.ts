/**
 * An in-memory Starknet chain behind a fake `fetch` that speaks the JSON-RPC 0.10 subset the
 * indexer uses. Tests append blocks, fork the chain and inject transport failures, then drive
 * the real `createRpc` client against it, so no test touches the network.
 */
import { readFileSync } from 'node:fs';
import { type Network, normalizeAddress, SELECTORS, selectorOf } from '@starkets/chain';

export interface FakeEvent {
  from_address: string;
  keys: string[];
  data: string[];
}

export interface FakeTx {
  hash: string;
  /** `sender_address` of an INVOKE; null serves the transaction as an L1 handler. */
  sender: string | null;
  /** The calldata served with the transaction; absent when undefined. */
  calldata?: string[];
  events: FakeEvent[];
}

export interface FakeBlock {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
  txs: FakeTx[];
}

export interface TxInput {
  events: FakeEvent[];
  sender?: string | null;
  calldata?: string[];
  hash?: string;
}

/**
 * A failure served instead of the next request: an HTTP status (optionally with a
 * `Retry-After` header value), a network error, or a JSON-RPC error answered with HTTP 200.
 */
export type HttpFailure =
  | { status: number; retryAfter?: string }
  | { network: true }
  | { rpcError: { code: number; message: string } };

/** Answers a `starknet_call`: the result felts for `calldata` at `blockNumber`. */
export type CallAnswer = (calldata: readonly string[], blockNumber: number) => string[];

/** JSON-RPC error code of a failed or unknown contract call. */
export const CONTRACT_ERROR = 40;

/** Largest `chunk_size` the fake accepts, like a provider's page limit. */
export const FAKE_MAX_CHUNK = 1024;

const BLOCK_TIME = 6;
const DEFAULT_SENDER = felt(0x5e4d);

/** A normalised felt: `0x` plus 64 lowercase hex digits. */
export function felt(n: number | bigint): string {
  return `0x${BigInt(n).toString(16).padStart(64, '0')}`;
}

class JsonRpcFailure extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

type Params = Record<string, unknown>;

function blockNumberParam(id: unknown): number {
  const n = (id as { block_number?: unknown } | undefined)?.block_number;
  if (typeof n !== 'number') throw new JsonRpcFailure(-32602, 'Invalid params');
  return n;
}

export class FakeChain {
  readonly #blocks: FakeBlock[] = [];
  readonly #first: number;
  readonly #failures: HttpFailure[] = [];
  readonly #hooks = new Map<string, () => void>();
  /** View answers by `contract:selector`. */
  readonly #views = new Map<string, CallAnswer>();
  #generation = 0;
  #headLead = 0;
  /** JSON-RPC requests served, by method. */
  readonly calls = new Map<string, number>();
  /** Every `starknet_getEvents` filter served, in order. */
  readonly eventFilters: Params[] = [];

  /** Starts the chain with one empty block numbered `first`. */
  constructor(first: number) {
    this.#first = first;
    this.#push([]);
  }

  get head(): number {
    return this.#first + this.#blocks.length - 1;
  }

  block(n: number): FakeBlock {
    const b = this.#blocks[n - this.#first];
    if (b === undefined) throw new Error(`fake chain has no block ${n}`);
    return b;
  }

  /** Appends a block holding `txs`, in order. */
  addBlock(...txs: TxInput[]): FakeBlock {
    return this.#push(txs);
  }

  /** Appends `count` empty blocks. */
  addEmptyBlocks(count: number): void {
    for (let i = 0; i < count; i++) this.#push([]);
  }

  /** Drops every block above `at`; blocks appended afterwards get hashes never seen before. */
  fork(at: number): void {
    if (at < this.#first || at > this.head) throw new Error(`cannot fork at ${at}`);
    this.#blocks.length = at - this.#first + 1;
    this.#generation++;
  }

  /** Serves `failure` instead of the next `times` requests. */
  fail(failure: HttpFailure, times = 1): void {
    for (let i = 0; i < times; i++) this.#failures.push(failure);
  }

  /**
   * Runs `hook` once, right after the next `method` request is answered, to change the chain
   * between two requests of the same poll.
   */
  afterNext(method: string, hook: () => void): void {
    this.#hooks.set(method, hook);
  }

  /**
   * Serves `starknet_call` of `entrypoint` on `contract`. Any other call, and an answer that
   * throws, is a contract error.
   */
  onCall(contract: string, entrypoint: string, answer: CallAnswer): void {
    this.#views.set(`${normalizeAddress(contract)}:${selectorOf(entrypoint)}`, answer);
  }

  /** Makes `starknet_blockNumber` report `lead` blocks this node does not have yet. */
  reportHeadAhead(lead: number): void {
    this.#headLead = lead;
  }

  /** Every event in chain order, with its position. */
  *events(): Generator<{ block: FakeBlock; txIndex: number; eventIndex: number; tx: FakeTx }> {
    for (const block of this.#blocks) {
      for (const [txIndex, tx] of block.txs.entries()) {
        for (const eventIndex of tx.events.keys()) yield { block, txIndex, eventIndex, tx };
      }
    }
  }

  readonly fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const failure = this.#failures.shift();
    if (failure !== undefined) {
      if ('network' in failure) throw new TypeError('fetch failed');
      if ('status' in failure) {
        const headers: Record<string, string> =
          failure.retryAfter === undefined ? {} : { 'retry-after': failure.retryAfter };
        return new Response('unavailable', { status: failure.status, headers });
      }
    }
    const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown };
    this.calls.set(req.method, (this.calls.get(req.method) ?? 0) + 1);
    if (failure !== undefined && 'rpcError' in failure) {
      return Response.json({ jsonrpc: '2.0', id: req.id, error: failure.rpcError });
    }
    let response: Response;
    try {
      const result = this.#dispatch(req.method, req.params);
      response = Response.json({ jsonrpc: '2.0', id: req.id, result });
    } catch (e) {
      if (!(e instanceof JsonRpcFailure)) throw e;
      response = Response.json({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: e.code, message: e.message },
      });
    }
    const hook = this.#hooks.get(req.method);
    if (hook !== undefined) {
      this.#hooks.delete(req.method);
      hook();
    }
    return response;
  };

  #push(inputs: TxInput[]): FakeBlock {
    const number = this.#first + this.#blocks.length;
    const parent = this.#blocks.at(-1);
    const tag = (BigInt(this.#generation) << 32n) | BigInt(number);
    const block: FakeBlock = {
      number,
      hash: felt((0xb10cn << 200n) | tag),
      parentHash: parent?.hash ?? felt(0),
      timestamp: 1_765_000_000 + (number - this.#first) * BLOCK_TIME,
      txs: inputs.map((t, i) => ({
        hash: t.hash ?? felt((0x7a5n << 200n) | (tag << 16n) | BigInt(i)),
        sender: t.sender === undefined ? DEFAULT_SENDER : t.sender,
        ...(t.calldata === undefined ? {} : { calldata: t.calldata }),
        events: t.events,
      })),
    };
    this.#blocks.push(block);
    return block;
  }

  #dispatch(method: string, params: unknown): unknown {
    const p = (params ?? {}) as Params;
    switch (method) {
      case 'starknet_blockNumber':
        return this.head + this.#headLead;
      case 'starknet_getBlockWithTxHashes': {
        const n = blockNumberParam(p.block_id);
        const b = this.#blocks[n - this.#first];
        if (b === undefined) throw new JsonRpcFailure(24, 'Block not found');
        return {
          status: 'ACCEPTED_ON_L2',
          block_hash: b.hash,
          parent_hash: b.parentHash,
          block_number: b.number,
          timestamp: b.timestamp,
          transactions: b.txs.map((t) => t.hash),
        };
      }
      case 'starknet_getTransactionByHash': {
        const hash = normalizeAddress(String(p.transaction_hash));
        for (const b of this.#blocks) {
          const tx = b.txs.find((t) => t.hash === hash);
          if (tx === undefined) continue;
          const calldata = tx.calldata === undefined ? {} : { calldata: tx.calldata };
          return tx.sender === null
            ? { type: 'L1_HANDLER', version: '0x0', transaction_hash: tx.hash, ...calldata }
            : {
                type: 'INVOKE',
                version: '0x3',
                transaction_hash: tx.hash,
                sender_address: tx.sender,
                ...calldata,
              };
        }
        throw new JsonRpcFailure(29, 'Transaction hash not found');
      }
      case 'starknet_getEvents':
        return this.#getEvents(p.filter as Params | undefined);
      case 'starknet_call':
        return this.#call(p);
      default:
        throw new JsonRpcFailure(-32601, 'Method not found');
    }
  }

  #call(p: Params): unknown {
    const req = p.request as
      | { contract_address?: unknown; entry_point_selector?: unknown; calldata?: unknown }
      | undefined;
    const blockNumber = blockNumberParam(p.block_id);
    if (req === undefined || !Array.isArray(req.calldata)) {
      throw new JsonRpcFailure(-32602, 'Invalid params');
    }
    if (blockNumber > this.head) throw new JsonRpcFailure(24, 'Block not found');
    const key = `${normalizeAddress(String(req.contract_address))}:${normalizeAddress(
      String(req.entry_point_selector),
    )}`;
    const answer = this.#views.get(key);
    if (answer === undefined) throw new JsonRpcFailure(CONTRACT_ERROR, 'Contract error');
    try {
      return answer(req.calldata.map(String), blockNumber);
    } catch {
      // A view that panics on chain answers a contract error too.
      throw new JsonRpcFailure(CONTRACT_ERROR, 'Contract error');
    }
  }

  #getEvents(filter: Params | undefined): unknown {
    if (filter === undefined) throw new JsonRpcFailure(-32602, 'Invalid params');
    this.eventFilters.push(filter);
    const from = blockNumberParam(filter.from_block);
    const to = blockNumberParam(filter.to_block);
    const chunk = filter.chunk_size;
    if (typeof chunk !== 'number' || chunk < 1) throw new JsonRpcFailure(-32602, 'Invalid params');
    if (chunk > FAKE_MAX_CHUNK) throw new JsonRpcFailure(31, 'Requested page size is too big');
    if (to > this.head) throw new JsonRpcFailure(24, 'Block not found');
    const raw = filter.address;
    const list = Array.isArray(raw) ? raw : raw === undefined ? null : [raw];
    const addresses = list === null ? null : new Set(list.map((a) => normalizeAddress(String(a))));

    const matches = [];
    for (const { block, txIndex, eventIndex, tx } of this.events()) {
      if (block.number < from || block.number > to) continue;
      const ev = tx.events[eventIndex] as FakeEvent;
      if (addresses !== null && !addresses.has(normalizeAddress(ev.from_address))) continue;
      matches.push({
        from_address: ev.from_address,
        keys: ev.keys,
        data: ev.data,
        block_number: block.number,
        block_hash: block.hash,
        transaction_hash: tx.hash,
        transaction_index: txIndex,
        event_index: eventIndex,
      });
    }
    const start =
      typeof filter.continuation_token === 'string' ? Number(filter.continuation_token) : 0;
    const end = start + chunk;
    return {
      events: matches.slice(start, end),
      ...(end < matches.length ? { continuation_token: String(end) } : {}),
    };
  }
}

// ---------------------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------------------

/** u256 as `low`, `high`. */
function u256(v: bigint): string[] {
  return [felt(v & (2n ** 128n - 1n)), felt(v >> 128n)];
}

/** LaunchToken ERC20 `Transfer`. */
export function transferEvent(token: string, from: string, to: string, value: bigint): FakeEvent {
  return { from_address: token, keys: [SELECTORS.Transfer, from, to], data: u256(value) };
}

/** Launcher `TokenLaunched` with fixed, valid launch parameters. */
export function tokenLaunchedEvent(network: Network, token: string, creator: string): FakeEvent {
  const strk = network.quotes[0]?.address ?? felt(0);
  return {
    from_address: network.launcher,
    keys: [SELECTORS.TokenLaunched, token, creator],
    data: [
      strk,
      felt(100), // tax_bps
      felt(5000), // creator_wallet_bps
      felt(600), // guard_seconds
      felt(7), // position_id
      felt(887000), // initial_tick mag
      felt(1), // initial_tick sign (negative)
      felt(1), // meme_is_token0
      ...u256(0n), // dev_buy_out
      felt(0), // via_agent
    ],
  };
}

/** Ekubo Core `Swapped` in the pool of `token` against `quote`. */
export function ekuboSwapEvent(network: Network, token: string, quote: string): FakeEvent {
  const [token0, token1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
  return {
    from_address: network.ekubo.core,
    keys: [SELECTORS.Swapped],
    data: [
      network.ekubo.router, // locker
      token0,
      token1,
      felt(0x1000), // fee
      felt(1000), // tick_spacing
      network.launcher, // extension
      felt(10n ** 18n), // amount mag
      felt(0), // amount sign
      felt(1), // is_token1
      ...u256(0n), // sqrt_ratio_limit
      felt(0), // skip_ahead
      felt(10n ** 18n), // delta.amount0 mag
      felt(0),
      felt(5n * 10n ** 17n), // delta.amount1 mag
      felt(1),
      ...u256(2n ** 128n), // sqrt_ratio_after
      felt(0), // tick_after mag
      felt(0),
      felt(10n ** 20n), // liquidity_after
    ],
  };
}

export const FIXTURE_NAMES = ['launch', 'buy', 'sell', 'collect', 'claim'] as const;
export type FixtureName = (typeof FIXTURE_NAMES)[number];

interface Fixture {
  txHash: string;
  receipt: { events: FakeEvent[] };
  transaction: { sender_address: string; calldata: string[] };
}

/**
 * The Sepolia smoke-launch transaction `name` from the chain package's captured receipts,
 * keeping its hash, sender, calldata and events.
 */
export function fixtureTx(name: FixtureName): TxInput {
  const url = new URL(
    `../../../packages/chain/test/fixtures/sepolia/${name}.json`,
    import.meta.url,
  );
  const fx = JSON.parse(readFileSync(url, 'utf8')) as Fixture;
  return {
    hash: normalizeAddress(fx.txHash),
    sender: normalizeAddress(fx.transaction.sender_address),
    calldata: fx.transaction.calldata,
    events: fx.receipt.events,
  };
}

/** The LaunchToken the Sepolia smoke launch created. */
export const SMOKE_TOKEN = '0x074d3c3a5dee5d336313fdbaa055091fec5bd76374818d68187c551276d0f3d4';
