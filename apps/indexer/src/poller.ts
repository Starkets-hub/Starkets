/**
 * The event poller: reads ranges of blocks with `starknet_getEvents`, decodes them and hands
 * every event to the handlers inside one database transaction per range, which also advances
 * the cursor. A crash mid-range therefore leaves no trace, and a restart replays the range from
 * the committed cursor: every event is handled exactly once.
 *
 * Before each range the stored hash of the cursor block is compared with the chain. On a
 * mismatch the poller walks back to the fork (see `reorg.ts`), deletes everything above it,
 * lets each handler rebuild its derived state, and resumes from the fork.
 *
 * All network I/O (headers, events, swap transactions, handlers' `prepare` reads) happens
 * before the transaction opens, so a slow RPC never holds database locks.
 */
import { setTimeout as delay } from 'node:timers/promises';
import {
  type DecodedKind,
  decodeEvent,
  type EmittedEvent,
  type Network,
  normalizeAddress,
} from '@starkets/chain';
import { blocks, type Db, type DbTx, indexerState, tokens } from '@starkets/db';
import { lt, sql } from 'drizzle-orm';
import {
  CursorConflictError,
  claimCursor,
  type IndexedCursor,
  readIndexedCursor,
} from './cursor.ts';
import { Lru } from './lru.ts';
import { deleteAbove, findFork, REORG_WINDOW } from './reorg.ts';
import {
  BLOCK_NOT_FOUND,
  type BlockHeader,
  type ChainEvent,
  type Rpc,
  RpcError,
  RpcResponseError,
} from './rpc.ts';
import { type SwapOrigin, swapOrigin, traderOf } from './trader.ts';

/**
 * Kinds whose trader is read from the transaction (see `trader.ts`), fetched before the range
 * commits. TradeRouterSwapped carries its trader in the event, so it needs no lookup.
 */
export const SENDER_KINDS: ReadonlySet<DecodedKind> = new Set<DecodedKind>(['EkuboSwapped']);

/**
 * Postgres channel that announces each committed range or rollback: the chain channel. The
 * indexer notifies on two channels, and only this one carries blocks. Invariant the API's live
 * stream relies on: this poller is the only sender on it, and the blocks it announces only rise,
 * except on a rollback, whose block is the fork; each is the block the cursor stands at once the
 * transaction commits, which the stream's listen watchdog compares with the cursor. The stream
 * reads a block at or below the last one it heard as a rollback; a second sender would break
 * that. Moderation decisions (the moderation CLI) and metadata writes (the metadata worker)
 * therefore go to their own channel, `MODERATION_CHANNEL` in `@starkets/db`, whose payload has
 * no block.
 */
export const NOTIFY_CHANNEL = 'starkets_events';

/**
 * Largest NOTIFY payload sent with a token list. Postgres rejects payloads of 8000 bytes or
 * more; above this size the payload says "many tokens, refetch" instead (see `notifyPayload`).
 */
export const NOTIFY_SAFE_BYTES = 7000;

/** Swap transaction origins cached across ranges; a hash always names the same transaction. */
export const SENDER_CACHE_SIZE = 10_000;

/** Stored block hashes kept below the cursor; the walk-back needs `REORG_WINDOW` of them. */
export const BLOCK_RETENTION = 128;

/**
 * Emitters per `starknet_getEvents` filter. Spec 0.10.1+ accepts a list of addresses (the
 * Sepolia dRPC endpoint serves 0.10.3 and was checked with 301). Each batch is one paginated
 * stream, so a range costs at least ceil(addresses / 256) requests: about one extra request
 * per range for every 256 launched tokens.
 */
export const MAX_ADDRESSES_PER_FILTER = 256;

/** Where an event sits on the chain. */
export interface EventMeta {
  blockNumber: number;
  blockHash: string;
  /** Block timestamp, unix seconds. */
  blockTimestamp: number;
  txHash: string;
  /** Index of the transaction within its block. */
  txIndex: number;
  /** Index of the event within its transaction (the raw tables' key with `txHash`). */
  eventIndex: number;
  /**
   * The trader of a `SENDER_KINDS` event in a pool of a launch token or an enrolled stock: the
   * trader of the TradeRouter `Swapped` that routed it; else the transaction's sender, or the
   * user's account when a relayer sent it as an outside execution (`traderOf` in `trader.ts`).
   * Null for every other event, and for unrouted swaps in transactions without a sender.
   */
  trader: string | null;
}

/** A decoded event of a range and where it sits on the chain. */
export interface RangeEvent {
  ev: EmittedEvent;
  meta: EventMeta;
}

/** The blocks of one range, both ends included. */
export interface BlockRange {
  from: number;
  to: number;
}

/**
 * A consumer of decoded events. Every handler sees every decoded event of a range, in chain
 * order, and ignores the kinds it does not own.
 */
export interface Handler {
  /** Contract addresses whose events this handler needs fetched. Launch tokens are implicit. */
  addresses(): string[];
  /**
   * Called once per range, before `handle` and outside the transaction, with every event the
   * range will hand to `handle`. The only place a handler may do network I/O: it reads what it
   * needs (view calls at a block of the range) into per-range state that `handle` consumes.
   * It runs before the range end is re-read, so a reorg during it still voids the range. A
   * range that is retried is prepared again.
   */
  prepare?(events: readonly RangeEvent[], rpc: Rpc, range: BlockRange): Promise<void>;
  /**
   * Applies one event inside the range's transaction. Throwing aborts the whole range, which
   * is retried from the same cursor, so writes need no idempotency of their own.
   */
  handle(tx: DbTx, ev: EmittedEvent, meta: EventMeta): Promise<void>;
  /**
   * Called before a rollback to `fork` (the last block kept), outside its transaction: the only
   * place a handler may do network I/O for a rollback. It reads what `rebuild` needs to restore
   * state that is read from the chain rather than derived (a view call at `fork`). `db` is read
   * only, to decide whether anything needs reading; a rollback that is retried is prepared
   * again.
   */
  prepareRollback?(db: Db, rpc: Rpc, fork: number): Promise<void>;
  /**
   * Called after a reorg, inside the rollback transaction, once raw rows, `tokens` rows and
   * block hashes above `fromBlock` (the fork block, the last one kept) are deleted. Must
   * rebuild every derived row so it reflects exactly the raw rows at or below `fromBlock`.
   */
  rebuild(tx: DbTx, fromBlock: number): Promise<void>;
}

export interface PollerOptions {
  rpc: Rpc;
  db: Db;
  network: Network;
  handlers: readonly Handler[];
  /** `chunk_size` of each `starknet_getEvents` page. Default 1000. */
  chunkSize?: number;
  /** Most blocks per range. Default 2000. */
  maxRange?: number;
  maxAddressesPerFilter?: number;
  /** Unix seconds, for `indexer_state.updated_at`. */
  now?: () => number;
}

export interface RunPollerOptions extends PollerOptions {
  /** Pause after an idle or lagging poll. Default 1000 ms. */
  pollMs?: number;
  /**
   * Stops the loop. Pass the same signal to `createRpc`, so an abort also cuts short an
   * in-flight request or retry backoff inside a step; the step then rejects with the abort
   * reason, its transaction never opens or rolls back, and `runPoller` resolves. A step that
   * fails for any other reason rejects `runPoller`, even when the signal aborted meanwhile
   * (see `isAbortOf`).
   */
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Called with the result of every completed step, before any pause: for logs and stall checks. */
  onStep?: (result: StepResult) => void;
}

export type StepResult =
  /** Blocks `from`..`to` committed; `events` decoded events handled. */
  | { kind: 'range'; from: number; to: number; events: number }
  /** Nothing new up to `head`; head and update time recorded. */
  | { kind: 'idle'; head: number }
  /**
   * The node cannot yet serve a consistent view up to `head` (a load-balanced node behind
   * the reported head, or blocks that changed while being read). Nothing was written.
   */
  | { kind: 'behind'; head: number }
  /** Rolled back to `fork`, the last block kept. */
  | { kind: 'reorg'; fork: number };

export interface Poller {
  /** Runs one poll: an idle check, a range, or a rollback. */
  step(): Promise<StepResult>;
}

/**
 * The NOTIFY payload `{"block":n,"tokens":[...]}`: the committed block and the launch tokens
 * whose data changed, sorted. `tokens: null` means "many or unknown, refetch": sent after a
 * rollback, and whenever the list would push the payload past `NOTIFY_SAFE_BYTES`.
 */
export function notifyPayload(block: number, touched: Iterable<string> | null): string {
  if (touched !== null) {
    const payload = JSON.stringify({ block, tokens: [...new Set(touched)].sort() });
    if (Buffer.byteLength(payload) <= NOTIFY_SAFE_BYTES) return payload;
  }
  return JSON.stringify({ block, tokens: null });
}

/**
 * Whether the poller resolves the transaction sender for `ev`: a `SENDER_KINDS` event in a
 * pool of a launch token or an enrolled stock. Ekubo Core emits swaps for every pool on the
 * network, so an unfiltered lookup would cost one request per swap transaction anywhere.
 */
function needsSender(
  ev: EmittedEvent,
  launchTokens: ReadonlySet<string>,
  stocks: ReadonlySet<string>,
): boolean {
  return (
    SENDER_KINDS.has(ev.kind) && eventTokens(ev).some((t) => launchTokens.has(t) || stocks.has(t))
  );
}

/** Token addresses an event concerns; callers keep the launch tokens among them. */
function eventTokens(ev: EmittedEvent): string[] {
  switch (ev.kind) {
    case 'Transfer':
      return [ev.emitter];
    case 'Notified':
      return [ev.meme];
    case 'TradeRouterSwapped':
      return [ev.tokenIn, ev.tokenOut];
    case 'BuybackBurned':
      return [ev.token, ev.tokenIn];
    case 'PoolInitialized':
    case 'PositionUpdated':
    case 'EkuboSwapped':
      return [ev.poolKey.token0, ev.poolKey.token1];
    default:
      return 'token' in ev ? [ev.token] : [];
  }
}

function byChainPosition(a: ChainEvent, b: ChainEvent): number {
  return a.blockNumber - b.blockNumber || a.txIndex - b.txIndex || a.eventIndex - b.eventIndex;
}

/** `events` in chain order with each chain position once, so no event is handled twice. */
function uniqueByPosition(events: readonly ChainEvent[]): ChainEvent[] {
  const sorted = [...events].sort(byChainPosition);
  return sorted.filter((e, i) => i === 0 || byChainPosition(sorted[i - 1] as ChainEvent, e) !== 0);
}

interface Decoded {
  ev: EmittedEvent;
  raw: ChainEvent;
}

/**
 * Each transaction's TradeRouter `Swapped` events, in chain order: for `routerTraderAfter`.
 */
function routerSwapsByTx(decoded: readonly Decoded[]): Map<string, Decoded[]> {
  const byTx = new Map<string, Decoded[]>();
  for (const d of decoded) {
    if (d.ev.kind !== 'TradeRouterSwapped') continue;
    const list = byTx.get(d.raw.txHash);
    if (list === undefined) byTx.set(d.raw.txHash, [d]);
    else list.push(d);
  }
  return byTx;
}

/**
 * The `trader` of the first TradeRouter `Swapped` after `swap` in its transaction, or null.
 * The TradeRouter emits it after the Ekubo swaps it routes, and both are always in the same
 * range, since a range holds whole blocks.
 */
function routerTraderAfter(byTx: Map<string, Decoded[]>, swap: ChainEvent): string | null {
  for (const { ev, raw } of byTx.get(swap.txHash) ?? []) {
    if (ev.kind === 'TradeRouterSwapped' && raw.eventIndex > swap.eventIndex) return ev.trader;
  }
  return null;
}

/** Thrown inside a step when the node's view is inconsistent; the step reports `behind`. */
class NodeBehind extends Error {}

export function createPoller(opts: PollerOptions): Poller {
  const { rpc, db, network, handlers } = opts;
  const chunkSize = opts.chunkSize ?? 1000;
  const maxRange = opts.maxRange ?? 2000;
  const maxAddresses = opts.maxAddressesPerFilter ?? MAX_ADDRESSES_PER_FILTER;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const origins = new Lru<string, SwapOrigin>(SENDER_CACHE_SIZE);
  const stocks: ReadonlySet<string> = new Set(network.stocks.map((s) => s.address));
  // Launch tokens committed so far; the `tokens` table is the durable copy.
  let launchTokens: Set<string> | null = null;

  async function loadLaunchTokens(): Promise<Set<string>> {
    const rows = await db.select({ address: tokens.address }).from(tokens);
    launchTokens = new Set(rows.map((r) => r.address));
    return launchTokens;
  }

  /** Records the head on an idle poll, so the API can show lag while nothing commits. */
  async function writeHead(head: number) {
    const fields = { headBlock: head, updatedAt: now() };
    await db
      .insert(indexerState)
      .values({
        network: network.name,
        cursorBlock: network.deploymentBlock - 1,
        cursorHash: null,
        ...fields,
      })
      .onConflictDoUpdate({ target: indexerState.network, set: fields });
  }

  async function notify(tx: DbTx, payload: string) {
    // Delivered on commit only, so listeners never hear of a range that rolled back.
    await tx.execute(sql`select pg_notify(${NOTIFY_CHANNEL}, ${payload})`);
  }

  /** Every event from `addresses` in [from, to], in chain order. */
  async function fetchEvents(from: number, to: number, addresses: readonly string[]) {
    const out: ChainEvent[] = [];
    for (let i = 0; i < addresses.length; i += maxAddresses) {
      const batch = addresses.slice(i, i + maxAddresses);
      let token: string | null = null;
      do {
        const page = await rpc.getEvents({
          fromBlock: from,
          toBlock: to,
          addresses: batch,
          chunkSize,
          ...(token === null ? {} : { continuationToken: token }),
        });
        out.push(...page.events);
        token = page.continuationToken;
      } while (token !== null);
    }
    for (const e of out) {
      if (e.blockNumber < from || e.blockNumber > to) {
        throw new RpcResponseError(`event from block ${e.blockNumber} outside [${from}, ${to}]`);
      }
    }
    // Batches are separate streams; the merged order comes from the chain positions alone.
    return out.sort(byChainPosition);
  }

  function decodeAll(events: readonly ChainEvent[], known: ReadonlySet<string>): Decoded[] {
    const ctx = { network, isLaunchToken: (a: string) => known.has(a) };
    const out: Decoded[] = [];
    for (const raw of events) {
      const ev = decodeEvent(
        { from_address: raw.fromAddress, keys: raw.keys, data: raw.data },
        ctx,
      );
      if (ev !== null) out.push({ ev, raw });
    }
    return out;
  }

  async function rollBack(cursor: IndexedCursor, head: number): Promise<StepResult> {
    const fork = await findFork(db, rpc, cursor.block);
    for (const h of handlers) await h.prepareRollback?.(db, rpc, fork.number);
    await db.transaction(async (tx) => {
      // First, so a rival writer's rollback or range never interleaves with this one.
      await claimCursor(tx, network, cursor, {
        block: fork.number,
        hash: fork.hash,
        head,
        updatedAt: now(),
      });
      await deleteAbove(tx, fork.number);
      for (const h of handlers) await h.rebuild(tx, fork.number);
      await notify(tx, notifyPayload(fork.number, null));
    });
    await loadLaunchTokens();
    return { kind: 'reorg', fork: fork.number };
  }

  async function indexRange(
    read: IndexedCursor,
    head: number,
    known: Set<string>,
  ): Promise<StepResult> {
    const { block: cursor, hash: cursorHash } = read;
    const from = cursor + 1;
    const to = Math.min(head, cursor + maxRange);
    const headers = new Map<number, Promise<BlockHeader>>();
    const header = (n: number): Promise<BlockHeader> => {
      let h = headers.get(n);
      if (h === undefined) {
        h = rpc.getBlockHeader(n);
        headers.set(n, h);
      }
      return h;
    };

    // `to` is read first and read again, un-memoized, just before the commit. Every header,
    // event and cursor check in between belongs to the chain ending in `toHeader` only if that
    // second read still matches: a reorg at or below `to` in between changes `to`'s hash.
    const toHeader = await header(to);
    if (cursorHash !== null && (await header(cursor)).hash !== cursorHash) {
      return rollBack(read, head);
    }

    const handlerAddresses = handlers.flatMap((h) => h.addresses().map(normalizeAddress));
    const filter = [...new Set([...handlerAddresses, ...known])].sort();
    let events = await fetchEvents(from, to, filter);
    let decoded = decodeAll(events, known);

    // A token's first events precede its TokenLaunched in the launch transaction, so a range
    // with a launch is re-read for the new tokens from the earliest launch block.
    const launched = new Map<string, number>();
    for (const { ev, raw } of decoded) {
      if (ev.kind === 'TokenLaunched' && !known.has(ev.token) && !launched.has(ev.token)) {
        launched.set(ev.token, raw.blockNumber);
      }
    }
    const withLaunched = new Set([...known, ...launched.keys()]);
    if (launched.size > 0) {
      const firstLaunch = Math.min(...launched.values());
      const extra = await fetchEvents(firstLaunch, to, [...launched.keys()].sort());
      events = uniqueByPosition([...events, ...extra]);
      decoded = decodeAll(events, withLaunched);
    }

    // Hashes to keep: blocks with events give each event its timestamp; `to` becomes the
    // cursor; blocks within the reorg window of the head keep the walk-back contiguous.
    const keep = new Set<number>([to]);
    for (const { raw } of decoded) keep.add(raw.blockNumber);
    for (let n = Math.max(from, head - REORG_WINDOW); n <= to; n++) keep.add(n);
    const stored: BlockHeader[] = [];
    for (const n of [...keep].sort((a, b) => a - b)) stored.push(await header(n));
    const byNumber = new Map(stored.map((h) => [h.number, h]));
    for (const { raw } of decoded) {
      if (byNumber.get(raw.blockNumber)?.hash !== raw.blockHash) {
        throw new NodeBehind(`block ${raw.blockNumber} changed while the range was read`);
      }
    }

    // A swap the TradeRouter routed is named by the router's event; the transaction is read
    // only for the others. Held per range too, so a range with more swap transactions than the
    // cache still has every origin at commit time.
    const routerSwaps = routerSwapsByTx(decoded);
    const rangeOrigins = new Map<string, SwapOrigin>();
    for (const { ev, raw } of decoded) {
      if (!needsSender(ev, withLaunched, stocks) || rangeOrigins.has(raw.txHash)) continue;
      if (routerTraderAfter(routerSwaps, raw) !== null) continue;
      let origin = origins.get(raw.txHash);
      if (origin === undefined) {
        origin = swapOrigin(await rpc.getTransactionOrigin(raw.txHash));
        origins.set(raw.txHash, origin);
      }
      rangeOrigins.set(raw.txHash, origin);
    }
    const traderAt = (ev: EmittedEvent, raw: ChainEvent): string | null => {
      if (!needsSender(ev, withLaunched, stocks)) return null;
      const routerTrader = routerTraderAfter(routerSwaps, raw);
      if (routerTrader !== null) return routerTrader;
      const origin = rangeOrigins.get(raw.txHash);
      return origin === undefined ? null : traderOf(origin, null);
    };

    const rangeEvents: RangeEvent[] = decoded.map(({ ev, raw }) => ({
      ev,
      meta: {
        blockNumber: raw.blockNumber,
        blockHash: raw.blockHash,
        blockTimestamp: (byNumber.get(raw.blockNumber) as BlockHeader).timestamp,
        txHash: raw.txHash,
        txIndex: raw.txIndex,
        eventIndex: raw.eventIndex,
        trader: traderAt(ev, raw),
      },
    }));
    for (const h of handlers) await h.prepare?.(rangeEvents, rpc, { from, to });

    if ((await rpc.getBlockHeader(to)).hash !== toHeader.hash) {
      throw new NodeBehind(`block ${to} changed while the range was read`);
    }

    const touched = new Set<string>();
    await db.transaction(async (tx) => {
      // First, so a rival writer that read the same cursor waits here, then fails.
      await claimCursor(tx, network, read, {
        block: to,
        hash: toHeader.hash,
        head,
        updatedAt: now(),
      });
      if (stored.length > 0) await tx.insert(blocks).values(stored);
      for (const { ev, meta } of rangeEvents) {
        for (const h of handlers) await h.handle(tx, ev, meta);
        for (const t of eventTokens(ev)) if (withLaunched.has(t)) touched.add(t);
      }
      // Pruned against the cursor, not the head, so catching up never drops the window.
      await tx.delete(blocks).where(lt(blocks.number, to - BLOCK_RETENTION));
      await notify(tx, notifyPayload(to, touched));
    });
    for (const t of launched.keys()) known.add(t);
    return { kind: 'range', from, to, events: decoded.length };
  }

  return {
    async step() {
      const known = launchTokens ?? (await loadLaunchTokens());
      const head = await rpc.blockNumber();
      const read = await readIndexedCursor(db, network);
      const cursor = read.block;
      // A head below the cursor is a lagging node or a chain that got shorter; either way,
      // wait until the chain passes the cursor, where the hash check settles which it was.
      if (head < cursor) return { kind: 'behind', head };
      if (head === cursor) {
        await writeHead(head);
        return { kind: 'idle', head };
      }
      try {
        return await indexRange(read, head, known);
      } catch (e) {
        const notFound = e instanceof RpcError && e.code === BLOCK_NOT_FOUND;
        if (notFound || e instanceof NodeBehind) return { kind: 'behind', head };
        throw e;
      }
    },
  };
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  delay(ms, undefined, signal === undefined ? {} : { signal });

/**
 * Polls until `signal` aborts, pausing `pollMs` whenever it has caught up or the node lags.
 * An abort resolves the returned promise, also when it interrupts a step (see `signal`).
 * Any other failure (a JSON-RPC error, a decode error, a reorg deeper than the window) is
 * thrown: the process should exit and restart from the committed cursor.
 */
/**
 * Whether `err` is only how an abort of `signal` surfaced: the abort reason itself (what
 * `signal.throwIfAborted()` throws), an `AbortError`, or an error whose cause is the reason.
 * Decided from the error, not from the signal alone: a range that fails on its own while a
 * shutdown signal arrives is still a failure, and a `CursorConflictError` always is.
 */
export function isAbortOf(err: unknown, signal: AbortSignal | undefined): boolean {
  if (signal === undefined || !signal.aborted || err instanceof CursorConflictError) return false;
  if (err === signal.reason) return true;
  return err instanceof Error && (err.name === 'AbortError' || err.cause === signal.reason);
}

export async function runPoller(opts: RunPollerOptions): Promise<void> {
  const { pollMs = 1000, signal, sleep = defaultSleep, onStep } = opts;
  const poller = createPoller(opts);
  // A function, so each check reads the signal afresh after an await.
  const aborted = () => signal?.aborted === true;
  while (!aborted()) {
    let r: StepResult;
    try {
      r = await poller.step();
    } catch (e) {
      if (isAbortOf(e, signal)) return;
      throw e;
    }
    onStep?.(r);
    if (r.kind !== 'idle' && r.kind !== 'behind') continue;
    try {
      await sleep(pollMs, signal);
    } catch (e) {
      if (isAbortOf(e, signal)) return;
      throw e;
    }
  }
}
