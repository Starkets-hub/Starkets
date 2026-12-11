/**
 * The live stream's listen watchdog. A listen connection can die without closing (a half-open
 * TCP connection, a pooler that dropped the session): the driver then neither reconnects nor
 * delivers, and every subscriber silently stops getting pushes.
 *
 * The indexer's poller notifies after every committed range and rollback, with the block its
 * cursor then stands at. So every `WATCHDOG_CHECK_MS` the watchdog reads the indexer's cursor:
 * while it equals the block of the last notification heard, all is well, however long the chain
 * stays idle. Once a check sees it elsewhere, and it is still elsewhere with no notification
 * `quietMs` later, notifications are not getting through: the watchdog reconnects the listen
 * connection, which tells every subscriber to resync. A reconnect therefore comes between
 * `quietMs` and `quietMs` plus two check intervals after the commit that went unheard.
 *
 * After a reconnect it starts over from the cursor it reads next, so it reconnects again only
 * when the cursor moves once more and that, too, goes unheard. A reconnect that fails is tried
 * again `quietMs` later.
 */
import { reasonOf } from './config.ts';

/** How often the cursor is read: one indexed-row lookup per API process. */
export const WATCHDOG_CHECK_MS = 5_000;
/** At most one report of an unreadable cursor per this long. */
const READ_FAILURE_LOG_MS = 60_000;

/** The part of the stream's clock the watchdog uses. */
export interface WatchdogTimers {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface ListenWatchdogOptions {
  timers: WatchdogTimers;
  /** How long a cursor move may go unheard before the listen connection is reconnected. */
  quietMs: number;
  /** The indexer's committed block; null before its first commit. */
  readCursor(): Promise<number | null>;
  /** Reconnects the listen connection; its listeners are told, and resync. */
  reconnect(): Promise<void>;
  /** One line per event; `console.warn` by default. */
  log?: (line: string) => void;
}

export interface ListenWatchdog {
  /** Starts checking, from the cursor it reads first. Called once listening. */
  start(): void;
  /**
   * A notification on the chain channel: its block, or null when its payload was unreadable
   * (it still proves the connection delivers, so the watchdog starts over).
   */
  heard(block: number | null): void;
  /** One check now; what the interval runs. Resolves once it is done. */
  check(): Promise<void>;
  stop(): void;
}

export function createListenWatchdog(options: ListenWatchdogOptions): ListenWatchdog {
  const { timers, quietMs, readCursor, reconnect } = options;
  const log = options.log ?? ((line: string) => console.warn(line));
  let interval: unknown = null;
  /** The block the cursor should stand at: the last one heard, or the one read after a start. */
  let expected: number | null = null;
  /** When a check first saw the cursor away from `expected`. */
  let movedAt: number | null = null;
  let checking: Promise<void> | null = null;
  let lastReadReportAt = Number.NEGATIVE_INFINITY;
  let unreportedReads = 0;

  function readFailed(err: unknown): void {
    const now = timers.now();
    if (now - lastReadReportAt < READ_FAILURE_LOG_MS) {
      unreportedReads++;
      return;
    }
    lastReadReportAt = now;
    const more = unreportedReads > 0 ? ` (and ${unreportedReads} more since)` : '';
    unreportedReads = 0;
    log(
      `stream: the listen watchdog cannot read the indexer cursor (${reasonOf(err)})${more}; it keeps trying.`,
    );
  }

  async function fire(cursor: number): Promise<void> {
    log(
      `stream: the indexer committed block ${cursor}, but no notification came for ${quietMs / 1000} s; reconnecting the listen connection.`,
    );
    const before = expected;
    expected = null;
    movedAt = null;
    try {
      await reconnect();
    } catch (err) {
      log(
        `stream: the listen reconnect failed (${reasonOf(err)}); trying again in ${quietMs / 1000} s.`,
      );
      // Still unheard: wait out another quiet time, unless a notification came meanwhile.
      if (expected === null && interval !== null) {
        expected = before;
        movedAt = timers.now();
      }
    }
  }

  async function runCheck(): Promise<void> {
    let cursor: number | null;
    try {
      cursor = await readCursor();
    } catch (err) {
      // Stopped meanwhile (at shutdown the pool closes under the read): nothing to report.
      if (interval !== null) readFailed(err);
      return;
    }
    if (interval === null || cursor === null) return;
    if (expected === null) {
      expected = cursor;
      movedAt = null;
      return;
    }
    if (cursor === expected) {
      movedAt = null;
      return;
    }
    const now = timers.now();
    movedAt ??= now;
    if (now - movedAt >= quietMs) await fire(cursor);
  }

  const check = (): Promise<void> => {
    if (interval === null) return Promise.resolve();
    checking ??= runCheck().finally(() => {
      checking = null;
    });
    return checking;
  };

  return {
    start() {
      if (interval !== null) return;
      expected = null;
      movedAt = null;
      interval = timers.setInterval(() => void check(), WATCHDOG_CHECK_MS);
    },
    heard(block) {
      expected = block;
      movedAt = null;
    },
    check,
    stop() {
      if (interval === null) return;
      timers.clearInterval(interval);
      interval = null;
    },
  };
}
