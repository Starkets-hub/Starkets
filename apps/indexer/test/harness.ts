/**
 * Test doubles around the poller: a recording handler that writes real raw rows plus a derived
 * log table, a PGlite database with that table, and a snapshot of everything a run produces.
 */
import { decodeEvent, type EmittedEvent, type Network, normalizeAddress } from '@starkets/chain';
import {
  type ClosableDb,
  createTestDb,
  type DbTx,
  queryRows,
  tokens,
  transfers,
} from '@starkets/db';
import { sql } from 'drizzle-orm';
import type {
  BlockRange,
  EventMeta,
  Handler,
  Poller,
  RangeEvent,
  StepResult,
} from '../src/poller.ts';
import type { Rpc } from '../src/rpc.ts';
import { type FakeChain, felt } from './fake-rpc.ts';

export interface HandledRecord {
  blockNumber: number;
  txIndex: number;
  eventIndex: number;
  kind: string;
  trader: string | null;
}

/** Thrown by a `RecordingHandler` told to fail. */
export class InjectedFailure extends Error {}

export interface RecordingOptions {
  /** Throw on the call after this many handled events. */
  failAfter?: number;
  /** Throw from `rebuild`, after its own deletes. */
  failRebuild?: boolean;
  /** More addresses to fetch, beyond the Starkets contracts and Ekubo Core. */
  extra?: string[];
  /** Runs as the handler's `prepare`. */
  onPrepare?: (events: readonly RangeEvent[], rpc: Rpc, range: BlockRange) => void;
}

/**
 * Records every event it is handed, in memory and in `handled_events`, a derived table its
 * `rebuild` trims. LaunchToken transfers also go to the raw `transfers` table and launches to
 * `tokens`, so rollback of raw rows is exercised too.
 */
export class RecordingHandler implements Handler {
  readonly log: HandledRecord[] = [];
  readonly rebuilds: number[] = [];
  readonly #network: Network;
  readonly #opts: RecordingOptions;

  constructor(network: Network, opts: RecordingOptions = {}) {
    this.#network = network;
    this.#opts = opts;
  }

  addresses(): string[] {
    const n = this.#network;
    return [n.launcher, n.feeRouter, n.tradeRouter, n.ekubo.core, ...(this.#opts.extra ?? [])];
  }

  async prepare(events: readonly RangeEvent[], rpc: Rpc, range: BlockRange): Promise<void> {
    this.#opts.onPrepare?.(events, rpc, range);
  }

  async handle(tx: DbTx, ev: EmittedEvent, meta: EventMeta): Promise<void> {
    const { failAfter } = this.#opts;
    if (failAfter !== undefined && this.log.length >= failAfter) {
      throw new InjectedFailure(`injected failure after ${failAfter} events`);
    }
    await tx.execute(sql`
      insert into handled_events
        (tx_hash, event_index, tx_index, block_number, block_hash, ts, kind, emitter, trader)
      values (${meta.txHash}, ${meta.eventIndex}, ${meta.txIndex}, ${meta.blockNumber},
        ${meta.blockHash}, ${meta.blockTimestamp}, ${ev.kind}, ${ev.emitter}, ${meta.trader})`);
    if (ev.kind === 'Transfer') {
      await tx
        .insert(transfers)
        .values({
          ...rawColumns(meta),
          token: ev.emitter,
          from: ev.from,
          to: ev.to,
          amount: ev.value,
        })
        .onConflictDoNothing();
    }
    if (ev.kind === 'TokenLaunched') {
      await tx.insert(tokens).values({
        address: ev.token,
        creator: ev.creator,
        quote: ev.quoteToken,
        name: 'Test',
        symbol: 'TEST',
        metadataUri: '',
        taxBps: ev.taxBps,
        creatorWalletBps: ev.creatorWalletBps,
        payoutWallet: ev.creator,
        guardSeconds: Number(ev.guardSeconds),
        launchedAt: meta.blockTimestamp,
        launchBlock: meta.blockNumber,
        positionId: ev.positionId,
        poolId: ev.token,
        memeIsToken0: ev.memeIsToken0,
        initialTick: ev.initialTick,
        devBuyOut: ev.devBuyOut,
        viaAgent: ev.viaAgent,
      });
    }
    this.log.push({
      blockNumber: meta.blockNumber,
      txIndex: meta.txIndex,
      eventIndex: meta.eventIndex,
      kind: ev.kind,
      trader: meta.trader,
    });
  }

  async rebuild(tx: DbTx, fromBlock: number): Promise<void> {
    this.rebuilds.push(fromBlock);
    await tx.execute(sql`delete from handled_events where block_number > ${fromBlock}`);
    if (this.#opts.failRebuild === true) throw new InjectedFailure('injected rebuild failure');
  }
}

function rawColumns(meta: EventMeta) {
  return {
    txHash: meta.txHash,
    eventIndex: meta.eventIndex,
    txIndex: meta.txIndex,
    blockNumber: meta.blockNumber,
    ts: meta.blockTimestamp,
  };
}

/** A migrated PGlite database plus the recording handler's log table. */
export async function setupDb(): Promise<ClosableDb> {
  const db = await createTestDb();
  // The primary key makes a second delivery of the same event fail the range loudly.
  await db.execute(sql`
    create table handled_events (
      tx_hash text not null,
      event_index integer not null,
      tx_index integer not null,
      block_number bigint not null,
      block_hash text not null,
      ts bigint not null,
      kind text not null,
      emitter text not null,
      trader text,
      primary key (tx_hash, event_index)
    )`);
  return db;
}

/** Steps until the poller is idle; returns every step's result. */
export async function indexToHead(poller: Poller, maxSteps = 100): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (let i = 0; i < maxSteps; i++) {
    const r = await poller.step();
    results.push(r);
    if (r.kind === 'idle') return results;
  }
  throw new Error(`poller not idle after ${maxSteps} steps`);
}

/**
 * Everything an indexing run leaves behind, except bookkeeping that legitimately depends on how
 * the run was split into ranges (`blocks` rows and `updated_at`).
 */
export async function snapshot(db: ClosableDb) {
  return {
    handled: await queryRows(
      db,
      sql`select tx_hash, event_index, tx_index, block_number, block_hash, ts, kind, emitter, trader
        from handled_events order by block_number, tx_index, event_index`,
    ),
    transfers: await queryRows(
      db,
      sql`select tx_hash, event_index, block_number, token, "from", "to", amount::text
        from transfers order by block_number, tx_index, event_index`,
    ),
    tokens: await queryRows(db, sql`select address, launch_block from tokens order by address`),
    state: await queryRows(
      db,
      sql`select network, cursor_block, cursor_hash, head_block from indexer_state`,
    ),
  };
}

/**
 * The events a full index of `chain` must hand to `RecordingHandler`, in chain order: those
 * from its addresses or a launch token that decode to a tracked kind.
 */
export function expectedEvents(
  chain: FakeChain,
  network: Network,
  launchTokens: readonly string[],
): HandledRecord[] {
  const tokenSet = new Set(launchTokens.map(normalizeAddress));
  const handler = new RecordingHandler(network);
  const followed = new Set([...handler.addresses(), ...tokenSet]);
  const ctx = { network, isLaunchToken: (a: string) => tokenSet.has(a) };
  const out: HandledRecord[] = [];
  for (const { block, txIndex, eventIndex, tx } of chain.events()) {
    const raw = tx.events[eventIndex];
    if (raw === undefined || !followed.has(normalizeAddress(raw.from_address))) continue;
    const ev = decodeEvent(raw, ctx);
    if (ev === null) continue;
    out.push({
      blockNumber: block.number,
      txIndex,
      eventIndex,
      kind: ev.kind,
      trader:
        ev.kind === 'EkuboSwapped' &&
        (tokenSet.has(ev.poolKey.token0) || tokenSet.has(ev.poolKey.token1))
          ? tx.sender
          : null,
    });
  }
  return out;
}

/** A synthetic account address. */
export const account = (n: number): string => felt(0xacc0000 + n);
