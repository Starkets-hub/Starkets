import { describe, expect, it } from 'vitest';
import { runPointsScheduler } from '../src/points-scheduler.ts';

describe('runPointsScheduler', () => {
  it('runs at once and then every interval, until its signal aborts', async () => {
    const controller = new AbortController();
    const events: string[] = [];
    let runs = 0;
    await runPointsScheduler({
      run: async () => {
        runs += 1;
        events.push(`run ${runs}`);
        return runs === 2 ? 3 : 0;
      },
      intervalMs: 300_000,
      signal: controller.signal,
      sleep: async (ms) => {
        events.push(`sleep ${ms}`);
        if (runs === 3) controller.abort();
      },
      log: (line) => events.push(line),
      error: (line) => events.push(`error: ${line}`),
    });
    expect(events).toEqual([
      'run 1',
      'sleep 300000',
      'run 2',
      'Points: wrote 3 epochs.',
      'sleep 300000',
      'run 3',
      'sleep 300000',
    ]);
  });

  it('logs a failing run once and retries it next interval, never throwing', async () => {
    const controller = new AbortController();
    const errors: string[] = [];
    let runs = 0;
    const done = runPointsScheduler({
      run: async () => {
        runs += 1;
        if (runs <= 2) throw new Error('could not serialize access');
        return 1;
      },
      intervalMs: 1000,
      signal: controller.signal,
      sleep: async () => {
        if (runs === 3) controller.abort();
      },
      log: () => {},
      error: (line) => errors.push(line),
    });
    await expect(done).resolves.toBeUndefined();
    expect(runs).toBe(3);
    expect(errors).toEqual([
      'Points epochs failed (could not serialize access); retrying in 1 s.',
      'Points epochs failed (could not serialize access); retrying in 1 s.',
    ]);
  });

  it('masks a URL with a password in the error it logs', async () => {
    const controller = new AbortController();
    const errors: string[] = [];
    await runPointsScheduler({
      run: async () => {
        throw new Error('connect to postgres://indexer:hunter2)"x@db.test/starkets failed');
      },
      intervalMs: 1000,
      signal: controller.signal,
      sleep: async () => controller.abort(),
      log: () => {},
      error: (line) => errors.push(line),
    });
    expect(errors).toEqual([
      'Points epochs failed (connect to postgres://db.test/*** failed); retrying in 1 s.',
    ]);
  });

  it('lets a run in flight finish when the signal aborts, and starts no other', async () => {
    const controller = new AbortController();
    let release: () => void = () => {};
    let finished = false;
    let runs = 0;
    const done = runPointsScheduler({
      run: () => {
        runs += 1;
        return new Promise<number>((resolve) => {
          release = () => {
            finished = true;
            resolve(0);
          };
        });
      },
      intervalMs: 1000,
      signal: controller.signal,
      sleep: (_ms, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason));
        }),
      log: () => {},
      error: () => {},
    });
    await new Promise((r) => setImmediate(r));
    controller.abort();
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    release();
    await done;
    expect(finished).toBe(true);
    expect(runs).toBe(1);
  });
});
