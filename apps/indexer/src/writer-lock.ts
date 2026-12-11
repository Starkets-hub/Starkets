/**
 * The single-writer guarantee. Two indexers writing one database would interleave ranges and
 * rollbacks, so before it indexes anything the indexer takes a session-level Postgres advisory
 * lock, `WRITER_LOCK_KEY`, on a connection of its own (`createSessionDb`), and keeps that
 * connection open for as long as it runs. A second indexer finds the lock taken and refuses to
 * start. Postgres frees the lock when the session ends, so a crashed indexer never leaves it
 * behind.
 *
 * Losing that connection loses the lock: another indexer could take it at once. The holder
 * therefore watches the session (its `closed` signal, and a check every `WRITER_LOCK_CHECK_MS`
 * that this very session still holds the lock, answered within `WRITER_LOCK_CHECK_TIMEOUT_MS`)
 * and must stop indexing as soon as `lost` settles.
 *
 * The Points ledger has a lock of its own, transaction-scoped (`points.ts`); this one does not
 * replace it.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { type Db, queryRows } from '@starkets/db';
import { sql } from 'drizzle-orm';

/**
 * The advisory lock key of the indexer: the ASCII bytes of "stkindex" as one int8. Fixed, so
 * every indexer on a database contends for the same lock whatever network it is configured for:
 * the derived tables are shared, so one database has one writer.
 */
export const WRITER_LOCK_KEY = 0x73746b696e646578n;

/** How often the holder checks that its session still holds the lock. */
export const WRITER_LOCK_CHECK_MS = 5_000;

/**
 * How long one check may go unanswered before the lock counts as lost. A connection that went
 * silent (a failover, or a NAT that dropped it without a reset) never answers, and TCP would
 * take many minutes to say so, while a rival could take the lock at once. The lock connection
 * also has a driver-side statement timeout (`INDEXER_LOCK_TIMEOUT_SECONDS`); this deadline holds
 * whatever the driver does.
 */
export const WRITER_LOCK_CHECK_TIMEOUT_MS = 10_000;

/** Postgres stores an int8 advisory key as two oids: the high and the low 32 bits. */
const KEY_HIGH = WRITER_LOCK_KEY >> 32n;
const KEY_LOW = WRITER_LOCK_KEY & 0xffff_ffffn;

/** Another indexer holds the lock. */
export class WriterLockHeldError extends Error {
  override readonly name = 'WriterLockHeldError';
  constructor() {
    super(
      'Another Starkets indexer holds the writer lock on this database, so this one will not start; stop the other indexer first.',
    );
  }
}

/** The session the lock is taken on: a `SessionDb`, or a stand-in in tests. */
export interface LockSession {
  db: Db;
  /** Settles when the session's connection ends. */
  closed: Promise<void>;
}

export interface WriterLock {
  /** Settles with the reason once the lock is gone; never settles while it is held. */
  lost: Promise<string>;
  /** Stops watching; the lock itself is freed when the session closes. */
  stop(): void;
}

export interface WriterLockOptions {
  checkMs?: number;
  checkTimeoutMs?: number;
  /** Must reject when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Takes the lock on `db`'s session if it is free; true when this session now holds it. */
export async function tryWriterLock(db: Db): Promise<boolean> {
  const [row] = await queryRows<{ ok: boolean }>(
    db,
    sql`select pg_try_advisory_lock(${WRITER_LOCK_KEY.toString()}::int8) as ok`,
  );
  return row?.ok === true;
}

/** Whether `db`'s current session holds the lock; false on a new session after a reconnect. */
export async function holdsWriterLock(db: Db): Promise<boolean> {
  const [row] = await queryRows<{ held: boolean }>(
    db,
    sql`select exists (
      select 1 from pg_locks
      where locktype = 'advisory' and granted and pid = pg_backend_pid()
        and classid = ${KEY_HIGH.toString()}::int8::oid
        and objid = ${KEY_LOW.toString()}::int8::oid
        and objsubid = 1
    ) as held`,
  );
  return row?.held === true;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  delay(ms, undefined, { signal });

/** `promise`, or a rejection once `ms` pass without it settling. */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the lock check got no answer within ${Math.round(ms / 1000)} s`)),
      ms,
    );
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Takes the lock on `session` and watches it until `stop`. Throws `WriterLockHeldError` when
 * another session holds it.
 */
export async function acquireWriterLock(
  session: LockSession,
  options: WriterLockOptions = {},
): Promise<WriterLock> {
  const checkMs = options.checkMs ?? WRITER_LOCK_CHECK_MS;
  const checkTimeoutMs = options.checkTimeoutMs ?? WRITER_LOCK_CHECK_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;
  if (!(await tryWriterLock(session.db))) throw new WriterLockHeldError();
  const watching = new AbortController();
  const { signal } = watching;
  const lost = new Promise<string>((resolve) => {
    void session.closed.then(() => {
      if (!signal.aborted) resolve('the lock connection closed');
    });
    void (async () => {
      while (!signal.aborted) {
        try {
          await sleep(checkMs, signal);
        } catch {
          return;
        }
        if (signal.aborted) return;
        let held: boolean;
        try {
          held = await withDeadline(holdsWriterLock(session.db), checkTimeoutMs);
        } catch (err) {
          if (!signal.aborted) resolve(`the lock connection failed: ${reasonOf(err)}`);
          return;
        }
        if (!held && !signal.aborted) {
          resolve('the lock connection reconnected, and the new session does not hold the lock');
          return;
        }
      }
    })();
  });
  return { lost, stop: () => watching.abort() };
}
