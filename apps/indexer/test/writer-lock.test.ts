import { type ClosableDb, createTestDb, type Db, queryRows } from '@starkets/db';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireWriterLock,
  holdsWriterLock,
  WRITER_LOCK_CHECK_TIMEOUT_MS,
  WRITER_LOCK_KEY,
  type WriterLock,
  WriterLockHeldError,
} from '../src/writer-lock.ts';

const dbs: ClosableDb[] = [];
const locks: WriterLock[] = [];
afterEach(async () => {
  for (const l of locks.splice(0)) l.stop();
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function testDb(): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  return db;
}

/** Each check waits a turn of the event loop, so a test drives many checks quickly. */
const tick = (_ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setImmediate(resolve);
    signal.addEventListener('abort', () => {
      clearImmediate(t);
      reject(signal.reason);
    });
  });

const never = new Promise<void>(() => {});

/**
 * A database whose `pg_try_advisory_lock` answers false, as Postgres does for a lock another
 * session holds. PGlite has a single session, where advisory locks are reentrant, so it cannot
 * show a second session being refused; this stand-in is the seam for that case.
 */
const heldElsewhere = { execute: async () => [{ ok: false }] } as unknown as Db;

describe('the writer lock', () => {
  it('is taken with pg_try_advisory_lock on the fixed key, and held by the session', async () => {
    const db = await testDb();
    expect(await holdsWriterLock(db)).toBe(false);
    const lock = await acquireWriterLock({ db, closed: never }, { sleep: tick });
    locks.push(lock);
    expect(await holdsWriterLock(db)).toBe(true);
    const [row] = await queryRows<{ n: number }>(
      db,
      sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and granted`,
    );
    expect(row?.n).toBe(1);
    expect(WRITER_LOCK_KEY).toBe(0x73746b696e646578n);
  });

  it('refuses with one sentence saying another indexer holds it', async () => {
    const attempt = acquireWriterLock({ db: heldElsewhere, closed: never });
    await expect(attempt).rejects.toBeInstanceOf(WriterLockHeldError);
    await expect(attempt).rejects.toThrow(
      /^Another Starkets indexer holds the writer lock on this database, so this one will not start; stop the other indexer first\.$/,
    );
  });

  it('reports the lock lost when the session no longer holds it', async () => {
    const db = await testDb();
    const lock = await acquireWriterLock({ db, closed: never }, { sleep: tick });
    locks.push(lock);
    await queryRows(db, sql`select pg_advisory_unlock(${WRITER_LOCK_KEY.toString()}::int8)`);
    expect(await lock.lost).toMatch(/does not hold the lock/);
  });

  it('reports the lock lost when its connection closes', async () => {
    const db = await testDb();
    let drop: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      drop = resolve;
    });
    const lock = await acquireWriterLock({ db, closed }, { sleep: tick });
    locks.push(lock);
    drop();
    expect(await lock.lost).toBe('the lock connection closed');
  });

  it('reports the lock lost when a check fails', async () => {
    const db = await testDb();
    let fail = false;
    const flaky = new Proxy(db, {
      get(target, key, receiver) {
        if (key === 'execute' && fail)
          return async () => Promise.reject(new Error('socket hang up'));
        return Reflect.get(target, key, receiver);
      },
    });
    const lock = await acquireWriterLock({ db: flaky, closed: never }, { sleep: tick });
    locks.push(lock);
    fail = true;
    expect(await lock.lost).toBe('the lock connection failed: socket hang up');
  });

  it('reports the lock lost when a check never answers, at the check deadline', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      // Takes the lock, then goes silent: a half-open connection.
      const silent = {
        execute: () => {
          calls += 1;
          return calls === 1 ? Promise.resolve([{ ok: true }]) : new Promise(() => {});
        },
      } as unknown as Db;
      const timerSleep = (ms: number, signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(signal.reason);
          });
        });
      const lock = await acquireWriterLock(
        { db: silent, closed: never },
        { checkMs: 1000, sleep: timerSleep },
      );
      locks.push(lock);
      let reason: string | null = null;
      void lock.lost.then((r) => {
        reason = r;
      });
      await vi.advanceTimersByTimeAsync(1000 + WRITER_LOCK_CHECK_TIMEOUT_MS - 1);
      expect(calls).toBe(2);
      expect(reason).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(reason).toBe('the lock connection failed: the lock check got no answer within 10 s');
      expect(WRITER_LOCK_CHECK_TIMEOUT_MS).toBe(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays quiet after stop', async () => {
    const db = await testDb();
    let drop: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      drop = resolve;
    });
    const lock = await acquireWriterLock({ db, closed }, { sleep: tick });
    lock.stop();
    drop();
    const outcome = await Promise.race([
      lock.lost,
      new Promise((r) => setTimeout(() => r('quiet'), 50)),
    ]);
    expect(outcome).toBe('quiet');
  });
});
