/**
 * Starknet JSON-RPC client for the methods the poller and its handlers need, with retries.
 *
 * Transport failures (HTTP 408, 425, 429 and 5xx, network errors, timeouts, unparsable
 * bodies) and the few JSON-RPC errors that report provider load are retried forever with
 * capped exponential backoff and jitter, honouring `Retry-After`: a public RPC that is slow or
 * down delays indexing but never makes it skip a block. Any other JSON-RPC error is an answer,
 * not an outage (invalid params, block not found, page too big), so it is thrown at once as
 * `RpcError` for the caller to act on. Results are validated and normalised here, so the
 * poller never sees a malformed felt; view call results are left to the caller's decoder.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeAddress, selectorOf } from '@starkets/chain';

/** JSON-RPC error code for a block the node does not have (yet). */
export const BLOCK_NOT_FOUND = 24;

export interface BlockHeader {
  number: number;
  hash: string;
  parentHash: string;
  /** Unix seconds. */
  timestamp: number;
}

/** An event as `starknet_getEvents` returns it, normalised. */
export interface ChainEvent {
  fromAddress: string;
  keys: readonly string[];
  data: readonly string[];
  blockNumber: number;
  blockHash: string;
  txHash: string;
  /** Index of the transaction within its block. */
  txIndex: number;
  /** Index of the event within its transaction. */
  eventIndex: number;
}

export interface GetEventsRequest {
  fromBlock: number;
  toBlock: number;
  /** Emitters to match; any of them (spec 0.10.1+ accepts a list). */
  addresses: readonly string[];
  chunkSize: number;
  continuationToken?: string;
}

export interface EventsPage {
  events: ChainEvent[];
  /** Null on the last page. */
  continuationToken: string | null;
}

/** A read-only contract call. */
export interface CallRequest {
  contract: string;
  /** Entry point name, such as `name`; sent as its selector. */
  entrypoint: string;
  calldata?: readonly string[];
  /** The state the call reads: the end of this block. */
  blockNumber: number;
}

/** What a transaction says about who sent it and what it called. */
export interface TransactionOrigin {
  /** `sender_address`, or null for kinds without one (L1 handlers). */
  sender: string | null;
  /**
   * The calldata as served, or null when the transaction has none or it is not a list of
   * strings. Never validated here: the trader resolution reads it defensively.
   */
  calldata: readonly string[] | null;
}

export interface Rpc {
  blockNumber(): Promise<number>;
  /** Header of an accepted block, via `starknet_getBlockWithTxHashes`. */
  getBlockHeader(blockNumber: number): Promise<BlockHeader>;
  getEvents(req: GetEventsRequest): Promise<EventsPage>;
  /** The sender and calldata of a transaction, via `starknet_getTransactionByHash`. */
  getTransactionOrigin(txHash: string): Promise<TransactionOrigin>;
  /**
   * The serialised result of a view call, via `starknet_call`. The felts are returned as served;
   * callers decode them with `FeltCursor`, which validates every value it reads.
   */
  call(req: CallRequest): Promise<string[]>;
}

/** A JSON-RPC error answer. Never retried. */
export class RpcError extends Error {
  override readonly name = 'RpcError';
  readonly method: string;
  readonly code: number;
  readonly data: unknown;

  constructor(method: string, code: number, message: string, data: unknown) {
    super(`${method}: JSON-RPC error ${code}: ${message}`);
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

/** An HTTP status that retrying cannot fix (4xx other than 429). */
export class RpcHttpError extends Error {
  override readonly name = 'RpcHttpError';
  readonly method: string;
  readonly status: number;

  constructor(method: string, status: number) {
    super(`${method}: HTTP ${status}`);
    this.method = method;
    this.status = status;
  }
}

/** A successful answer whose result does not have the shape the spec defines. */
export class RpcResponseError extends Error {
  override readonly name = 'RpcResponseError';
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface RpcOptions {
  /** Upper bound of one backoff delay. Default 30 s. */
  maxBackoffMs?: number;
  /** Delay before the first retry, before jitter. Default 250 ms. */
  baseBackoffMs?: number;
  /** Per-request timeout; a timed-out request is retried. Default 30 s. */
  timeoutMs?: number;
  /** Aborts in-flight requests and backoff sleeps. */
  signal?: AbortSignal;
  /** Called before each backoff sleep, for logging. */
  onRetry?: (info: { method: string; attempt: number; delayMs: number; reason: string }) => void;
  fetch?: FetchFn;
  /** Injectable for deterministic tests. Must reject when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Uniform in [0, 1). Injectable for deterministic tests. */
  random?: () => number;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  delay(ms, undefined, signal === undefined ? {} : { signal });

/** A failure worth retrying, with the server's requested wait when it sent one. */
class Transient extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(reason: string, retryAfterMs?: number) {
    super(reason);
    this.retryAfterMs = retryAfterMs;
  }
}

/** Request timeout, too early, rate limited, and every server error. */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** `Retry-After` as milliseconds: delay-seconds or an HTTP date; undefined when absent. */
function retryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

// Some providers answer rate limits and overloads with HTTP 200 and a JSON-RPC error body.
// Those report the provider's state, not an answer about the request, so they are retried:
// -32005 is the de facto "limit exceeded" code (EIP-1474). -32603 "internal error" is retried
// only when its message names a transient condition; otherwise it may be deterministic (a
// node fault on one block), and retrying it forever would hide it. Every other code, such as
// invalid params, block not found or too many keys, is an answer and is thrown.
const LIMIT_EXCEEDED = -32005;
const INTERNAL_ERROR = -32603;
const TRANSIENT_MESSAGE =
  /rate.?limit|too many requests|timed? ?out|temporar|unavailable|overload|busy|try again/i;

function retryableRpcError(code: number, message: string): boolean {
  return code === LIMIT_EXCEEDED || (code === INTERNAL_ERROR && TRANSIENT_MESSAGE.test(message));
}

export function createRpc(url: string, opts: RpcOptions = {}): Rpc {
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  const baseBackoffMs = opts.baseBackoffMs ?? 250;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const doFetch: FetchFn = opts.fetch ?? ((u, init) => fetch(u, init));
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  const { signal, onRetry } = opts;
  let nextId = 1;

  async function attempt(method: string, params: unknown): Promise<unknown> {
    const id = nextId++;
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    let body: string;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      });
      body = await res.text();
    } catch (e) {
      signal?.throwIfAborted();
      throw new Transient(e instanceof Error ? e.message : String(e));
    }
    if (retryableStatus(res.status)) {
      throw new Transient(`HTTP ${res.status}`, retryAfterMs(res.headers.get('retry-after')));
    }
    if (!res.ok) throw new RpcHttpError(method, res.status);
    let msg: unknown;
    try {
      msg = JSON.parse(body);
    } catch {
      throw new Transient('response body is not JSON');
    }
    const m = record(msg, 'response');
    if (m.error !== undefined) {
      const err = record(m.error, 'error');
      const code = typeof err.code === 'number' ? err.code : Number.NaN;
      const message = String(err.message ?? '');
      if (retryableRpcError(code, message)) {
        throw new Transient(`JSON-RPC error ${code}: ${message}`);
      }
      throw new RpcError(method, code, message, err.data);
    }
    if (!('result' in m)) throw new RpcResponseError(`${method}: response has no result`);
    return m.result;
  }

  async function call(method: string, params: unknown): Promise<unknown> {
    for (let n = 0; ; n++) {
      signal?.throwIfAborted();
      try {
        return await attempt(method, params);
      } catch (e) {
        if (!(e instanceof Transient)) throw e;
        // Equal jitter: at least half the exponential step, so delays still grow. A server's
        // Retry-After is a floor, within the same cap.
        const step = Math.min(maxBackoffMs, baseBackoffMs * 2 ** n);
        const jittered = Math.round(step / 2 + (random() * step) / 2);
        const delayMs = Math.min(maxBackoffMs, Math.max(jittered, e.retryAfterMs ?? 0));
        onRetry?.({ method, attempt: n + 1, delayMs, reason: e.message });
        await sleep(delayMs, signal);
      }
    }
  }

  return {
    async blockNumber() {
      return uint(await call('starknet_blockNumber', []), 'block number');
    },

    async getBlockHeader(blockNumber) {
      const r = record(
        await call('starknet_getBlockWithTxHashes', { block_id: { block_number: blockNumber } }),
        'block',
      );
      const header: BlockHeader = {
        number: uint(r.block_number, 'block_number'),
        hash: feltOf(r.block_hash, 'block_hash'),
        parentHash: feltOf(r.parent_hash, 'parent_hash'),
        timestamp: uint(r.timestamp, 'timestamp'),
      };
      if (header.number !== blockNumber) {
        throw new RpcResponseError(`asked for block ${blockNumber}, got ${header.number}`);
      }
      return header;
    },

    async getEvents(req) {
      const filter = {
        from_block: { block_number: req.fromBlock },
        to_block: { block_number: req.toBlock },
        address: req.addresses,
        chunk_size: req.chunkSize,
        ...(req.continuationToken === undefined
          ? {}
          : { continuation_token: req.continuationToken }),
      };
      const r = record(await call('starknet_getEvents', { filter }), 'events chunk');
      if (!Array.isArray(r.events)) throw new RpcResponseError('events chunk has no events');
      const token = r.continuation_token;
      if (token !== undefined && token !== null && typeof token !== 'string') {
        throw new RpcResponseError('continuation_token is not a string');
      }
      return {
        events: r.events.map(chainEvent),
        continuationToken: typeof token === 'string' && token !== '' ? token : null,
      };
    },

    async getTransactionOrigin(txHash) {
      const r = record(
        await call('starknet_getTransactionByHash', { transaction_hash: txHash }),
        'transaction',
      );
      const { calldata } = r;
      return {
        sender: r.sender_address === undefined ? null : feltOf(r.sender_address, 'sender_address'),
        calldata:
          Array.isArray(calldata) && calldata.every((f) => typeof f === 'string')
            ? (calldata as string[])
            : null,
      };
    },

    async call(req) {
      const result = await call('starknet_call', {
        request: {
          contract_address: normalizeAddress(req.contract),
          entry_point_selector: selectorOf(req.entrypoint),
          calldata: req.calldata ?? [],
        },
        block_id: { block_number: req.blockNumber },
      });
      return feltList(result, `${req.entrypoint} result`);
    },
  };
}

function record(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new RpcResponseError(`${what} is not an object`);
  }
  return v as Record<string, unknown>;
}

function uint(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new RpcResponseError(`${what} is not a non-negative integer: ${String(v)}`);
  }
  return v;
}

function feltOf(v: unknown, what: string): string {
  try {
    return normalizeAddress(String(v));
  } catch {
    throw new RpcResponseError(`${what} is not a felt: ${String(v)}`);
  }
}

function feltList(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || v.some((f) => typeof f !== 'string')) {
    throw new RpcResponseError(`${what} is not a list of felts`);
  }
  return v as string[];
}

function chainEvent(v: unknown): ChainEvent {
  const e = record(v, 'event');
  return {
    fromAddress: feltOf(e.from_address, 'from_address'),
    // Keys and data stay as served; the decoders validate every felt they read.
    keys: feltList(e.keys, 'keys'),
    data: feltList(e.data, 'data'),
    // Only accepted blocks are requested, so every event carries its block.
    blockNumber: uint(e.block_number, 'block_number'),
    blockHash: feltOf(e.block_hash, 'block_hash'),
    txHash: feltOf(e.transaction_hash, 'transaction_hash'),
    txIndex: uint(e.transaction_index, 'transaction_index'),
    eventIndex: uint(e.event_index, 'event_index'),
  };
}
