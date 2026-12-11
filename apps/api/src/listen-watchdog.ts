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
 * again `quietMs` later. When `POOLER_HINT_AFTER` reconnects in a row hear nothing, the log line
 * points at the likely cause: a transaction-mode pooler on the listen URL.
 *
 * A cursor read that gets no answer within `quietMs` counts as a failed read, so a stalled query
 * pool cannot pause the watchdog for long; no further read starts until it settles, so the
 * watchdog never holds more than one pool connection.
 */
import { reasonOf } from '@starkets/db';

/** How often the cursor is read: one indexed-row lookup per API process. */
export const WATCHDOG_CHECK_MS = 5_000;
/**
 * Reconnects in a row with no notification heard between them after which the log line adds a
 * hint: a listen that never delivers, however often it is reopened, is most likely going through
 * a transaction-mode pooler, where LISTEN is accepted and never delivers.
 */
export const POOLER_HINT_AFTER = 3;
/** At most one report of an unreadable cursor per this long. */
const READ_FAILURE_LOG_MS = 60_000;

/** The part of the stream's clock the watchdog uses. */
export interface WatchdogTimers {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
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
  /** Reconnects it made that succeeded, since it was created. */
  readonly reconnects: number;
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
  /** The cursor read in flight, kept past its deadline until it settles. */
  let reading: Promise<number | null> | null = null;
  /** Ends the wait for the read in flight: its deadline, or `stop`. */
  let abandon: ((reason: Error) => void) | null = null;
  let lastReadReportAt = Number.NEGATIVE_INFINITY;
  /** Reconnects that succeeded. */
  let reconnects = 0;
  /** Times it fired since a notification was last heard. */
  let unheardFires = 0;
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
    unheardFires++;
    const hint =
      unheardFires >= POOLER_HINT_AFTER
        ? ` That is ${unheardFires} in a row with nothing heard: LISTEN may be going through a transaction-mode pooler; see DATABASE_LISTEN_URL.`
        : '';
    log(
      `stream: the indexer committed block ${cursor}, but no notification came for ${quietMs / 1000} s; reconnecting the listen connection.${hint}`,
    );
    const before = expected;
    expected = null;
    movedAt = null;
    try {
      await reconnect();
      reconnects++;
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

  /** The cursor, or a rejection once `quietMs` passed without an answer. */
  function boundedRead(): Promise<number | null> {
    if (reading !== null) {
      // The last read still has no answer: another would only hold another connection.
      return Promise.reject(new Error('the previous read has not answered yet'));
    }
    const read = readCursor();
    reading = read;
    const forget = () => {
      if (reading === read) reading = null;
    };
    read.then(forget, forget);
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (settle: () => void) => {
        if (done) return;
        done = true;
        timers.clearTimeout(timer);
        if (abandon === giveUp) abandon = null;
        settle();
      };
      const giveUp = (reason: Error) => finish(() => reject(reason));
      const timer = timers.setTimeout(
        () => giveUp(new Error(`the read got no answer within ${quietMs / 1000} s`)),
        quietMs,
      );
      abandon = giveUp;
      read.then(
        (cursor) => finish(() => resolve(cursor)),
        (err: unknown) => finish(() => reject(err)),
      );
    });
  }

  async function runCheck(): Promise<void> {
    let cursor: number | null;
    try {
      cursor = await boundedRead();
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
      unheardFires = 0;
    },
    check,
    stop() {
      if (interval === null) return;
      timers.clearInterval(interval);
      interval = null;
      abandon?.(new Error('the watchdog stopped'));
    },
    get reconnects() {
      return reconnects;
    },
  };
}
