/**
 * Runs the Points epochs (`runPointsEpochs`) beside the poller: once at start, then every
 * interval. Each run takes the ledger's transaction-scoped advisory lock per epoch, as the
 * Points rollback does, so it never races a reorg. A run that fails is logged in one line and
 * tried again at the next interval: the ledger is computed from stored rows, so a later run
 * writes exactly what the failed one would have. A failure never stops the indexer.
 */
import { setTimeout as delay } from 'node:timers/promises';

export interface PointsSchedulerOptions {
  /** One run; resolves to the number of epochs written. */
  run: () => Promise<number>;
  intervalMs: number;
  /** Stops the loop; a run in flight finishes first, so its transaction commits or rolls back. */
  signal: AbortSignal;
  /** Must reject when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Default `console.log`. */
  log?: (line: string) => void;
  /** Default `console.error`. */
  error?: (line: string) => void;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  delay(ms, undefined, signal === undefined ? {} : { signal });

/** Resolves once `signal` aborts and the run in flight, if any, has ended. Never rejects. */
export async function runPointsScheduler(options: PointsSchedulerOptions): Promise<void> {
  const { run, intervalMs, signal } = options;
  const sleep = options.sleep ?? defaultSleep;
  const log = options.log ?? ((line: string) => console.log(line));
  const error = options.error ?? ((line: string) => console.error(line));
  while (!signal.aborted) {
    try {
      const written = await run();
      if (written > 0) log(`Points: wrote ${written} epochs.`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      error(`Points epochs failed (${reason}); retrying in ${Math.round(intervalMs / 1000)} s.`);
    }
    if (signal.aborted) return;
    try {
      await sleep(intervalMs, signal);
    } catch {
      // Only an abort ends the loop; the check above the next run sees it.
    }
  }
}
