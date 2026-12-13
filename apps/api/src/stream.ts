/**
 * `GET /v1/stream`: live updates over WebSocket.
 *
 * The indexer sends `NOTIFY starkets_events` after each committed range, naming the launch
 * tokens it touched (`tokens: null` when too many to name, and after a rollback). On each
 * notification the stream refreshes every affected channel that has a subscriber, once per
 * channel, inside one read, and sends the result to that channel's sockets: no query ever runs
 * per socket. Notifications that arrive while a refresh runs only mark their channels; one more
 * refresh then covers them all. When that read fails, each channel is refreshed in a read of its
 * own, so one channel that cannot be read never silences the others; a channel that failed waits
 * out a back-off before its next refresh, and one that fails on its own 3 times is given up.
 *
 * A channel remembers what it last pushed (the last trade's chain position, the latest candle)
 * and the indexed block its data is synced to. A notification for a block at or below the last
 * one heard is a rollback: every affected channel synced at or above that block is told to
 * resync and continues from the current tip. So is every channel when the listen connection
 * comes back, since notifications sent meanwhile are lost. A client never gets duplicates or
 * rows of a rolled-back branch without a resync before them. A listen connection that dies
 * without closing is found by the listen watchdog (`listen-watchdog.ts`), which reconnects it.
 *
 * Moderation decisions and new metadata arrive on a second channel, with no block: `markets`
 * reads the named token again and pushes its item, or `removed` once it is hidden.
 *
 * The region of a socket is decided once, at the upgrade (the geo edge already refused the
 * sanctioned countries). Where stocks are restricted, a stock-paired token's channels are
 * refused, decided on a fresh read, and `markets` pushes leave stock-paired items out.
 *
 * Each socket gets a heartbeat every 25 s; one that stops reading is closed with 1013 rather
 * than allowed to buffer without bound. Every timer, subscription and listener belongs to one
 * stream instance and is released when its socket or the stream closes.
 */
import type { Server } from 'node:http';
import type { Http2SecureServer, Http2Server } from 'node:http2';
import { createNodeWebSocket, type NodeWebSocketInit } from '@hono/node-ws';
import { createRoute } from '@hono/zod-openapi';
import { normalizeAddress } from '@starkets/chain';
import {
  CANDLE_CURRENCIES,
  CANDLE_INTERVALS,
  type CandleCurrency,
  type CandleInterval,
  MODERATION_CHANNEL,
  type Notifier,
  parseModerationNotice,
  reasonWithStack,
} from '@starkets/db';
import {
  type CandleRow,
  candleBefore,
  indexerProgress,
  type TradeKey,
  tokenRow,
  trades,
  tradesAfter,
} from '@starkets/db/queries';
import type { MiddlewareHandler } from 'hono';
import {
  DEFAULT_LISTEN_WATCHDOG_SECONDS,
  DEFAULT_STREAM_MAX_CONNECTIONS,
  DEFAULT_STREAM_SEED_CONCURRENCY,
} from './config.ts';
import { type ApiContext, nowSec } from './context.ts';
import {
  ApiError,
  type ErrorCode,
  errorBody,
  internalErrorLine,
  stocksUnavailable,
  toApiError,
} from './errors.ts';
import { type GeoTier, geoOf } from './geo.ts';
import { createListenWatchdog } from './listen-watchdog.ts';
import { isStockPaired, type ReadScope, read } from './read.ts';
import { RollingWindow } from './rolling-window.ts';
import { router } from './router.ts';
import { addressParam, enumSchema, errorResponse, internalErrorResponse } from './schemas.ts';
import { type Candle, candleItem } from './views/candle.ts';
import { type TokenItem, tokenItems } from './views/token-item.ts';
import { type Trade, tradeItem } from './views/trade.ts';

/**
 * The indexer's chain channel (its `NOTIFY_CHANNEL`). The indexer notifies on two channels, and
 * only this one carries blocks: its poller is the only sender on it, and the blocks it announces
 * only rise except on a rollback, whose block is the fork. A notification at or below the last
 * block heard is therefore read as a rollback to it, and only these notifications set `heard`
 * and feed the listen watchdog.
 *
 * The other is `MODERATION_CHANNEL` (`starkets_moderation`, from `@starkets/db`), with two
 * senders, the moderation CLI and the metadata worker, and payload `{token, action}` with no
 * block: it only makes the `markets` channel read that token again, so it can never be mistaken
 * for a rollback, and a malformed notice there is ignored rather than taken as lost
 * notifications.
 */
export const STREAM_NOTIFY_CHANNEL = 'starkets_events';

export const STREAM_PATH = '/v1/stream';
export const MAX_SUBSCRIPTIONS = 50;
/** Largest message read; larger ones get an error and the socket stays open. */
export const MAX_MESSAGE_BYTES = 4096;
/** Larger frames are not even buffered: the socket closes with 1009. */
export const MAX_FRAME_BYTES = 64 * 1024;
/** Unsent bytes a socket may hold before it is closed as too slow. */
export const MAX_BUFFERED_BYTES = 1024 * 1024;
export const PING_INTERVAL_MS = 25_000;
/** Messages a socket may have waiting for a reply. */
export const MAX_PENDING_MESSAGES = 64;
/** Trades one push carries; past this the channel resyncs instead. */
export const MAX_PUSHED_TRADES = 100;
/** Wait before a failed refresh is retried; it doubles with each failed retry, up to the max. */
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
/**
 * Failed refreshes in a row after which a channel is given up: its subscribers get
 * `channel_unavailable` and are unsubscribed. A failure counts only when it is the channel's
 * own: some other channel refreshed successfully since this channel's previous failure (for the
 * first of a streak, during the pass it failed in). A fault every channel shares (a database
 * out of memory, a broken view they all read) therefore gives up nothing, and the only
 * subscribed channel is never given up: it keeps retrying at most every `MAX_RETRY_MS`, logged
 * at the usual rate. Failures of a `SHARED_FAILURES` kind never count.
 */
export const MAX_CHANNEL_FAILURES = 3;
/** Failures of the database, not of a channel's data: retried, never counted. */
const SHARED_FAILURES: ReadonlySet<ErrorCode> = new Set(['database_unavailable', 'query_timeout']);
/** At most one failure report per this long; the ones in between are counted in the next. */
const FAILURE_LOG_MS = 60_000;
/** Passes the duration percentile covers: the most recent ones. */
export const PASS_WINDOW = 256;
/** At most one report of a malformed moderation notice per this long. */
const MODERATION_LOG_MS = 60_000;

const CLOSE_GOING_AWAY = 1001;
const CLOSE_TRY_AGAIN_LATER = 1013;
const SHUTDOWN_REASON = 'The server is shutting down; reconnect in a few seconds.';
const SLOW_REASON = 'The client is not reading fast enough; reconnect and subscribe again.';
const FULL_REASON = 'The server is at its connection limit; reconnect in a few seconds.';

const PING = JSON.stringify({ op: 'ping' });

/** The clock the stream schedules on; injected so tests drive it. */
export interface StreamTimers {
  /** The clock the timers run on, in milliseconds. */
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const systemTimers: StreamTimers = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/** What the stream needs of a WebSocket. */
export interface StreamSocket {
  send(text: string): void;
  close(code: number, reason: string): void;
  readonly bufferedAmount: number;
  /** A protocol-level ping; the peer's pong is reported with `StreamConnection.pong`. */
  ping?(): void;
  /** Tears the socket down at once, without a closing handshake. */
  terminate?(): void;
}

export interface StreamDeps {
  /** `LISTEN` on a connection of its own. */
  notifier: Notifier;
  timers?: StreamTimers;
  /** Sockets served at once; `DEFAULT_STREAM_MAX_CONNECTIONS` when absent. */
  maxConnections?: number;
  /** Subscription reads run at once; `DEFAULT_STREAM_SEED_CONCURRENCY` when absent. */
  seedConcurrency?: number;
  /**
   * How long the indexer's cursor may stand away from the last notification's block before the
   * listen connection is taken for dead and reconnected (see `listen-watchdog.ts`), in
   * milliseconds. `DEFAULT_LISTEN_WATCHDOG_SECONDS` when absent; null turns the watchdog off.
   */
  listenWatchdogMs?: number | null;
}

/** One socket's side of the stream: the transport feeds it messages and its close. */
export interface StreamConnection {
  receive(data: unknown): void;
  /** The peer answered a protocol-level ping. */
  pong(): void;
  closed(): void;
}

export interface StreamStats {
  /**
   * Whether the LISTEN on both channels is in place: false until the first listen succeeds and
   * after `close`. The driver reopens a connection that drops, and the watchdog one that went
   * silent; postgres.js does not say when its listen connection drops, so neither shows here.
   */
  listening: boolean;
  /** Listen reconnects the watchdog made that succeeded, since the stream was created. */
  watchdogReconnects: number;
  sockets: number;
  channels: number;
  /** Fan-out reads run so far. */
  refreshes: number;
  /** The block of the last notification, null before one or after notifications were lost. */
  heard: number | null;
  /** When the last notification arrived (milliseconds since the epoch), null before one. */
  heardAt: number | null;
  /** Subscription reads holding a slot. */
  seedReads: number;
  /**
   * How long the last pass took (its read and the sends, retries of a failed read included), in
   * milliseconds on the stream's clock; null before the first.
   */
  lastPassMs: number | null;
  /** The 95th percentile of the last `PASS_WINDOW` pass durations; null before the first. */
  passP95Ms: number | null;
}

export interface Stream {
  /** Starts listening for the indexer's notifications. */
  start(): Promise<void>;
  connect(socket: StreamSocket, tier: GeoTier): StreamConnection;
  /** Whether another socket may connect. */
  hasRoom(): boolean;
  /** Resolves once no refresh is running or waiting. */
  idle(): Promise<void>;
  /** Closes every socket with 1001, then stops listening. */
  close(): Promise<void>;
  readonly stats: StreamStats;
}

// ---------------------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------------------

type ChannelSpec =
  | { kind: 'markets'; name: string }
  | { kind: 'trades'; name: string; token: string }
  | {
      kind: 'candles';
      name: string;
      token: string;
      interval: CandleInterval;
      currency: CandleCurrency;
    };

const streamError = (code: ErrorCode, message: string) => new ApiError(400, code, message);

const invalidMessage = (message: string) => streamError('invalid_message', message);

const invalidChannel = () =>
  streamError(
    'invalid_channel',
    'channel must be markets, trades:<token> or candles:<token>:<interval>:<currency>; send one of those forms.',
  );

const tokenNotFound = () =>
  streamError(
    'not_found',
    'No launch token is indexed at this address; check the address or retry once its launch is indexed.',
  );

const subscriptionLimit = () =>
  streamError(
    'subscription_limit',
    `This connection already has ${MAX_SUBSCRIPTIONS} subscriptions; unsubscribe from one before subscribing to another.`,
  );

const rateLimited = () =>
  streamError(
    'rate_limited',
    `More than ${MAX_PENDING_MESSAGES} messages are waiting for a reply; wait for the replies before sending more.`,
  );

const channelUnavailable = () =>
  streamError(
    'channel_unavailable',
    `Updates for this channel failed ${MAX_CHANNEL_FAILURES} times in a row; fetch its REST data and subscribe again in a minute.`,
  );

/** An upgrade past the connection limit. */
const connectionLimit = () =>
  new ApiError(
    503,
    'connection_limit',
    'The live stream is at its connection limit; reconnect in a few seconds.',
  );

/** The answer to any request on the stream path that is not a WebSocket upgrade. */
const upgradeRequired = () =>
  new ApiError(
    426,
    'upgrade_required',
    'This endpoint only accepts WebSocket upgrades; connect with a WebSocket client.',
  );

const tokenSchema = addressParam('token');
const intervalSchema = enumSchema('interval', CANDLE_INTERVALS);
const currencySchema = enumSchema('currency', CANDLE_CURRENCIES);

/** The first issue of a failed parse, as the REST parameter of the same name reports it. */
function parsed<T>(result: { success: true; data: T } | { success: false; error: unknown }): T {
  if (result.success) return result.data;
  const issues = (result.error as { issues?: { message?: string }[] }).issues;
  throw streamError('invalid_parameter', issues?.[0]?.message ?? 'The channel is not valid.');
}

const tokenOf = (raw: string): string => normalizeAddress(parsed(tokenSchema.safeParse(raw)));

/** A channel name in canonical form: addresses as 0x and 64 lowercase hex digits. */
export function parseChannel(raw: string): ChannelSpec {
  const parts = raw.split(':');
  if (parts.some((p) => p === '')) throw invalidChannel();
  const [kind, token, interval, currency] = parts;
  if (kind === 'markets' && parts.length === 1) return { kind, name: kind };
  if (kind === 'trades' && parts.length === 2 && token !== undefined) {
    const address = tokenOf(token);
    return { kind, name: `trades:${address}`, token: address };
  }
  if (
    kind === 'candles' &&
    parts.length === 4 &&
    token !== undefined &&
    interval !== undefined &&
    currency !== undefined
  ) {
    const address = tokenOf(token);
    const i = parsed(intervalSchema.safeParse(interval));
    const c = parsed(currencySchema.safeParse(currency));
    return {
      kind,
      name: `candles:${address}:${i}:${c}`,
      token: address,
      interval: i,
      currency: c,
    };
  }
  throw invalidChannel();
}

/** A request frame: one operation on one channel. */
function parseFrame(data: unknown): { op: 'subscribe' | 'unsubscribe'; channel: string } {
  if (typeof data !== 'string') {
    throw invalidMessage('Messages must be JSON text frames; send the request as text.');
  }
  if (Buffer.byteLength(data) > MAX_MESSAGE_BYTES) {
    throw invalidMessage(
      `Messages are limited to ${MAX_MESSAGE_BYTES} bytes; send one subscribe or unsubscribe per message.`,
    );
  }
  let frame: unknown;
  try {
    frame = JSON.parse(data);
  } catch {
    frame = undefined;
  }
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
    throw invalidMessage(
      'The message is not a JSON object; send one such as {"op":"subscribe","channel":"markets"}.',
    );
  }
  const { op, channel } = frame as { op?: unknown; channel?: unknown };
  if (op !== 'subscribe' && op !== 'unsubscribe') {
    throw invalidMessage('op must be subscribe or unsubscribe; send one of those with a channel.');
  }
  if (typeof channel !== 'string') {
    throw invalidMessage(
      'channel must be a string; send markets, trades:<token> or candles:<token>:<interval>:<currency>.',
    );
  }
  return { op, channel };
}

interface Request {
  op: 'subscribe' | 'unsubscribe';
  spec: ChannelSpec;
}

/** A message read whole: the operation and its channel, or the error that answers it. */
function parseRequest(data: unknown): Request {
  const frame = parseFrame(data);
  return { op: frame.op, spec: parseChannel(frame.channel) };
}

/** Chain order of two trade positions. */
function compareKeys(a: TradeKey, b: TradeKey): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

const keyOf = (t: { blockNumber: number; txIndex: number; eventIndex: number }): TradeKey => [
  t.blockNumber,
  t.txIndex,
  t.eventIndex,
];

/** The newest candle pushed on a channel, as sent. */
interface LastCandle {
  t: number;
  json: string;
}

interface Channel {
  spec: ChannelSpec;
  subscribers: Set<Connection>;
  /** The indexed block the channel's data is synced to; a rollback to it or below resyncs. */
  synced: number;
  /** The token's quote; null for `markets`. */
  quote: string | null;
  /** `trades`: the last trade pushed, or at the subscription the latest one. */
  cursor: TradeKey | null;
  /** `candles`: the latest candle pushed, or at the subscription the latest one. */
  last: LastCandle | null;
}

interface Connection {
  socket: StreamSocket;
  tier: GeoTier;
  /** Subscribed channel names, each with the trade position the socket's pushes start after. */
  subscriptions: Map<string, { floor: TradeKey | null }>;
  queue: Promise<void>;
  pending: number;
  open: boolean;
  ping: unknown;
  /** A protocol-level ping went out and its pong has not come back. */
  awaitingPong: boolean;
}

/** What a notification asks of one channel. */
interface Mark {
  /** Resync when the channel is synced at or above this block (-Infinity: always). */
  resyncFrom: number | null;
  /** `markets`: the tokens to push; null when unknown, which makes the list resync. */
  tokens: Set<string> | null;
}

/** The current position of a channel's data: where its pushes continue from. */
interface Position {
  cursor: TradeKey | null;
  last: LastCandle | null;
}

/** A subscription's read: the tip it saw, the token's quote, where its pushes continue from. */
interface Seed {
  tip: number;
  quote: string | null;
  position: Position;
}

/**
 * What was heard while a subscription read its seed: its channel may not exist yet, so nothing
 * marks it; at the join the subscription marks it with what it missed.
 */
interface SeedWatch {
  spec: ChannelSpec;
  touched: boolean;
  resyncFrom: number | null;
  /** `markets`: the tokens named meanwhile; null once one notification named none. */
  tokens: Set<string> | null;
  /** Notifications were lost meanwhile: the channel resyncs whatever it saw. */
  lost: boolean;
}

type Outcome =
  | { kind: 'resync'; position: Position }
  | { kind: 'trades'; rows: { key: TradeKey; item: Trade }[] }
  | { kind: 'candles'; candles: Candle[]; last: LastCandle }
  | {
      kind: 'markets';
      open: TokenItem[];
      restricted: TokenItem[];
      /** Named tokens now hidden, which clients drop. */
      removed: string[];
      removedRestricted: string[];
    }
  | { kind: 'none' };

interface Note {
  block: number;
  tokens: string[] | null;
}

function parseNote(payload: string): Note | null {
  try {
    const note = JSON.parse(payload) as { block?: unknown; tokens?: unknown };
    const { block, tokens } = note;
    if (typeof block !== 'number' || !Number.isSafeInteger(block) || block < 0) return null;
    if (tokens === null) return { block, tokens: null };
    if (!Array.isArray(tokens) || tokens.some((t) => typeof t !== 'string')) return null;
    return { block, tokens: tokens as string[] };
  } catch {
    return null;
  }
}

const candleJson = (row: CandleRow): { item: Candle; json: string } => {
  const item = candleItem(row);
  return { item, json: JSON.stringify(item) };
};

/** Every bucket start is below this, so `candleBefore` with it finds the latest candle. */
const AFTER_ALL_BUCKETS = Number.MAX_SAFE_INTEGER;

// ---------------------------------------------------------------------------------------
// The stream
// ---------------------------------------------------------------------------------------

export function createStream(ctx: ApiContext, deps: StreamDeps): Stream {
  const timers = deps.timers ?? systemTimers;
  const maxConnections = deps.maxConnections ?? DEFAULT_STREAM_MAX_CONNECTIONS;
  const seedConcurrency = deps.seedConcurrency ?? DEFAULT_STREAM_SEED_CONCURRENCY;
  const watchdogMs =
    deps.listenWatchdogMs === undefined
      ? DEFAULT_LISTEN_WATCHDOG_SECONDS * 1000
      : deps.listenWatchdogMs;
  /** Reconnects a listen connection that stopped delivering without closing. */
  const watchdog =
    watchdogMs === null
      ? null
      : createListenWatchdog({
          timers,
          quietMs: watchdogMs,
          readCursor: async () =>
            (await indexerProgress(ctx.db, ctx.network.name))?.cursorBlock ?? null,
          // The notifier calls `onReconnect` once it listens again: everyone resyncs.
          reconnect: () => deps.notifier.reconnect(),
        });
  /** Subscription reads running, and those waiting for a slot. */
  let seedsRunning = 0;
  const seedQueue: ((granted: boolean) => void)[] = [];
  const connections = new Set<Connection>();
  const channels = new Map<string, Channel>();
  /** Channel names of each token. */
  const byToken = new Map<string, Set<string>>();
  const marks = new Map<string, Mark>();
  /** Subscription reads in flight. */
  const watches = new Set<SeedWatch>();
  const idlers: (() => void)[] = [];
  let unlisten: (() => Promise<void>) | null = null;
  let starting: Promise<void> | null = null;
  /** The block of the last notification: the indexer's blocks only rise, but after a rollback. */
  let heard: number | null = null;
  let heardAt: number | null = null;
  let running: Promise<void> | null = null;
  /**
   * Channels whose refresh failed: held out of passes until `due` (on the timers' clock), when
   * `timer` fires; `ms` backs off.
   */
  const backoff = new Map<string, { ms: number; due: number; timer: unknown }>();
  /** Successful channel refreshes so far: what tells a channel's own failure from a shared one. */
  let successes = 0;
  /**
   * Each failing channel's streak: its failures counted as `MAX_CHANNEL_FAILURES` says, and
   * `successes` at its last failure.
   */
  const failures = new Map<string, { count: number; seen: number }>();
  let lastReportAt = Number.NEGATIVE_INFINITY;
  let unreported = 0;
  let closed = false;
  let refreshes = 0;
  const passTimes = new RollingWindow(PASS_WINDOW);
  let lastModerationReportAt = Number.NEGATIVE_INFINITY;
  let unreportedModeration = 0;
  let reconnectQueued = false;

  // -- sending ----------------------------------------------------------------------------

  function send(conn: Connection, text: string): void {
    if (!conn.open) return;
    try {
      conn.socket.send(text);
    } catch {
      dropSlow(conn);
      return;
    }
    if (conn.socket.bufferedAmount > MAX_BUFFERED_BYTES) dropSlow(conn);
  }

  const reply = (conn: Connection, message: object) => send(conn, JSON.stringify(message));

  function replyError(conn: Connection, err: unknown, channel?: string): void {
    const apiError = toApiError(err);
    if (apiError.code === 'internal_error') {
      console.error(`stream: ${internalErrorLine(apiError, err)}`);
    }
    reply(conn, channel === undefined ? errorBody(apiError) : { channel, ...errorBody(apiError) });
  }

  // -- membership -------------------------------------------------------------------------

  function leave(conn: Connection, name: string): void {
    conn.subscriptions.delete(name);
    const channel = channels.get(name);
    if (channel === undefined) return;
    channel.subscribers.delete(conn);
    if (channel.subscribers.size > 0) return;
    channels.delete(name);
    marks.delete(name);
    failures.delete(name);
    const held = backoff.get(name);
    if (held !== undefined) {
      if (held.timer !== null) timers.clearTimeout(held.timer);
      backoff.delete(name);
    }
    if (channel.spec.kind !== 'markets') {
      const names = byToken.get(channel.spec.token);
      names?.delete(name);
      if (names?.size === 0) byToken.delete(channel.spec.token);
    }
  }

  /**
   * Forgets the socket: its heartbeat and its subscriptions. `close` sends it a close frame;
   * `terminate` then tears it down at once, for a peer that is gone or does not read (its close
   * frame would wait behind unread bytes).
   */
  function release(
    conn: Connection,
    close?: { code: number; reason: string },
    terminate = false,
  ): void {
    if (!conn.open) return;
    conn.open = false;
    timers.clearInterval(conn.ping);
    for (const name of [...conn.subscriptions.keys()]) leave(conn, name);
    connections.delete(conn);
    try {
      if (close !== undefined) conn.socket.close(close.code, close.reason);
      if (terminate) conn.socket.terminate?.();
    } catch {
      // Already closing: nothing more to release.
    }
  }

  const drop = (conn: Connection, code: number, reason: string) => release(conn, { code, reason });
  const dropSlow = (conn: Connection) =>
    release(conn, { code: CLOSE_TRY_AGAIN_LATER, reason: SLOW_REASON }, true);

  /**
   * Every `PING_INTERVAL_MS`: a socket that left the last protocol ping unanswered is gone and
   * torn down; any other gets a protocol ping and the JSON one.
   */
  function heartbeat(conn: Connection): void {
    if (conn.awaitingPong) {
      release(conn, undefined, true);
      return;
    }
    if (conn.socket.ping !== undefined) {
      try {
        conn.socket.ping();
        conn.awaitingPong = true;
      } catch {
        release(conn, undefined, true);
        return;
      }
    }
    send(conn, PING);
  }

  function join(conn: Connection, spec: ChannelSpec, seed: Seed): void {
    let channel = channels.get(spec.name);
    let floor: TradeKey | null = null;
    if (channel === undefined) {
      channel = {
        spec,
        subscribers: new Set(),
        synced: seed.tip,
        quote: seed.quote,
        cursor: seed.position.cursor,
        last: seed.position.last,
      };
      channels.set(spec.name, channel);
      if (spec.kind !== 'markets') {
        const names = byToken.get(spec.token) ?? new Set<string>();
        names.add(spec.name);
        byToken.set(spec.token, names);
      }
    } else {
      // Whatever this socket fetches next is at least as new as its seed.
      channel.synced = Math.max(channel.synced, seed.tip);
      const from = seed.position.cursor;
      if (from !== null && (channel.cursor === null || compareKeys(from, channel.cursor) > 0)) {
        floor = from;
      }
    }
    channel.subscribers.add(conn);
    conn.subscriptions.set(spec.name, { floor });
  }

  // -- reads ------------------------------------------------------------------------------

  /** Where a channel's pushes continue from, as of `scope`. */
  async function positionOf(scope: ReadScope, spec: ChannelSpec): Promise<Position> {
    if (spec.kind === 'trades') {
      const [latest] = await trades(scope.tx, spec.token, null, 1);
      return { cursor: latest === undefined ? null : keyOf(latest), last: null };
    }
    if (spec.kind === 'candles') {
      const latest = await candleBefore(scope.tx, spec, AFTER_ALL_BUCKETS);
      return {
        cursor: null,
        last: latest === null ? null : { t: latest.bucketStart, json: candleJson(latest).json },
      };
    }
    return { cursor: null, last: null };
  }

  /**
   * The subscription's read: the token, the region decision on a fresh stock set, the seed.
   * `watch` collects the notifications heard from before the read until the join. Null, without
   * a read, when the socket closed before its turn.
   */
  async function seed(conn: Connection, spec: ChannelSpec, watch: SeedWatch): Promise<Seed | null> {
    // Woken by `close()` without a slot: nothing to read, nothing to release.
    if (!(await acquireSeed())) return null;
    try {
      // The socket closed while the read waited for its slot: the slot goes to the next one.
      if (!conn.open || closed) return null;
      // Watched from before the read: anything heard after it began may be missing from it.
      watches.add(watch);
      return await seedRead(conn, spec);
    } finally {
      releaseSeed();
    }
  }

  /** Takes a read slot, waiting for one; false, holding none, when the stream closed first. */
  async function acquireSeed(): Promise<boolean> {
    if (seedsRunning < seedConcurrency) {
      seedsRunning++;
      return true;
    }
    // A slot is handed over by `releaseSeed`, still counted as running; `close()` wakes the
    // rest without one.
    return new Promise<boolean>((resolve) => seedQueue.push(resolve));
  }

  function releaseSeed(): void {
    const next = seedQueue.shift();
    if (next === undefined) seedsRunning--;
    else next(true);
  }

  function seedRead(conn: Connection, spec: ChannelSpec): Promise<Seed> {
    return read(ctx, async (scope) => {
      let quote: string | null = null;
      if (spec.kind !== 'markets') {
        const row = await tokenRow(scope.tx, spec.token);
        if (row === null) throw tokenNotFound();
        if (!conn.tier.stocks && isStockPaired(await scope.stockQuotes(), row.quote)) {
          throw stocksUnavailable();
        }
        quote = row.quote;
      }
      return { tip: scope.progress.cursorBlock, quote, position: await positionOf(scope, spec) };
    });
  }

  async function refreshTrades(scope: ReadScope, channel: Channel, token: string) {
    const rows = await tradesAfter(scope.tx, token, channel.cursor, MAX_PUSHED_TRADES + 1);
    if (rows.length > MAX_PUSHED_TRADES) {
      return { kind: 'resync', position: await positionOf(scope, channel.spec) } as const;
    }
    if (rows.length === 0) return { kind: 'none' } as const;
    // A trades channel always has its token's quote; an unknown one is an internal error.
    const decimals = scope.quoteDecimals(channel.quote ?? token);
    return {
      kind: 'trades',
      rows: rows.map((t) => ({ key: keyOf(t), item: tradeItem(t, decimals) })),
    } as const;
  }

  async function refreshCandles(
    scope: ReadScope,
    channel: Channel,
    spec: Extract<ChannelSpec, { kind: 'candles' }>,
  ): Promise<Outcome> {
    const latestRow = await candleBefore(scope.tx, spec, AFTER_ALL_BUCKETS);
    const last = channel.last;
    if (latestRow === null) {
      // The series vanished: only a rollback removes candles. Said once: from then on there is
      // nothing pushed to take back.
      return last === null
        ? { kind: 'none' }
        : { kind: 'resync', position: { cursor: null, last: null } };
    }
    const latest = candleJson(latestRow);
    const now: LastCandle = { t: latestRow.bucketStart, json: latest.json };
    if (last !== null && now.t < last.t) {
      return { kind: 'resync', position: { cursor: null, last: now } };
    }
    if (last !== null && now.t === last.t) {
      return now.json === last.json
        ? { kind: 'none' }
        : { kind: 'candles', candles: [latest.item], last: now };
    }
    // A new bucket opened: the one before it closed, maybe with changes never pushed.
    const previousRow = await candleBefore(scope.tx, spec, latestRow.bucketStart);
    const candles: Candle[] = [];
    if (previousRow !== null && (last === null || previousRow.bucketStart >= last.t)) {
      const previous = candleJson(previousRow);
      if (!(last !== null && previousRow.bucketStart === last.t && previous.json === last.json)) {
        candles.push(previous.item);
      }
    }
    candles.push(latest.item);
    return { kind: 'candles', candles, last: now };
  }

  async function refreshMarkets(
    scope: ReadScope,
    tokens: Set<string> | null,
    stocks: ReadonlySet<string>,
  ): Promise<Outcome> {
    if (tokens === null) return { kind: 'resync', position: { cursor: null, last: null } };
    const all = await tokenItems(scope, [...tokens].sort(), nowSec(ctx), ctx.ipfsGateway);
    const items = all.filter((i) => i.status !== 'hidden');
    const hidden = all.filter((i) => i.status === 'hidden');
    if (items.length === 0 && hidden.length === 0) return { kind: 'none' };
    const allowed = (i: TokenItem) => !isStockPaired(stocks, i.quote.address);
    return {
      kind: 'markets',
      open: items,
      restricted: items.filter(allowed),
      removed: hidden.map((i) => i.token),
      removedRestricted: hidden.filter(allowed).map((i) => i.token),
    };
  }

  /** One fan-out read: every marked channel's outcome, applied and sent once it committed. */
  async function refresh(batch: Map<string, Mark>): Promise<void> {
    refreshes++;
    const work = [...batch]
      .map(([name, m]) => ({ channel: channels.get(name), m }))
      .filter((w): w is { channel: Channel; m: Mark } => w.channel !== undefined);
    if (work.length === 0) return;
    const { tip, stocks, outcomes } = await read(ctx, async (scope) => {
      const stockQuotes = await scope.stockQuotes();
      const out: { channel: Channel; outcome: Outcome }[] = [];
      for (const { channel, m } of work) {
        const spec = channel.spec;
        let outcome: Outcome;
        if (m.resyncFrom !== null && m.resyncFrom <= channel.synced) {
          outcome = { kind: 'resync', position: await positionOf(scope, spec) };
        } else if (spec.kind === 'trades') {
          outcome = await refreshTrades(scope, channel, spec.token);
        } else if (spec.kind === 'candles') {
          outcome = await refreshCandles(scope, channel, spec);
        } else {
          outcome = await refreshMarkets(scope, m.tokens, stockQuotes);
        }
        out.push({ channel, outcome });
      }
      return { tip: scope.progress.cursorBlock, stocks: stockQuotes, outcomes: out };
    });
    for (const { channel, outcome } of outcomes) apply(channel, outcome, tip, stocks);
  }

  function apply(channel: Channel, outcome: Outcome, tip: number, stocks: ReadonlySet<string>) {
    const name = channel.spec.name;
    // Dropped, or dropped and joined again, while the read ran: the new channel has its own seed.
    if (channels.get(name) !== channel) return;
    channel.synced = outcome.kind === 'resync' ? tip : Math.max(channel.synced, tip);

    if (channel.quote !== null && isStockPaired(stocks, channel.quote)) {
      // The quote became a stock after the subscription: the restricted sockets leave.
      const notice = JSON.stringify({ channel: name, ...errorBody(stocksUnavailable()) });
      for (const conn of [...channel.subscribers]) {
        if (conn.tier.stocks) continue;
        send(conn, notice);
        leave(conn, name);
      }
      if (channels.get(name) !== channel) return;
    }

    switch (outcome.kind) {
      case 'none':
        return;
      case 'resync': {
        channel.cursor = outcome.position.cursor;
        channel.last = outcome.position.last;
        const text = JSON.stringify({ channel: name, op: 'resync' });
        for (const conn of [...channel.subscribers]) {
          const sub = conn.subscriptions.get(name);
          if (sub !== undefined) sub.floor = null;
          send(conn, text);
        }
        return;
      }
      case 'trades': {
        const last = outcome.rows.at(-1);
        if (last !== undefined) channel.cursor = last.key;
        const all = JSON.stringify({ channel: name, data: outcome.rows.map((r) => r.item) });
        for (const conn of [...channel.subscribers]) {
          const sub = conn.subscriptions.get(name);
          const floor = sub?.floor ?? null;
          if (floor === null) {
            send(conn, all);
            continue;
          }
          // Joined after this channel's cursor: only what is newer than its own seed.
          const rows = outcome.rows.filter((r) => compareKeys(r.key, floor) > 0);
          if (sub !== undefined && last !== undefined && compareKeys(last.key, floor) >= 0) {
            sub.floor = null;
          }
          if (rows.length > 0) {
            send(conn, JSON.stringify({ channel: name, data: rows.map((r) => r.item) }));
          }
        }
        return;
      }
      case 'candles': {
        channel.last = outcome.last;
        const text = JSON.stringify({ channel: name, data: outcome.candles });
        for (const conn of [...channel.subscribers]) send(conn, text);
        return;
      }
      case 'markets': {
        // Each payload is serialised once, whatever the number of sockets.
        const data = (items: TokenItem[]) =>
          items.length === 0 ? null : JSON.stringify({ channel: name, data: items });
        const removed = (tokens: string[]) =>
          tokens.length === 0 ? null : JSON.stringify({ channel: name, op: 'removed', tokens });
        const open = [data(outcome.open), removed(outcome.removed)];
        const restricted = [
          outcome.restricted.length === outcome.open.length ? open[0] : data(outcome.restricted),
          outcome.removedRestricted.length === outcome.removed.length
            ? open[1]
            : removed(outcome.removedRestricted),
        ];
        for (const conn of [...channel.subscribers]) {
          for (const text of conn.tier.stocks ? open : restricted) {
            if (text !== null && text !== undefined) send(conn, text);
          }
        }
        return;
      }
    }
  }

  // -- scheduling -------------------------------------------------------------------------

  function mark(name: string, resyncFrom: number | null, tokens: Set<string> | null): void {
    const current = marks.get(name);
    if (current === undefined) {
      marks.set(name, { resyncFrom, tokens });
      return;
    }
    if (resyncFrom !== null) {
      current.resyncFrom =
        current.resyncFrom === null ? resyncFrom : Math.min(current.resyncFrom, resyncFrom);
    }
    if (current.tokens === null || tokens === null) current.tokens = null;
    else for (const t of tokens) current.tokens.add(t);
  }

  /** The marks a pass may take now: those of channels not waiting out a back-off. */
  function runnable(): Map<string, Mark> {
    const out = new Map<string, Mark>();
    for (const [name, m] of marks) {
      const held = backoff.get(name);
      if (held === undefined || held.timer === null) out.set(name, m);
    }
    return out;
  }

  /**
   * Runs refreshes until no channel is marked but those backing off; one at a time, so bursts
   * coalesce. A held channel keeps its mark, merged with later notifications, until its timer.
   */
  function schedule(): void {
    if (running !== null || closed) return;
    let batch = runnable();
    if (batch.size === 0) return;
    running = (async () => {
      try {
        while (batch.size > 0 && !closed) {
          for (const name of batch.keys()) marks.delete(name);
          const started = timers.now();
          await pass(batch);
          passTimes.add(timers.now() - started);
          batch = runnable();
        }
      } finally {
        running = null;
        if (closed || runnable().size === 0) for (const resolve of idlers.splice(0)) resolve();
      }
    })();
  }

  /**
   * Refreshes `batch` in one read. When that fails, each channel is refreshed in a read of its
   * own, so one channel that cannot be read (a row no item can be built from) never silences
   * the others; when the database is unreachable, there is no point and the whole batch waits.
   * The failures are weighed once the pass is over, against every success in it.
   */
  async function pass(batch: Map<string, Mark>): Promise<void> {
    const before = successes;
    let failedOnes: [string, unknown][] = [];
    try {
      await refresh(batch);
      for (const name of batch.keys()) succeeded(name);
    } catch (err) {
      if (batch.size === 1 || toApiError(err).code === 'database_unavailable') {
        failedOnes = [...batch.keys()].map((name) => [name, err]);
      } else {
        for (const [name, m] of batch) {
          if (closed || !channels.has(name)) continue;
          try {
            await refresh(new Map([[name, m]]));
            succeeded(name);
          } catch (alone) {
            failedOnes.push([name, alone]);
          }
        }
      }
    }
    const now = timers.now();
    for (const [name, err] of failedOnes) failed(batch, name, err, before, now);
  }

  function succeeded(name: string): void {
    successes++;
    failures.delete(name);
    backoff.delete(name);
  }

  /**
   * Counts a channel's failure when it is its own (see `MAX_CHANNEL_FAILURES`; `before` is
   * `successes` when the pass began), then gives the channel up or holds it out of passes for
   * its back-off, its mark kept.
   */
  function failed(
    batch: Map<string, Mark>,
    name: string,
    err: unknown,
    before: number,
    now: number,
  ): void {
    const apiError = toApiError(err);
    report(apiError, err);
    const m = batch.get(name);
    if (m === undefined || !channels.has(name) || closed) return;
    const streak = failures.get(name);
    const own = !SHARED_FAILURES.has(apiError.code) && successes > (streak?.seen ?? before);
    const count = (streak?.count ?? 0) + (own ? 1 : 0);
    if (count >= MAX_CHANNEL_FAILURES) {
      giveUp(name);
      return;
    }
    failures.set(name, { count, seen: successes });
    // Nothing of the failed read was applied: cursors are unchanged, and the retry pushes
    // everything since.
    mark(name, m.resyncFrom, m.tokens);
    const ms = Math.min((backoff.get(name)?.ms ?? RETRY_MS / 2) * 2, MAX_RETRY_MS);
    const entry = { ms, due: now + ms, timer: null as unknown };
    entry.timer = timers.setTimeout(() => {
      entry.timer = null;
      releaseDue();
      schedule();
    }, ms);
    backoff.set(name, entry);
  }

  /** Ends every back-off that is due, so channels failing together retry in one pass. */
  function releaseDue(): void {
    const now = timers.now();
    for (const entry of backoff.values()) {
      if (entry.timer !== null && entry.due <= now) {
        timers.clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
  }

  /** Tells the channel's subscribers it stopped, and unsubscribes them. */
  function giveUp(name: string): void {
    const channel = channels.get(name);
    if (channel === undefined) return;
    const text = JSON.stringify({ channel: name, ...errorBody(channelUnavailable()) });
    for (const conn of [...channel.subscribers]) {
      send(conn, text);
      leave(conn, name);
    }
  }

  /** Logs a failed refresh, at most once per `FAILURE_LOG_MS`. */
  function report(apiError: ApiError, err: unknown): void {
    const now = ctx.nowMs();
    if (now - lastReportAt < FAILURE_LOG_MS) {
      unreported++;
      return;
    }
    lastReportAt = now;
    const more = unreported > 0 ? ` (and ${unreported} more since the last report)` : '';
    unreported = 0;
    if (apiError.code === 'internal_error') {
      console.error(`stream: refresh failed${more}: ${reasonWithStack(apiError.cause ?? err)}`);
    } else console.warn(`stream: refresh failed (${apiError.code})${more}; retrying`);
  }

  function onPayload(payload: string): void {
    if (closed) return;
    const note = parseNote(payload);
    if (note === null) {
      console.warn('stream: unreadable notification payload; resyncing every channel');
      watchdog?.heard(null);
      lost();
      return;
    }
    watchdog?.heard(note.block);
    // A block at or below the last one heard is a rollback; before any is heard, assume one.
    const resyncFrom = heard === null || note.block <= heard ? note.block : null;
    heard = note.block;
    heardAt = ctx.nowMs();
    for (const watch of watches) observe(watch, note, resyncFrom);
    if (note.tokens === null) {
      for (const name of channels.keys()) mark(name, resyncFrom, null);
    } else {
      for (const token of note.tokens) {
        for (const name of byToken.get(token) ?? []) mark(name, resyncFrom, null);
      }
      if (note.tokens.length > 0 && channels.has('markets')) {
        mark('markets', resyncFrom, new Set(note.tokens));
      }
    }
    schedule();
  }

  function observe(watch: SeedWatch, note: Note, resyncFrom: number | null): void {
    const spec = watch.spec;
    const affected =
      note.tokens === null ||
      (spec.kind === 'markets' ? note.tokens.length > 0 : note.tokens.includes(spec.token));
    if (!affected) return;
    watch.touched = true;
    if (resyncFrom !== null) {
      watch.resyncFrom =
        watch.resyncFrom === null ? resyncFrom : Math.min(watch.resyncFrom, resyncFrom);
    }
    if (watch.tokens !== null) {
      if (note.tokens === null) watch.tokens = null;
      else for (const t of note.tokens) watch.tokens.add(t);
    }
  }

  /**
   * Notifications were lost (the listen connection was down, or a payload was unreadable):
   * everyone resyncs. The block heard before is forgotten too: a rollback among the lost
   * notifications may be followed by one above it, which must still count as a rollback. The
   * price is at most one spurious resync per channel.
   */
  function lost(): void {
    if (closed) return;
    heard = null;
    for (const watch of watches) watch.lost = true;
    for (const name of channels.keys()) mark(name, Number.NEGATIVE_INFINITY, null);
    schedule();
  }

  /**
   * The listen connection came back. Both channels listen on it and both report it, one right
   * after the other: one `lost()` covers them, so each channel resyncs once. It runs before
   * anything the new connection delivers.
   */
  function onReconnect(): void {
    if (reconnectQueued) return;
    reconnectQueued = true;
    queueMicrotask(() => {
      reconnectQueued = false;
      lost();
    });
  }

  /**
   * A notice on `MODERATION_CHANNEL`: a token was hidden, flagged or cleared, or its metadata
   * changed. `markets` reads the token again, which pushes its item, or `removed` when it is now
   * hidden, each as the socket's region allows. The notice has no block: `heard`, rollbacks and
   * the watchdog are left alone. A malformed one is ignored, with one line at most a minute.
   */
  function onModeration(payload: string): void {
    if (closed) return;
    const notice = parseModerationNotice(payload);
    if (notice === null) {
      const now = ctx.nowMs();
      if (now - lastModerationReportAt < MODERATION_LOG_MS) {
        unreportedModeration++;
        return;
      }
      lastModerationReportAt = now;
      const more =
        unreportedModeration > 0 ? ` (and ${unreportedModeration} more since the last report)` : '';
      unreportedModeration = 0;
      console.warn(`stream: malformed moderation notification ignored${more}`);
      return;
    }
    // A `markets` subscription reading its seed may have missed it: it marks itself at the join.
    for (const watch of watches) {
      if (watch.spec.kind !== 'markets') continue;
      watch.touched = true;
      watch.tokens?.add(notice.token);
    }
    if (channels.has('markets')) mark('markets', null, new Set([notice.token]));
    schedule();
  }

  /** Listens on both channels; resolves to the function that stops both. */
  async function listenAll(): Promise<() => Promise<void>> {
    const stopChain = await deps.notifier.listen(STREAM_NOTIFY_CHANNEL, onPayload, onReconnect);
    try {
      const stopModeration = await deps.notifier.listen(
        MODERATION_CHANNEL,
        onModeration,
        onReconnect,
      );
      return async () => {
        await stopModeration();
        await stopChain();
      };
    } catch (err) {
      await stopChain().catch(() => {});
      throw err;
    }
  }

  // -- requests ---------------------------------------------------------------------------

  async function handle(conn: Connection, { op, spec }: Request): Promise<void> {
    // Queued by a socket that has closed since: dropped unread, so a socket that queues and
    // closes costs no read and holds no slot once it no longer counts against the cap.
    if (!conn.open || closed) return;
    if (op === 'unsubscribe') {
      leave(conn, spec.name);
      reply(conn, { channel: spec.name, op: 'unsubscribed' });
      return;
    }
    if (!conn.subscriptions.has(spec.name)) {
      if (conn.subscriptions.size >= MAX_SUBSCRIPTIONS) {
        replyError(conn, subscriptionLimit(), spec.name);
        return;
      }
      const watch: SeedWatch = {
        spec,
        touched: false,
        resyncFrom: null,
        tokens: new Set(),
        lost: false,
      };
      let seeded: Seed | null;
      try {
        seeded = await seed(conn, spec, watch);
      } catch (err) {
        watches.delete(watch);
        replyError(conn, err, spec.name);
        return;
      }
      watches.delete(watch);
      if (seeded === null || !conn.open) return;
      join(conn, spec, seeded);
      // Heard while the seed was read: the channel may not have existed to be marked.
      if (watch.lost) mark(spec.name, Number.NEGATIVE_INFINITY, null);
      else if (watch.touched) mark(spec.name, watch.resyncFrom, watch.tokens);
      schedule();
    }
    reply(conn, { channel: spec.name, op: 'subscribed' });
  }

  return {
    async start() {
      if (closed) return;
      starting ??= listenAll().then(
        async (stop) => {
          if (closed) {
            await stop();
            return;
          }
          unlisten = stop;
          watchdog?.start();
          // Nothing notified before the listen was heard: channels, and subscription reads in
          // flight whose snapshot may predate it, resync. With neither, this marks nothing.
          lost();
        },
        (err: unknown) => {
          // Not listening: a later call tries again.
          starting = null;
          throw err;
        },
      );
      await starting;
    },

    connect(socket, tier) {
      const conn: Connection = {
        socket,
        tier,
        subscriptions: new Map(),
        queue: Promise.resolve(),
        pending: 0,
        open: !closed,
        ping: null,
        awaitingPong: false,
      };
      if (closed || connections.size >= maxConnections) {
        conn.open = false;
        socket.close(
          closed ? CLOSE_GOING_AWAY : CLOSE_TRY_AGAIN_LATER,
          closed ? SHUTDOWN_REASON : FULL_REASON,
        );
        return { receive() {}, pong() {}, closed() {} };
      }
      connections.add(conn);
      conn.ping = timers.setInterval(() => heartbeat(conn), PING_INTERVAL_MS);
      return {
        receive(data) {
          if (!conn.open) return;
          // Read and checked before queueing: only small, well-formed requests wait, and a
          // malformed message is answered at once.
          let request: Request;
          try {
            request = parseRequest(data);
          } catch (err) {
            replyError(conn, err);
            return;
          }
          if (conn.pending >= MAX_PENDING_MESSAGES) {
            replyError(conn, rateLimited());
            return;
          }
          conn.pending++;
          // One request at a time per socket: their replies come in request order.
          conn.queue = conn.queue
            .then(() => handle(conn, request))
            .catch((err: unknown) => replyError(conn, err))
            .finally(() => {
              conn.pending--;
            });
        },
        pong() {
          conn.awaitingPong = false;
        },
        closed() {
          // Its queued requests are dropped as they come up (`handle` finds the socket closed).
          release(conn);
        },
      };
    },

    hasRoom() {
      return !closed && connections.size < maxConnections;
    },

    idle() {
      if (running === null && runnable().size === 0) return Promise.resolve();
      return new Promise((resolve) => idlers.push(resolve));
    },

    async close() {
      if (closed) return;
      closed = true;
      watchdog?.stop();
      for (const { timer } of backoff.values()) if (timer !== null) timers.clearTimeout(timer);
      backoff.clear();
      for (const conn of [...connections]) drop(conn, CLOSE_GOING_AWAY, SHUTDOWN_REASON);
      marks.clear();
      // Waiting subscription reads give up instead of reading.
      for (const wake of seedQueue.splice(0)) wake(false);
      await running;
      await starting?.catch(() => {});
      const stop = unlisten;
      unlisten = null;
      if (stop !== null) await stop();
      for (const resolve of idlers.splice(0)) resolve();
    },

    get stats() {
      return {
        listening: unlisten !== null,
        watchdogReconnects: watchdog?.reconnects ?? 0,
        sockets: connections.size,
        channels: channels.size,
        refreshes,
        heard,
        heardAt,
        seedReads: seedsRunning,
        lastPassMs: passTimes.last,
        passP95Ms: passTimes.percentile(95),
      };
    },
  };
}

// ---------------------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------------------

/** A stream served over `@hono/node-ws`; `injectWebSocket` hooks it into the node server. */
export interface LiveStream extends Stream {
  injectWebSocket(server: Server | Http2Server | Http2SecureServer): void;
}

/** The stream of `app`, and the middleware that upgrades its requests. */
export function liveStream(
  app: NodeWebSocketInit['app'],
  ctx: ApiContext,
  deps: StreamDeps,
): { stream: LiveStream; upgrade: MiddlewareHandler } {
  const stream = createStream(ctx, deps);
  const ws = createNodeWebSocket({ app });
  // Frames far above the message limit are refused while they arrive, not buffered whole.
  ws.wss.options.maxPayload = MAX_FRAME_BYTES;
  const upgrade = ws.upgradeWebSocket((c) => {
    const tier = geoOf(c);
    let connection: StreamConnection | null = null;
    return {
      onOpen(_event, socket) {
        const raw = socket.raw;
        connection = stream.connect(
          {
            send: (text) => socket.send(text),
            close: (code, reason) => socket.close(code, reason),
            get bufferedAmount() {
              return raw?.bufferedAmount ?? 0;
            },
            ...(raw === undefined
              ? {}
              : { ping: () => raw.ping(), terminate: () => raw.terminate() }),
          },
          tier,
        );
        raw?.on('pong', () => connection?.pong());
      },
      onMessage(event) {
        connection?.receive(event.data);
      },
      onClose() {
        connection?.closed();
        connection = null;
      },
    };
  });
  return {
    stream: Object.assign(stream, { injectWebSocket: ws.injectWebSocket }),
    upgrade: async (c, next) => {
      // Refused before the handshake: the client sees the 503 of a failed upgrade.
      if (!stream.hasRoom()) throw connectionLimit();
      return upgrade(c, next);
    },
  };
}

const DESCRIPTION = [
  'Live updates over WebSocket: upgrade-only. Any other request answers 426 `upgrade_required`.',
  '',
  'Requests, one JSON text message each: `{"op":"subscribe","channel":C}` and',
  '`{"op":"unsubscribe","channel":C}`. Channels:',
  '- `markets`: market items (the `TokenItem` of `/v1/markets`) of tokens whose data changed.',
  '  Hidden tokens never appear; flagged ones appear with their status and flags. A changed',
  '  token that is now hidden is named in `{"channel":"markets","op":"removed","tokens":[...]}`:',
  '  drop it from the list. Moderation is pushed as it happens: a token hidden is `removed`, and',
  '  a token flagged or cleared, or whose metadata (its image) arrived, is pushed as an item.',
  '- `trades:<token>`: new trades of a launch token (the `Trade` of',
  '  `/v1/tokens/{address}/trades`), oldest first in chain order, only those after the',
  '  subscription: there is no backfill.',
  '- `candles:<token>:<interval>:<currency>`: the latest candle (the `Candle` of',
  '  `/v1/tokens/{address}/ohlc`) each time it changes, after the previous candle when a new',
  '  bucket opened and the previous one changed since it was last pushed. Intervals and',
  '  currencies are those of the chart. Buckets without trades are not pushed: carry the previous',
  '  close into them, as the chart does.',
  '',
  'Addresses take any spelling; answers name channels with the address as 0x and 64 lowercase',
  'hex digits.',
  '',
  'Messages from the server:',
  '- `{"channel":C,"op":"subscribed"}` and `{"channel":C,"op":"unsubscribed"}` answer each',
  '  request, in request order. Subscribing twice is answered twice and counts once.',
  '  Unsubscribing from a channel never subscribed is answered the same, not as an error.',
  '- `{"channel":C,"data":[...]}`: the changed items, in the REST shapes above.',
  '- `{"channel":C,"op":"resync"}`: what the channel pushed may be incomplete or belong to a',
  '  rolled-back chain branch (a reorganisation, notifications lost while the server was',
  '  reconnecting to its database, more trades than one push carries, or for `markets` a change',
  '  too large to name its tokens). Fetch the REST data again; pushes continue from there.',
  `- \`{"op":"ping"}\` every ${PING_INTERVAL_MS / 1000} s. It needs no answer. A protocol-level ping`,
  '  goes with it; a connection that leaves one unanswered until the next is closed. Browsers',
  '  and WebSocket libraries answer it on their own.',
  '- `{"error":{"code":...,"message":...}}` answers a request that failed, with `channel` when',
  '  the request named a well-formed channel. The connection stays open.',
  '- `{"channel":C,"error":...}` unprompted: the server unsubscribed the connection from C.',
  '  `stocks_unavailable`: the quote of the token became a stock, and stocks are restricted in',
  `  the connection's region. \`channel_unavailable\`: updates of C failed ${MAX_CHANNEL_FAILURES} times`,
  '  in a row while other channels updated; fetch the REST data and subscribe again later. A',
  '  failure every channel shares gives up no channel: their updates resume once it ends.',
  '',
  'To follow a channel: subscribe, wait for `subscribed`, then fetch the REST data. Pushed trades',
  "whose `block_number` is at or below that response's `meta.indexed_block` are already in it.",
  'A push can briefly show data older than a REST response fetched at the same moment (the push',
  'was read just before the newest block); the next push brings it level, so the view self-heals.',
  'Keep the newer of the two by `block_number`, `t` or `meta.indexed_block`.',
  '',
  'Limits:',
  `- Messages up to ${MAX_MESSAGE_BYTES} bytes; longer ones are answered \`invalid_message\`, and`,
  `  frames over ${MAX_FRAME_BYTES / 1024} KiB close the connection with 1009.`,
  `- ${MAX_SUBSCRIPTIONS} subscriptions per connection (\`subscription_limit\`).`,
  `- ${MAX_PENDING_MESSAGES} messages awaiting an answer (\`rate_limited\`).`,
  `- A connection that leaves more than ${MAX_BUFFERED_BYTES / (1024 * 1024)} MiB unread is closed`,
  '  with 1013 and torn down. The server closes connections with 1001 when it shuts down. In',
  '  both cases, reconnect and subscribe again.',
  '- Each server process serves a bounded number of connections: past it the upgrade answers',
  '  503 `connection_limit`, and a connection that slipped past the check is closed with 1013.',
  '  Reconnect after a few seconds, with backoff. Limits per client IP are applied at the edge',
  '  (Cloudflare), not here.',
  '',
  'Regions: the upgrade from a sanctioned country is refused with 451 `region_unavailable`. The',
  'region of a connection is decided once, at the upgrade. Where stock-paired markets are',
  'restricted, and when the country is unknown, subscribing to the `trades:` or `candles:` channel',
  'of a stock-paired token is answered `stocks_unavailable` and subscribes nothing, and `markets`',
  'pushes leave stock-paired items out, `removed` included.',
  '',
  'Operators: each server process listens for the indexer on one database connection of its own,',
  '`DATABASE_LISTEN_URL` (by default `DATABASE_URL`). It must be a direct or session-mode',
  'connection: through a transaction-mode PgBouncer, LISTEN is accepted and never delivers. A',
  'listen connection that stops delivering while blocks commit is reconnected after',
  '`STREAM_LISTEN_WATCHDOG_SECONDS`, and every channel then resyncs. `GET /v1/health` reports the',
  "stream's figures.",
].join('\n');

const route = createRoute({
  method: 'get',
  path: STREAM_PATH,
  tags: ['stream'],
  summary: 'Live updates (WebSocket)',
  description: DESCRIPTION,
  responses: {
    101: { description: 'Switching to the WebSocket protocol.' },
    ...internalErrorResponse,
    426: errorResponse('The request is not a WebSocket upgrade.'),
    503: errorResponse('`connection_limit`: the server serves as many sockets as it may.'),
    451: errorResponse('`region_unavailable`: the upgrade comes from a sanctioned country.'),
  },
});

/** The stream route; without a stream every request answers 426. */
export function streamRoutes(upgrade: MiddlewareHandler | null) {
  const routes = router();
  routes.openAPIRegistry.registerPath(route);
  routes.get(STREAM_PATH, async (c, next) => {
    if (upgrade !== null && c.req.header('upgrade')?.toLowerCase() === 'websocket') {
      return upgrade(c, next);
    }
    throw upgradeRequired();
  });
  return routes;
}
