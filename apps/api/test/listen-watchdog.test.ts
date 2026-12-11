/**
 * The listen watchdog on a manual clock, with a stub cursor: it reconnects a listen connection
 * that went silent while the indexer kept committing, and stays quiet otherwise.
 */
import { describe, expect, it } from 'vitest';
import {
  createListenWatchdog,
  type ListenWatchdog,
  POOLER_HINT_AFTER,
  WATCHDOG_CHECK_MS,
} from '../src/listen-watchdog.ts';
import { ManualTimers } from './stream-support.ts';

const QUIET_MS = 60_000;

/** Lets every check started by the clock finish: the stub reads answer at once. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(options: { reconnect?: () => Promise<void> } = {}) {
  const timers = new ManualTimers();
  const state = { cursor: 100 as number | null, reads: 0, failRead: false };
  const logs: string[] = [];
  let reconnects = 0;
  const watchdog: ListenWatchdog = createListenWatchdog({
    timers,
    quietMs: QUIET_MS,
    readCursor: async () => {
      state.reads++;
      if (state.failRead) throw new Error('connect ECONNREFUSED postgres://u:hunter2@db/x');
      return state.cursor;
    },
    reconnect: async () => {
      reconnects++;
      await options.reconnect?.();
    },
    log: (line) => logs.push(line),
  });
  /** Moves the clock on by `ms`, one check interval at a time, letting each check finish. */
  async function run(ms: number) {
    for (let left = ms; left > 0; left -= WATCHDOG_CHECK_MS) {
      timers.advance(Math.min(WATCHDOG_CHECK_MS, left));
      await flush();
    }
  }
  return {
    timers,
    state,
    logs,
    watchdog,
    run,
    get reconnects() {
      return reconnects;
    },
  };
}

describe('listen watchdog', () => {
  it('checks the cursor every 5 s', () => {
    expect(WATCHDOG_CHECK_MS).toBe(5_000);
  });

  it('reconnects once the cursor stood above the last notification for the quiet time', async () => {
    const h = harness();
    h.watchdog.start();
    await h.run(5_000);
    expect(h.state.reads).toBe(1);

    // Block 101 commits, and its notification never arrives.
    h.state.cursor = 101;
    await h.run(5_000);
    await h.run(QUIET_MS - WATCHDOG_CHECK_MS);
    expect(h.reconnects).toBe(0);
    await h.run(5_000);
    expect(h.reconnects).toBe(1);
    expect(h.logs).toEqual([
      'stream: the indexer committed block 101, but no notification came for 60 s; reconnecting the listen connection.',
    ]);
    h.watchdog.stop();
  });

  it('never reconnects while the indexer is idle, however long', async () => {
    const h = harness();
    h.watchdog.start();
    await h.run(60 * 60_000);
    expect(h.state.reads).toBe(720);
    expect(h.reconnects).toBe(0);
    expect(h.logs).toEqual([]);
    h.watchdog.stop();
  });

  it('never reconnects while notifications keep pace with the cursor, even a little late', async () => {
    const h = harness();
    h.watchdog.start();
    await h.watchdog.check();
    for (let i = 0; i < 120; i++) {
      // The check reads the new block before its notification arrives.
      h.state.cursor = (h.state.cursor ?? 0) + 1;
      await h.run(5_000);
      h.watchdog.heard(h.state.cursor);
    }
    expect(h.reconnects).toBe(0);
    h.watchdog.stop();
  });

  it('reads a rollback nobody announced as a move too', async () => {
    const h = harness();
    h.watchdog.start();
    await h.run(5_000);
    h.state.cursor = 95;
    await h.run(QUIET_MS + WATCHDOG_CHECK_MS);
    expect(h.reconnects).toBe(1);
    h.watchdog.stop();
  });

  it('starts over after a reconnect: only a further move, quiet as long, reconnects again', async () => {
    const h = harness();
    h.watchdog.start();
    await h.run(5_000);
    h.state.cursor = 101;
    await h.run(QUIET_MS + WATCHDOG_CHECK_MS);
    expect(h.reconnects).toBe(1);

    // The cursor stays where it was: the new connection had nothing to deliver.
    await h.run(10 * QUIET_MS);
    expect(h.reconnects).toBe(1);
    h.state.cursor = 102;
    await h.run(QUIET_MS);
    expect(h.reconnects).toBe(1);
    await h.run(WATCHDOG_CHECK_MS);
    expect(h.reconnects).toBe(2);
    h.watchdog.stop();
  });

  it('hints at a transaction-mode pooler after 3 reconnects in a row with nothing heard', async () => {
    const h = harness();
    h.watchdog.start();
    await h.run(5_000);
    const line = (block: number) =>
      `stream: the indexer committed block ${block}, but no notification came for 60 s; reconnecting the listen connection.`;
    const hint = (block: number, times: number) =>
      `${line(block)} That is ${times} in a row with nothing heard: LISTEN may be going through a transaction-mode pooler; see DATABASE_LISTEN_URL.`;
    /** After a check reads the cursor, it moves on, and its notification never arrives. */
    async function unheard(block: number) {
      await h.run(5_000);
      h.state.cursor = block;
      await h.run(QUIET_MS + WATCHDOG_CHECK_MS);
    }
    await unheard(101);
    await unheard(102);
    expect(h.logs).toEqual([line(101), line(102)]);
    await unheard(103);
    await unheard(104);
    expect(POOLER_HINT_AFTER).toBe(3);
    expect(h.logs.slice(2)).toEqual([hint(103, 3), hint(104, 4)]);
    expect(h.watchdog.reconnects).toBe(4);

    // A notification proves delivery: the count starts over.
    h.watchdog.heard(104);
    await unheard(105);
    expect(h.logs.at(-1)).toBe(line(105));
    expect(h.watchdog.reconnects).toBe(5);
    h.watchdog.stop();
  });

  it('counts only the reconnects that succeeded', async () => {
    const h = harness({
      reconnect: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    h.watchdog.start();
    await h.run(5_000);
    h.state.cursor = 101;
    await h.run(QUIET_MS + WATCHDOG_CHECK_MS);
    expect(h.reconnects).toBe(1);
    expect(h.watchdog.reconnects).toBe(0);
    h.watchdog.stop();
  });

  it('starts over after an unreadable notification, which still proves the connection', async () => {
    const h = harness();
    h.watchdog.start();
    await h.run(5_000);
    h.state.cursor = 101;
    await h.run(QUIET_MS - WATCHDOG_CHECK_MS);
    h.watchdog.heard(null);
    await h.run(QUIET_MS);
    expect(h.reconnects).toBe(0);
    h.watchdog.stop();
  });

  it('tries a failed reconnect again a quiet time later, logging each failure', async () => {
    let fail = true;
    const h = harness({
      reconnect: async () => {
        if (fail) throw new Error('connect ECONNREFUSED postgres://u:hunter2@db:5432/x');
      },
    });
    h.watchdog.start();
    await h.run(5_000);
    h.state.cursor = 101;
    await h.run(QUIET_MS + WATCHDOG_CHECK_MS);
    expect(h.reconnects).toBe(1);
    expect(h.logs[1]).toBe(
      'stream: the listen reconnect failed (connect ECONNREFUSED postgres://db:5432/***); trying again in 60 s.',
    );
    fail = false;
    await h.run(QUIET_MS - WATCHDOG_CHECK_MS);
    expect(h.reconnects).toBe(1);
    await h.run(WATCHDOG_CHECK_MS);
    expect(h.reconnects).toBe(2);
    expect(h.logs).toHaveLength(3);
    h.watchdog.stop();
  });

  it('logs a cursor it cannot read at most once a minute, and never reconnects for it', async () => {
    const h = harness();
    h.watchdog.start();
    h.state.failRead = true;
    await h.run(5 * 60_000);
    expect(h.reconnects).toBe(0);
    expect(h.logs).toHaveLength(5);
    expect(h.logs[0]).toBe(
      'stream: the listen watchdog cannot read the indexer cursor (connect ECONNREFUSED postgres://db/***); it keeps trying.',
    );
    expect(h.logs[1]).toMatch(/\(and 11 more since\)/);
    expect(h.logs.join('\n')).not.toContain('hunter2');
    h.watchdog.stop();
  });

  it('never waits for a cursor before the indexer wrote one', async () => {
    const h = harness();
    h.state.cursor = null;
    h.watchdog.start();
    await h.run(10 * QUIET_MS);
    h.state.cursor = 5;
    await h.run(10 * QUIET_MS);
    expect(h.reconnects).toBe(0);
    h.watchdog.stop();
  });

  it('runs one check at a time, skipping ticks while a read hangs', async () => {
    const timers = new ManualTimers();
    let reads = 0;
    const watchdog = createListenWatchdog({
      timers,
      quietMs: QUIET_MS,
      readCursor: () => {
        reads++;
        return new Promise<number>(() => {});
      },
      reconnect: async () => {},
      log: () => {},
    });
    watchdog.start();
    timers.advance(10 * WATCHDOG_CHECK_MS);
    await flush();
    expect(reads).toBe(1);
    watchdog.stop();
  });

  it('counts a read unanswered for the quiet time as failed, and never stacks a second read', async () => {
    const timers = new ManualTimers();
    const logs: string[] = [];
    let reads = 0;
    let answer: (block: number) => void = () => {};
    const watchdog = createListenWatchdog({
      timers,
      quietMs: QUIET_MS,
      readCursor: () => {
        reads++;
        return new Promise<number>((resolve) => {
          answer = resolve;
        });
      },
      reconnect: async () => {},
      log: (line) => logs.push(line),
    });
    watchdog.start();
    timers.advance(WATCHDOG_CHECK_MS);
    await flush();
    timers.advance(QUIET_MS - 1);
    await flush();
    expect(logs).toEqual([]);
    timers.advance(1);
    await flush();
    expect(logs).toEqual([
      'stream: the listen watchdog cannot read the indexer cursor (the read got no answer within 60 s); it keeps trying.',
    ]);

    // Checks go on, but none reads while the first read still hangs: each would hold another
    // pool connection. They count as failed reads, reported with the next line.
    for (let i = 0; i < 10; i++) {
      timers.advance(WATCHDOG_CHECK_MS);
      await flush();
    }
    expect(reads).toBe(1);
    expect(logs).toHaveLength(1);

    // Once it answers, the next check reads afresh.
    answer(100);
    await flush();
    timers.advance(WATCHDOG_CHECK_MS);
    await flush();
    expect(reads).toBe(2);
    watchdog.stop();
    expect(timers.active).toBe(0);
  });

  it('leaves no timer behind when stopped while a read is still being waited for', async () => {
    const timers = new ManualTimers();
    const watchdog = createListenWatchdog({
      timers,
      quietMs: QUIET_MS,
      readCursor: () => new Promise<number>(() => {}),
      reconnect: async () => {},
      log: () => {},
    });
    watchdog.start();
    timers.advance(WATCHDOG_CHECK_MS);
    await flush();
    watchdog.stop();
    expect(timers.active).toBe(0);
  });

  it('says nothing of a read that fails after it was stopped, as at shutdown', async () => {
    const timers = new ManualTimers();
    const logs: string[] = [];
    let fail: (err: Error) => void = () => {};
    const watchdog = createListenWatchdog({
      timers,
      quietMs: QUIET_MS,
      readCursor: () =>
        new Promise<number>((_resolve, reject) => {
          fail = reject;
        }),
      reconnect: async () => {},
      log: (line) => logs.push(line),
    });
    watchdog.start();
    timers.advance(WATCHDOG_CHECK_MS);
    watchdog.stop();
    fail(new Error('the pool was closed'));
    await flush();
    expect(logs).toEqual([]);
  });

  it('holds one timer while started and none once stopped', () => {
    const h = harness();
    h.watchdog.start();
    h.watchdog.start();
    expect(h.timers.active).toBe(1);
    h.watchdog.stop();
    expect(h.timers.active).toBe(0);
  });
});
