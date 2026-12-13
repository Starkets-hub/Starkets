/**
 * `GET /v1/stream`: a real WebSocket server on an ephemeral localhost port over PGlite, notified
 * with real `NOTIFY` exactly as the indexer commits. The heartbeat runs on a manual clock.
 */
import type { PGlite } from '@electric-sql/pglite';
import {
  type ClosableDb,
  type Db,
  moderationPayload,
  pools,
  swaps,
  type TokenMetadata,
  tokens,
} from '@starkets/db';
import {
  applyModeration,
  MODERATION_CHANNEL,
  NOTIFY_CHANNEL,
  notifyPayload,
} from '@starkets/indexer/testing';
import { eq, gt, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createContext } from '../src/context.ts';
import {
  createStream,
  STREAM_NOTIFY_CHANNEL,
  type StreamDeps,
  type StreamSocket,
} from '../src/stream.ts';
import {
  connect,
  type Live,
  liveStream,
  ManualTimers,
  pgliteNotifier,
  settle,
} from './stream-support.ts';
import {
  addCandle,
  addQuoteConfig,
  addReferencePool,
  addSwap,
  addToken,
  appFor,
  felt,
  freshDb,
  get,
  HOUR,
  hermes,
  IPFS_GATEWAY,
  launchPool,
  meme,
  moderate,
  NOW,
  network,
  Q128,
  STOCK,
  setIndexed,
  TRUSTED_GEO,
  USDC,
  usd,
} from './support.ts';

const A = meme(1);
const B = meme(2);
const D = meme(4);
const E = meme(5);
/** Stock-paired: quoted in the enrolled stock. */
const S = meme(9);

const STOCKS_NOTICE = 'Stock-paired markets are not available in your region.';

async function seeded() {
  const db = await freshDb();
  for (const address of [A, B, D, E]) await addToken(db, { address, sqrtRatio: Q128 });
  await addToken(db, { address: S, quote: STOCK, sqrtRatio: Q128 });
  return db;
}

/** Indexes `block` as the indexer does: rows written, cursor moved, then one notification. */
async function commit(live: Live, block: number, tokens: string[] | null) {
  await setIndexed(live.db, { cursorBlock: block, headBlock: block, updatedAt: NOW - 5 });
  await live.notify({ block, tokens });
}

const tradesOf = (token: string) => `trades:${token}`;

describe('GET /v1/stream', () => {
  it('listens on the channel the indexer notifies', () => {
    expect(STREAM_NOTIFY_CHANNEL).toBe(NOTIFY_CHANNEL);
  });

  it('answers 426 to a request that is not a WebSocket upgrade', async () => {
    const app = appFor(await freshDb());
    const res = await app.request('/v1/stream', { headers: { 'CF-IPCountry': 'SG' } });
    expect(res.status).toBe(426);
    expect(await res.json()).toEqual({
      error: {
        code: 'upgrade_required',
        message: expect.stringMatching(/^This endpoint .*WebSocket.*\.$/),
      },
    });
  });

  it('refuses the upgrade from a sanctioned country with 451 before any socket opens', async () => {
    const live = await liveStream({ db: await seeded() });
    expect(await connect(live.url, 'IR')).toEqual({ status: 451 });
    expect(await connect(live.url, 'KP')).toEqual({ status: 451 });
    expect(live.stream.stats.sockets).toBe(0);
  });
});

describe('trades', () => {
  it('pushes a new trade within 2000 ms of the notify, as the trades list shows it', async () => {
    const live = await liveStream({ db: await seeded() });
    await addSwap(live.db, { token: A, ts: NOW - 100, block: 950 });
    const c = await live.open();
    expect(await c.subscribe(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'subscribed' });

    await addSwap(live.db, { token: A, ts: NOW - 10, block: 1001, side: 'sell' });
    await setIndexed(live.db, { cursorBlock: 1001, headBlock: 1001, updatedAt: NOW - 5 });
    const sent = performance.now();
    await live.notify({ block: 1001, tokens: [A] });
    const push = await c.push(tradesOf(A), 2000);
    expect(performance.now() - sent).toBeLessThan(2000);

    // Only the trade after the subscription: no backfill, and the REST item exactly.
    const rest = await get(live.app, `/v1/tokens/${A}/trades`);
    const [newest] = rest.body.data as unknown[];
    expect(push).toEqual({ channel: tradesOf(A), data: [newest] });
  });

  it('pushes trades after the last pushed one in chain order, never reference swaps', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));

    const ref = felt(0x5eed);
    await addReferencePool(live.db, ref, A);
    const second = await addSwap(live.db, { token: A, ts: NOW - 9, block: 1001, txIndex: 1 });
    await addSwap(live.db, { token: A, ts: NOW - 9, block: 1001, txIndex: 2, pool: ref });
    const first = await addSwap(live.db, { token: A, ts: NOW - 9, block: 1001, txIndex: 0 });
    const third = await addSwap(live.db, { token: A, ts: NOW - 8, block: 1002, txIndex: 0 });
    await commit(live, 1002, [A]);
    const push = await c.push(tradesOf(A));
    expect((push.data as { tx_hash: string }[]).map((t) => t.tx_hash)).toEqual([
      first,
      second,
      third,
    ]);

    const fourth = await addSwap(live.db, { token: A, ts: NOW - 7, block: 1003 });
    await commit(live, 1003, [A]);
    const next = await c.push(tradesOf(A));
    expect((next.data as { tx_hash: string }[]).map((t) => t.tx_hash)).toEqual([fourth]);
  });

  it('pushes a socket joining a live channel only trades after its subscription', async () => {
    const live = await liveStream({ db: await seeded() });
    const early = await live.open();
    await early.subscribe(tradesOf(A));
    // Indexed, not yet notified: the channel has not pushed it, and the next socket's read sees it.
    const before = await addSwap(live.db, { token: A, ts: NOW - 9, block: 1001 });
    await setIndexed(live.db, { cursorBlock: 1001, headBlock: 1001, updatedAt: NOW - 5 });
    const late = await live.open();
    await late.subscribe(tradesOf(A));

    const after = await addSwap(live.db, { token: A, ts: NOW - 8, block: 1002 });
    await commit(live, 1002, [A]);
    const hashes = (m: { data?: unknown }) =>
      (m.data as { tx_hash: string }[]).map((t) => t.tx_hash);
    expect(hashes(await early.push(tradesOf(A)))).toEqual([before, after]);
    expect(hashes(await late.push(tradesOf(A)))).toEqual([after]);
  });

  it('sends resync instead of more than 100 trades, then pushes from there', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    for (let i = 0; i < 101; i++) {
      await addSwap(live.db, { token: A, ts: NOW - 200 + i, block: 1001, txIndex: i });
    }
    await commit(live, 1001, [A]);
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });

    const next = await addSwap(live.db, { token: A, ts: NOW - 5, block: 1002 });
    await commit(live, 1002, [A]);
    expect((await c.push(tradesOf(A))).data).toMatchObject([{ tx_hash: next }]);
  });

  it('sends nothing on a channel the client unsubscribed from', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe(tradesOf(B));
    expect(await c.unsubscribe(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'unsubscribed' });
    // Never subscribed: a no-op, not an error.
    expect(await c.unsubscribe(tradesOf(D))).toEqual({ channel: tradesOf(D), op: 'unsubscribed' });

    await addSwap(live.db, { token: A, ts: NOW - 9, block: 1001 });
    await addSwap(live.db, { token: B, ts: NOW - 9, block: 1001 });
    await commit(live, 1001, [A, B]);
    await c.push(tradesOf(B));
    await settle(live, c);
    expect(c.on(tradesOf(A))).toEqual([]);
  });
});

describe('candles', () => {
  const T0 = NOW - (NOW % HOUR);
  const TM = T0 - HOUR;
  const channel = `candles:${A}:1h:usd`;

  it('pushes the latest candle when it changes, and the previous one once it closed', async () => {
    const live = await liveStream({ db: await seeded() });
    await addCandle(live.db, { token: A, bucketStart: TM, close: usd('1') });
    const c = await live.open();
    expect(await c.subscribe(channel)).toEqual({ channel, op: 'subscribed' });
    await c.subscribe(tradesOf(A));

    const rest = async () =>
      (await get(live.app, `/v1/tokens/${A}/ohlc?interval=1h&from=${TM}&to=${T0}`)).body.data as {
        t: number;
        close: string;
      }[];
    const { candles } = await import('@starkets/db');
    const { and, eq } = await import('drizzle-orm');
    const setClose = (bucket: number, close: bigint) =>
      live.db
        .update(candles)
        .set({ closeRay: close, highRay: close })
        .where(and(eq(candles.token, A), eq(candles.bucketStart, bucket)));

    // The candle at subscription is not pushed; its change is, exactly as REST shows it.
    await setClose(TM, usd('2'));
    await commit(live, 1001, [A]);
    const first = await c.push(channel);
    expect(first).toEqual({ channel, data: [(await rest())[0]] });
    expect(first.data).toMatchObject([{ t: TM, close: '2' }]);

    // Unchanged: nothing, though the trade of the same fan-out arrives.
    await addSwap(live.db, { token: A, ts: NOW - 5, block: 1002 });
    await commit(live, 1002, [A]);
    await c.push(tradesOf(A));
    await settle(live, c);
    expect(c.on(channel)).toEqual([]);

    // A new bucket: the previous one, closed with its last change, then the new one.
    await setClose(TM, usd('3'));
    await addCandle(live.db, { token: A, bucketStart: T0, close: usd('4') });
    await commit(live, 1003, [A]);
    const rolled = await c.push(channel);
    expect(rolled).toEqual({ channel, data: await rest() });
    expect(rolled.data).toMatchObject([
      { t: TM, close: '3' },
      { t: T0, close: '4' },
    ]);

    // Only the open candle changed.
    await setClose(T0, usd('5'));
    await commit(live, 1004, [A]);
    expect(await c.push(channel)).toEqual({ channel, data: [(await rest())[1]] });
  });

  it('sends resync when the latest candle moves back a bucket or the series vanishes', async () => {
    const live = await liveStream({ db: await seeded() });
    await addCandle(live.db, { token: A, bucketStart: TM, close: usd('1') });
    await addCandle(live.db, { token: A, bucketStart: T0, close: usd('2') });
    const c = await live.open();
    await c.subscribe(channel);
    await c.subscribe(tradesOf(A));
    const { candles } = await import('@starkets/db');
    const { and, eq } = await import('drizzle-orm');

    await live.db.delete(candles).where(and(eq(candles.token, A), eq(candles.bucketStart, T0)));
    await commit(live, 1001, [A]);
    expect(await c.push(channel)).toEqual({ channel, op: 'resync' });

    await live.db.delete(candles).where(eq(candles.token, A));
    await commit(live, 1002, [A]);
    expect(await c.push(channel)).toEqual({ channel, op: 'resync' });

    // Still empty: nothing more to say.
    await addSwap(live.db, { token: A, ts: NOW - 5, block: 1003 });
    await commit(live, 1003, [A]);
    await c.push(tradesOf(A));
    await settle(live, c);
    expect(c.on(channel)).toEqual([]);
  });

  it('validates interval and currency as the chart endpoint does', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    const ohlc = async (query: string) =>
      ((await get(live.app, `/v1/tokens/${A}/ohlc?${query}`)).body.error as { message: string })
        .message;

    expect(await c.subscribe(`candles:${A}:2h:usd`)).toEqual({
      error: { code: 'invalid_parameter', message: await ohlc('interval=2h') },
    });
    expect(await c.subscribe(`candles:${A}:1h:eur`)).toEqual({
      error: { code: 'invalid_parameter', message: await ohlc('currency=eur') },
    });
  });
});

describe('markets', () => {
  it('pushes the updated market item, as the market list shows it', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    expect(await c.subscribe('markets')).toEqual({ channel: 'markets', op: 'subscribed' });

    await addSwap(live.db, { token: A, ts: NOW - 9, block: 1001, volumeUsdRay: usd('12.5') });
    await commit(live, 1001, [A]);
    const push = await c.push('markets');
    const list = (await get(live.app, '/v1/markets?limit=100')).body.data as { token: string }[];
    expect(push).toEqual({ channel: 'markets', data: [list.find((i) => i.token === A)] });
    expect(push.data).toMatchObject([{ token: A, volume_24h_usd: '12.5', trades_24h: 1 }]);
  });

  it('leaves hidden tokens out, says they were removed, and shows flagged ones', async () => {
    const db = await seeded();
    await moderate(db, A, 'hidden');
    await moderate(db, B, 'flagged');
    const live = await liveStream({ db });
    const open = await live.open('SG');
    const us = await live.open('US');
    await open.subscribe('markets');
    await us.subscribe('markets');

    await commit(live, 1001, [A, B, D]);
    const push = await open.push('markets');
    expect((push.data as { token: string }[]).map((i) => i.token)).toEqual([B, D]);
    expect(push.data).toMatchObject([{ token: B, status: 'flagged', flags: [] }, { token: D }]);
    // A client may hold the hidden token from an earlier push or fetch: it drops it.
    expect(await open.push('markets')).toEqual({ channel: 'markets', op: 'removed', tokens: [A] });

    // Hidden and stock-paired: only clients that could have it are told.
    await moderate(db, S, 'hidden');
    await commit(live, 1002, [D, S]);
    expect((await open.push('markets')).data).toMatchObject([{ token: D }]);
    expect(await open.push('markets')).toEqual({ channel: 'markets', op: 'removed', tokens: [S] });
    expect((await us.push('markets')).data).toMatchObject([{ token: B }, { token: D }]);
    expect(await us.push('markets')).toEqual({ channel: 'markets', op: 'removed', tokens: [A] });
    expect((await us.push('markets')).data).toMatchObject([{ token: D }]);
    await settle(live, us);
    expect(us.on('markets')).toEqual([]);
  });

  it('leaves stock-paired items out for a client where stocks are restricted', async () => {
    const live = await liveStream({ db: await seeded() });
    const open = await live.open('SG');
    const us = await live.open('US');
    await open.subscribe('markets');
    await us.subscribe('markets');

    await commit(live, 1001, [A, S]);
    expect((await open.push('markets')).data).toMatchObject([{ token: A }, { token: S }]);
    expect((await us.push('markets')).data).toMatchObject([{ token: A }]);

    // A notification of stock-paired tokens alone sends the restricted client nothing.
    await commit(live, 1002, [S]);
    expect((await open.push('markets')).data).toMatchObject([{ token: S }]);
    await commit(live, 1003, [A]);
    expect((await us.push('markets')).data).toMatchObject([{ token: A }]);
    expect(us.on('markets')).toEqual([]);
  });
});

describe('moderation notifications', () => {
  const removed = (tokens: string[]) => ({ channel: 'markets', op: 'removed', tokens });

  /** The moderation CLI's write, with its notice sent on commit. */
  const moderateLive = (
    live: Live,
    token: string,
    action: 'hidden' | 'flagged' | 'clear' | 'refetch',
  ) => applyModeration(live.db, { token, action, reason: 'test' }, NOW);

  /** The metadata worker's write: the metadata, and its notice in the same transaction. */
  async function storeMetadata(db: Db, token: string, metadata: TokenMetadata) {
    await db.transaction(async (tx) => {
      await tx.update(tokens).set({ metadata }).where(eq(tokens.address, token));
      const payload = moderationPayload({ token, action: 'metadata' });
      await tx.execute(sql`select pg_notify(${MODERATION_CHANNEL}, ${payload})`);
    });
  }

  const marketItem = async (live: Live, token: string) => {
    const list = (await get(live.app, '/v1/markets?limit=100')).body.data as { token: string }[];
    return list.find((i) => i.token === token);
  };

  it('tells markets subscribers a hidden token is removed, naming it only where they could have it', async () => {
    const live = await liveStream({ db: await seeded() });
    const open = await live.open('SG');
    const us = await live.open('US');
    await open.subscribe('markets');
    await us.subscribe('markets');

    await moderateLive(live, A, 'hidden');
    expect(await open.push('markets')).toEqual(removed([A]));
    expect(await us.push('markets')).toEqual(removed([A]));

    // Stock-paired: the restricted client never had it, so it is never named there.
    await moderateLive(live, S, 'hidden');
    expect(await open.push('markets')).toEqual(removed([S]));
    await settle(live, us);
    await settle(live, open);
    expect(us.on('markets')).toEqual([]);
    expect(open.on('markets')).toEqual([]);
    // No block came with them: the chain state is untouched.
    expect(live.stream.stats).toMatchObject({ heard: null, heardAt: null });
  });

  it('pushes the item, as the market list shows it, when a token is flagged or cleared', async () => {
    const live = await liveStream({ db: await seeded() });
    const open = await live.open('SG');
    const us = await live.open('US');
    await open.subscribe('markets');
    await us.subscribe('markets');

    await moderateLive(live, B, 'flagged');
    const push = await open.push('markets');
    expect(push).toEqual({ channel: 'markets', data: [await marketItem(live, B)] });
    expect(push.data).toMatchObject([{ token: B, status: 'flagged' }]);
    expect(await us.push('markets')).toEqual(push);

    // Hidden, then cleared: the token comes back as a visible item.
    await moderateLive(live, B, 'hidden');
    expect(await open.push('markets')).toEqual(removed([B]));
    expect(await us.push('markets')).toEqual(removed([B]));
    await moderateLive(live, B, 'clear');
    expect((await open.push('markets')).data).toMatchObject([{ token: B, status: 'visible' }]);
    expect((await us.push('markets')).data).toMatchObject([{ token: B, status: 'visible' }]);

    // A stock-paired token: only the client allowed stocks gets its item.
    await moderateLive(live, S, 'flagged');
    expect((await open.push('markets')).data).toMatchObject([{ token: S, status: 'flagged' }]);
    await settle(live, us);
    expect(us.on('markets')).toEqual([]);
  });

  it('pushes the item again once the metadata worker stored metadata or a refetch was queued', async () => {
    const db = await seeded();
    await db
      .update(tokens)
      .set({ flags: ['metadata_unavailable'] })
      .where(eq(tokens.address, D));
    const live = await liveStream({ db });
    const c = await live.open();
    await c.subscribe('markets');

    const cid = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
    await storeMetadata(db, A, { description: 'gm', image: `ipfs://${cid}/a.png` });
    const push = await c.push('markets');
    expect(push).toEqual({ channel: 'markets', data: [await marketItem(live, A)] });
    expect(push.data).toMatchObject([{ token: A, image: `${IPFS_GATEWAY}${cid}/a.png` }]);

    await moderateLive(live, D, 'refetch');
    expect((await c.push('markets')).data).toMatchObject([{ token: D, flags: [] }]);
    expect(live.stream.stats.heard).toBeNull();
  });

  it('ignores a malformed notice with one rate-limited line, and never resyncs for it', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe('markets');
    await commit(live, 1001, [A]);
    await c.push('markets');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const payload of [
      'not a payload',
      JSON.stringify({ token: A, action: 'deleted' }),
      JSON.stringify({ token: A, action: 'hidden', block: 999 }),
      JSON.stringify({ token: '0xabc', action: 'hidden' }),
    ]) {
      await live.db.execute(sql`select pg_notify(${MODERATION_CHANNEL}, ${payload})`);
    }
    await settle(live, c);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/moderation notification.*ignored/));
    warn.mockRestore();
    expect(c.on('markets')).toEqual([]);
    expect(c.on(tradesOf(A))).toEqual([]);
    expect(live.stream.stats.heard).toBe(1001);

    // Nothing was taken as lost: the next block pushes its trade, with no resync before it.
    const trade = await addSwap(live.db, { token: A, ts: NOW - 5, block: 1002 });
    await commit(live, 1002, [A]);
    expect(await c.push(tradesOf(A))).toEqual({
      channel: tradesOf(A),
      data: [expect.objectContaining({ tx_hash: trade })],
    });
  });

  it('leaves rollback detection to the chain channel: notices between blocks change nothing', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe('markets');
    for (const block of [1001, 1002, 1003]) {
      await addSwap(live.db, { token: A, ts: NOW - 40 + (block - 1000), block });
    }
    await commit(live, 1003, [A]);
    expect((await c.push(tradesOf(A))).data).toHaveLength(3);
    await c.push('markets');
    const { heardAt } = live.stream.stats;

    await moderateLive(live, A, 'flagged');
    await storeMetadata(live.db, A, { image: 'https://img.example/a.png' });
    expect((await c.push('markets')).data).toMatchObject([{ token: A, status: 'flagged' }]);
    expect((await c.push('markets')).data).toMatchObject([
      { token: A, image: expect.stringContaining('img.example') },
    ]);
    expect(live.stream.stats).toMatchObject({ heard: 1003, heardAt });

    // The next block is no rollback: its trade arrives without a resync.
    const next = await addSwap(live.db, { token: A, ts: NOW - 30, block: 1004 });
    await commit(live, 1004, [A]);
    expect((await c.push(tradesOf(A))).data).toMatchObject([{ tx_hash: next }]);

    // A rollback still is one.
    await moderateLive(live, A, 'clear');
    await c.push('markets');
    await live.db.delete(swaps).where(gt(swaps.blockNumber, 1002));
    await commit(live, 1002, null);
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });
  });

  it('applies a notice heard while a markets subscription read its seed', async () => {
    const db = await seeded();
    const g = gated(db);
    const { stream } = await directStream(g.db);
    const socket = stub(0);
    const connection = stream.connect(socket, OPEN_TIER);
    const hold = g.hold();
    connection.receive(JSON.stringify({ op: 'subscribe', channel: 'markets' }));
    await hold.reached;

    await applyModeration(db, { token: A, action: 'hidden', reason: 'r' }, NOW);
    // Delivered in order: once this chain notice is heard, the moderation one was too.
    await notifyRaw(db, 1000, []);
    await vi.waitFor(() => expect(stream.stats.heard).toBe(1000));
    hold.release();
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(2));
    await stream.idle();
    expect(socket.sent.map((m) => JSON.parse(m))).toEqual([
      { channel: 'markets', op: 'subscribed' },
      removed([A]),
    ]);
    await stream.close();
  });

  it('resyncs each channel once when the listen connection comes back, on both channels', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe('markets');
    expect(live.notifier.listening).toBe(2);

    await live.notifier.reconnect();
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });
    expect(await c.push('markets')).toEqual({ channel: 'markets', op: 'resync' });
    await settle(live, c);
    expect(c.on(tradesOf(A))).toEqual([]);
    expect(c.on('markets')).toEqual([]);
  });
});

describe('notifications', () => {
  it('refreshes every subscribed channel when the payload names no tokens', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    for (const ch of [tradesOf(A), tradesOf(B), 'markets']) await c.subscribe(ch);

    await addSwap(live.db, { token: A, ts: NOW - 9, block: 1001 });
    await addSwap(live.db, { token: B, ts: NOW - 9, block: 1001 });
    await commit(live, 1001, null);
    expect((await c.push(tradesOf(A))).data).toHaveLength(1);
    expect((await c.push(tradesOf(B))).data).toHaveLength(1);
    // The list cannot be pushed whole: the client refetches it.
    expect(await c.push('markets')).toEqual({ channel: 'markets', op: 'resync' });
  });

  it('sends resync after a reorg to channels that pushed at or above the fork', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe(tradesOf(B));

    await addSwap(live.db, { token: A, ts: NOW - 9, block: 1001 });
    await commit(live, 1001, [A]);
    await c.push(tradesOf(A));
    await addSwap(live.db, { token: A, ts: NOW - 8, block: 1002 });
    await commit(live, 1002, [A]);
    await c.push(tradesOf(A));

    // The indexer rolls back above 1001 and says so with `tokens: null`.
    await live.db.delete(swaps).where(gt(swaps.blockNumber, 1001));
    await commit(live, 1001, null);
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });

    // The new branch: only its own trade, never one of the rolled-back branch again.
    const replacement = await addSwap(live.db, { token: A, ts: NOW - 7, block: 1002 });
    await addSwap(live.db, { token: B, ts: NOW - 7, block: 1002 });
    await commit(live, 1002, [A, B]);
    expect((await c.push(tradesOf(A))).data).toMatchObject([{ tx_hash: replacement }]);
    // B pushed nothing past block 1000, below the fork: no resync, its trade arrives.
    expect((await c.push(tradesOf(B))).data).toHaveLength(1);
    expect(c.on(tradesOf(B))).toEqual([]);
  });

  it('sends resync to every subscribed channel when the listen connection comes back', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe('markets');

    live.notifier.reconnect();
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });
    expect(await c.push('markets')).toEqual({ channel: 'markets', op: 'resync' });

    const later = await addSwap(live.db, { token: A, ts: NOW - 7, block: 1001 });
    await commit(live, 1001, [A]);
    expect((await c.push(tradesOf(A))).data).toMatchObject([{ tx_hash: later }]);
  });

  it('resyncs on a rollback after a reconnect, even above the block heard before', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await addSwap(live.db, { token: A, ts: NOW - 30, block: 1001 });
    await commit(live, 1001, [A]);
    await c.push(tradesOf(A));

    // 1002 to 1010 are indexed while the listen connection is down: their notifications are lost.
    for (let block = 1002; block <= 1010; block++) {
      await addSwap(live.db, { token: A, ts: NOW - 30 + (block - 1001), block });
    }
    await setIndexed(live.db, { cursorBlock: 1010, headBlock: 1010, updatedAt: NOW - 5 });
    live.notifier.reconnect();
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });
    await live.stream.idle();

    // A rollback to 1005: above the 1001 heard before the loss, below what the resync reseeded.
    await live.db.delete(swaps).where(gt(swaps.blockNumber, 1005));
    await commit(live, 1005, null);
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });
  });

  it('resyncs every channel on an unreadable payload, then on a rollback above it', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe('markets');
    await commit(live, 1001, [A]);
    await c.push('markets');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await setIndexed(live.db, { cursorBlock: 1010, headBlock: 1010, updatedAt: NOW - 5 });
    await live.db.execute(sql`select pg_notify(${NOTIFY_CHANNEL}, 'not a payload')`);
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });
    expect(await c.push('markets')).toEqual({ channel: 'markets', op: 'resync' });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/unreadable/));
    warn.mockRestore();
    await live.stream.idle();

    await commit(live, 1005, null);
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });
  });

  it('coalesces a burst of notifications into at most two refreshes', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    const before = live.stream.stats.refreshes;

    const blocks = [1001, 1002, 1003, 1004, 1005];
    for (const block of blocks) await addSwap(live.db, { token: A, ts: NOW - 9, block });
    await setIndexed(live.db, { cursorBlock: 1005, headBlock: 1005, updatedAt: NOW - 5 });
    await live.notify(...blocks.map((block) => ({ block, tokens: [A] })));

    const pushed: { block_number: number }[] = [];
    while (pushed.length < blocks.length) {
      pushed.push(...((await c.push(tradesOf(A))).data as { block_number: number }[]));
    }
    await live.stream.idle();
    expect(pushed.map((t) => t.block_number)).toEqual(blocks);
    const refreshes = live.stream.stats.refreshes - before;
    expect(refreshes).toBeGreaterThanOrEqual(1);
    expect(refreshes).toBeLessThanOrEqual(2);
  });
});

describe('subscriptions', () => {
  it('refuses a stock-paired channel where stocks are restricted, and subscribes nothing', async () => {
    const live = await liveStream({ db: await seeded() });
    for (const country of ['US', 'DE', null]) {
      const c = await live.open(country);
      for (const channel of [tradesOf(S), `candles:${S}:1h:usd`]) {
        expect(await c.subscribe(channel)).toEqual({
          channel,
          error: { code: 'stocks_unavailable', message: STOCKS_NOTICE },
        });
      }
      expect(await c.subscribe(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'subscribed' });
    }
    const open = await live.open('SG');
    expect(await open.subscribe(tradesOf(S))).toEqual({ channel: tradesOf(S), op: 'subscribed' });
    expect(live.stream.stats.channels).toBe(2);
  });

  it('cuts restricted sockets off a channel whose quote became a stock, and keeps the rest', async () => {
    const live = await liveStream({ db: await seeded() });
    const open = await live.open('SG');
    const us = await live.open('US');
    for (const c of [open, us]) {
      await c.subscribe(tradesOf(A));
      await c.subscribe('markets');
    }

    // The QuoteRegistry now lists USDC, A's quote, as a stock.
    await addQuoteConfig(live.db, USDC, {
      event: 'executed',
      isStock: true,
      enabled: true,
      block: 1001,
    });
    const trade = await addSwap(live.db, { token: A, ts: NOW - 5, block: 1001 });
    await commit(live, 1001, [A]);
    expect(await us.next((m) => m.channel === tradesOf(A))).toEqual({
      channel: tradesOf(A),
      error: { code: 'stocks_unavailable', message: STOCKS_NOTICE },
    });
    expect((await open.push(tradesOf(A))).data).toMatchObject([{ tx_hash: trade }]);
    expect((await open.push('markets')).data).toMatchObject([{ token: A }]);

    // Unsubscribed: later trades do not reach it, and markets leaves out every USDC-quoted token.
    await addSwap(live.db, { token: A, ts: NOW - 4, block: 1002 });
    await commit(live, 1002, [A, B]);
    await open.push(tradesOf(A));
    await settle(live, us);
    expect(us.on(tradesOf(A))).toEqual([]);
    expect(us.on('markets').map((m) => m.data)).toEqual([]);
  });

  it('refuses the 51st distinct subscription; duplicates count once', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    const channels = ['markets'];
    for (const token of [A, B, D, E]) {
      channels.push(tradesOf(token));
      for (const interval of ['1m', '5m', '15m', '1h', '4h', '1d']) {
        for (const currency of ['quote', 'usd']) {
          channels.push(`candles:${token}:${interval}:${currency}`);
        }
      }
    }
    for (const [i, channel] of channels.slice(0, 50).entries()) {
      expect(await c.subscribe(channel)).toEqual({ channel, op: 'subscribed' });
      if (i === 10) expect(await c.subscribe('markets')).toMatchObject({ op: 'subscribed' });
    }
    const extra = channels[50] as string;
    expect(await c.subscribe(extra)).toEqual({
      channel: extra,
      error: {
        code: 'subscription_limit',
        message: expect.stringMatching(/^This connection already has 50 subscriptions; .+\.$/),
      },
    });
    await c.unsubscribe('markets');
    expect(await c.subscribe(extra)).toEqual({ channel: extra, op: 'subscribed' });
  });

  it('closes the connection with 1009 on a frame over 64 KiB, before reading it', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    c.send('x'.repeat(64 * 1024 + 1));
    expect((await c.closed).code).toBe(1009);
    await vi.waitFor(() => expect(live.stream.stats.sockets).toBe(0));
  });

  it('answers every bad frame with one error and keeps the socket open', async () => {
    const live = await liveStream({ db: await seeded() });
    const c = await live.open();
    const code = async (frame: unknown) => {
      const reply = await c.request(frame);
      expect(reply.error?.message).toMatch(/^[A-Za-z].*; .+\.$/);
      return reply.error?.code;
    };

    expect(await code('x'.repeat(4097))).toBe('invalid_message');
    expect(await code('{"op":"subscribe",')).toBe('invalid_message');
    expect(await code('[]')).toBe('invalid_message');
    expect(await code({ op: 'publish', channel: 'markets' })).toBe('invalid_message');
    expect(await code({ op: 'subscribe' })).toBe('invalid_message');
    expect(await code({ op: 'subscribe', channel: 'prices' })).toBe('invalid_channel');
    expect(await code({ op: 'subscribe', channel: 'trades:' })).toBe('invalid_channel');
    expect(await code({ op: 'subscribe', channel: `trades:${A}:1h` })).toBe('invalid_channel');
    expect(await code({ op: 'unsubscribe', channel: 'markets:x' })).toBe('invalid_channel');
    expect(await code({ op: 'subscribe', channel: 'trades:0xZZ' })).toBe('invalid_parameter');
    expect(await code({ op: 'subscribe', channel: `trades:0x${'f'.repeat(64)}` })).toBe(
      'invalid_parameter',
    );
    expect(await c.subscribe(tradesOf(felt(0x123)))).toEqual({
      channel: tradesOf(felt(0x123)),
      error: { code: 'not_found', message: expect.stringMatching(/^No launch token .+\.$/) },
    });
    c.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    expect((await c.next((m) => m.error !== undefined)).error?.code).toBe('invalid_message');

    // A frame of exactly 4096 bytes is read; any spelling of the address is one channel.
    const padded = JSON.stringify({ op: 'subscribe', channel: tradesOf(A.replace('0x0', '0x')) });
    const exact = `${padded.slice(0, -1)}${' '.repeat(4096 - padded.length)}}`;
    expect(Buffer.byteLength(exact)).toBe(4096);
    expect(await c.request(exact)).toEqual({ channel: tradesOf(A), op: 'subscribed' });
    expect(live.stream.stats.sockets).toBe(1);
  });
});

describe('connection lifecycle', () => {
  it('pings every socket every 25 seconds', async () => {
    const timers = new ManualTimers();
    const live = await liveStream({ db: await seeded(), timers });
    const one = await live.open();
    const two = await live.open();
    timers.advance(25_000);
    expect(await one.next()).toEqual({ op: 'ping' });
    expect(await two.next()).toEqual({ op: 'ping' });
    timers.advance(24_999);
    await one.subscribe('markets');
    expect(one.inbox).toEqual([]);
    timers.advance(1);
    expect(await one.next()).toEqual({ op: 'ping' });
  });

  it('cleans up every timer, subscription and listener on close', async () => {
    const timers = new ManualTimers();
    const live = await liveStream({ db: await seeded(), timers });
    const one = await live.open();
    const two = await live.open();
    await one.subscribe(tradesOf(A));
    await two.subscribe('markets');
    expect(live.stream.stats).toMatchObject({ sockets: 2, channels: 2 });
    expect(timers.active).toBe(2);

    one.close();
    await vi.waitFor(() => expect(live.stream.stats).toMatchObject({ sockets: 1, channels: 1 }));
    expect(timers.active).toBe(1);

    await live.stream.close();
    expect(await two.closed).toEqual({
      code: 1001,
      reason: expect.stringMatching(/shutting down/),
    });
    expect(live.stream.stats).toMatchObject({ sockets: 0, channels: 0 });
    expect(timers.active).toBe(0);
    expect(live.notifier.listening).toBe(0);
  });

  it('closes a socket that stops reading with 1013 and frees it, without holding up others', async () => {
    const { stream, timers, notifier } = await directStream(await seeded());
    const slow = stub(1024 * 1024 + 1);
    const fast = stub(10);
    stream.connect(slow, OPEN_TIER);
    const fastConnection = stream.connect(fast, OPEN_TIER);

    timers.advance(25_000);
    expect(slow.closes).toEqual([[1013, expect.stringMatching(/reading/)]]);
    // Its close frame waits behind the unread bytes: the socket is torn down at once.
    expect(slow.terminated).toBe(1);
    expect(fast.sent).toEqual(['{"op":"ping"}']);
    expect(stream.stats.sockets).toBe(1);
    fastConnection.pong();
    timers.advance(25_000);
    expect(slow.sent).toHaveLength(1);
    expect(fast.sent).toHaveLength(2);

    await stream.close();
    expect(fast.closes).toEqual([[1001, expect.stringMatching(/shutting down/)]]);
    expect(timers.active).toBe(0);
    expect(notifier.listening).toBe(0);
  });

  it('pings at the protocol level and drops a socket that missed one pong', async () => {
    const { stream, timers } = await directStream(await seeded());
    const quiet = stub(0);
    const lively = stub(0);
    stream.connect(quiet, OPEN_TIER);
    const livelyConnection = stream.connect(lively, OPEN_TIER);

    timers.advance(25_000);
    expect([quiet.pings, lively.pings]).toEqual([1, 1]);
    expect(quiet.sent).toEqual(['{"op":"ping"}']);
    livelyConnection.pong();
    timers.advance(24_999);
    expect(quiet.terminated).toBe(0);

    // A whole interval without a pong: the peer is gone, and its socket is torn down.
    timers.advance(1);
    expect(quiet.terminated).toBe(1);
    expect(quiet.closes).toEqual([]);
    expect([quiet.pings, lively.pings]).toEqual([1, 2]);
    expect(stream.stats.sockets).toBe(1);
    expect(timers.active).toBe(1);
    await stream.close();
  });

  it('retries a refresh the database failed, then pushes everything since', async () => {
    const db = await seeded();
    let failures = 0;
    let failNext = false;
    // The next transaction fails as an unreachable database would.
    const flaky = new Proxy(db, {
      get(target, property) {
        if (property === 'transaction' && failNext) {
          failNext = false;
          failures++;
          return () => Promise.reject(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }));
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const { stream, timers } = await directStream(flaky);
    const socket = stub(0);
    const connection = stream.connect(socket, OPEN_TIER);
    connection.receive(JSON.stringify({ op: 'subscribe', channel: tradesOf(A) }));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    failNext = true;
    const trade = await addSwap(db, { token: A, ts: NOW - 9, block: 1001 });
    await setIndexed(db, { cursorBlock: 1001, headBlock: 1001, updatedAt: NOW - 5 });
    await db.execute(sql`select pg_notify(${NOTIFY_CHANNEL}, ${notifyPayload(1001, [A])})`);
    await vi.waitFor(() => expect(failures).toBe(1));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/database_unavailable/));
    warn.mockRestore();
    expect(socket.sent).toHaveLength(1);

    timers.advance(2_000);
    await stream.idle();
    expect(JSON.parse(socket.sent[1] ?? '{}')).toMatchObject({
      channel: tradesOf(A),
      data: [{ tx_hash: trade }],
    });
    await stream.close();
  });
});

describe('capacity', () => {
  it('refuses upgrades past the connection limit with 503, and closes extras with 1013', async () => {
    const live = await liveStream({ db: await seeded(), stream: { maxConnections: 2 } });
    await live.open();
    await live.open();
    expect(await connect(live.url)).toEqual({ status: 503 });
    expect(live.stream.stats.sockets).toBe(2);

    // A socket that got past the upgrade check while others opened is closed at once.
    const extra = stub(0);
    live.stream.connect(extra, OPEN_TIER);
    expect(extra.closes).toEqual([[1013, expect.stringMatching(/connection limit/)]]);
    expect(live.stream.stats.sockets).toBe(2);
  });

  it('runs at most the configured number of subscription reads at once', async () => {
    const g = gated(await seeded());
    const { stream } = await directStream(g.db, { seedConcurrency: 2 });
    const release = g.holdEvery();
    const sockets = [stub(0), stub(0), stub(0), stub(0)];
    for (const [i, socket] of sockets.entries()) {
      stream
        .connect(socket, OPEN_TIER)
        .receive(JSON.stringify({ op: 'subscribe', channel: tradesOf([A, B, D, E][i] ?? A) }));
    }
    await vi.waitFor(() => expect(g.counts.inFlight).toBe(2));
    // Two more are waiting for a slot, not reading.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(g.counts.inFlight).toBe(2);

    release();
    await vi.waitFor(() => {
      for (const socket of sockets) expect(socket.sent).toHaveLength(1);
    });
    expect(g.counts.maxInFlight).toBe(2);
    expect(sockets.map((s) => JSON.parse(s.sent[0] ?? '{}').op)).toEqual(
      Array(4).fill('subscribed'),
    );
    await stream.close();
  });

  it('drops the queued requests of a closed socket, so its reads never take a slot', async () => {
    const g = gated(await seeded());
    const { stream } = await directStream(g.db, { seedConcurrency: 1 });
    const release = g.holdEvery();
    const subscribe = (channel: string) => JSON.stringify({ op: 'subscribe', channel });
    // The first socket's read holds the only slot; two more of its requests wait behind it.
    const first = stream.connect(stub(0), OPEN_TIER);
    first.receive(subscribe(tradesOf(A)));
    await vi.waitFor(() => expect(g.counts.inFlight).toBe(1));
    first.receive(subscribe(tradesOf(B)));
    first.receive(subscribe(tradesOf(D)));
    // Another socket's read waits for the slot.
    const waiting = stream.connect(stub(0), OPEN_TIER);
    waiting.receive(subscribe(tradesOf(E)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    first.closed();
    waiting.closed();

    const live = stub(0);
    stream.connect(live, OPEN_TIER).receive(subscribe(tradesOf(B)));
    release();
    await vi.waitFor(() => expect(live.sent).toHaveLength(1));
    expect(JSON.parse(live.sent[0] ?? '{}')).toEqual({ channel: tradesOf(B), op: 'subscribed' });
    await stream.idle();
    // The read in flight at the close, then the live socket's: nothing for the closed ones.
    expect(g.counts.total).toBe(2);
    expect(stream.stats.seedReads).toBe(0);
    expect(stream.stats.channels).toBe(1);
    await stream.close();
  });

  it('frees every read slot at shutdown, waiting reads included', async () => {
    const g = gated(await seeded());
    const { stream } = await directStream(g.db, { seedConcurrency: 1 });
    const release = g.holdEvery();
    stream
      .connect(stub(0), OPEN_TIER)
      .receive(JSON.stringify({ op: 'subscribe', channel: 'markets' }));
    await vi.waitFor(() => expect(g.counts.inFlight).toBe(1));
    stream
      .connect(stub(0), OPEN_TIER)
      .receive(JSON.stringify({ op: 'subscribe', channel: tradesOf(A) }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.stats.seedReads).toBe(1);

    const closing = stream.close();
    release();
    await closing;
    await vi.waitFor(() => expect(g.counts.inFlight).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.stats.seedReads).toBe(0);
    expect(g.counts.total).toBe(1);
  });

  it('answers malformed messages before queueing them, and refuses past 64 waiting', async () => {
    const g = gated(await seeded());
    const { stream } = await directStream(g.db);
    const socket = stub(0);
    const connection = stream.connect(socket, OPEN_TIER);
    const hold = g.hold();
    connection.receive(JSON.stringify({ op: 'subscribe', channel: tradesOf(A) }));
    await hold.reached;
    for (let i = 1; i < 64; i++) {
      connection.receive(JSON.stringify({ op: 'unsubscribe', channel: tradesOf(B) }));
    }
    // 64 requests wait. A malformed one is still read and answered, without joining the queue.
    connection.receive('x'.repeat(5000));
    connection.receive('{"op":');
    connection.receive(JSON.stringify({ op: 'subscribe', channel: 'markets' }));
    const codes = () =>
      socket.sent.map((m) => (JSON.parse(m) as { error?: { code: string } }).error?.code);
    expect(codes()).toEqual(['invalid_message', 'invalid_message', 'rate_limited']);

    hold.release();
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3 + 64));
    expect(JSON.parse(socket.sent[3] ?? '{}')).toEqual({ channel: tradesOf(A), op: 'subscribed' });
    await stream.close();
  });
});

describe('failures', () => {
  it('keeps healthy channels flowing past a failing one, whose subscribers are told after 3', async () => {
    const timers = new ManualTimers();
    const db = await seeded();
    const live = await liveStream({ db, timers });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe(tradesOf(D));
    await c.subscribe('markets');
    // B's launch pool holds a price no market item can be built from.
    await db
      .update(pools)
      .set({ sqrtRatio: 0n })
      .where(eq(pools.poolId, launchPool(B)));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await addSwap(db, { token: A, ts: NOW - 9, block: 1001 });
    await commit(live, 1001, [A, B]);
    expect((await c.push(tradesOf(A))).data).toHaveLength(1);
    // Notifications during the back-off refresh the healthy channel, not the failing one.
    for (const block of [1002, 1003, 1004]) {
      const trade = await addSwap(db, { token: A, ts: NOW - 1010 + block, block });
      await commit(live, block, [A, B]);
      expect((await c.push(tradesOf(A))).data).toMatchObject([{ tx_hash: trade }]);
    }
    await settle(live, c);
    expect(c.on('markets')).toEqual([]);
    // Retried on the clock, backing off: 2 s, then 4 s, while the other channels keep updating.
    for (const [wait, block] of [
      [2_000, 1005],
      [4_000, 1006],
    ] as const) {
      const trade = await addSwap(db, { token: A, ts: NOW - 1010 + block, block });
      await commit(live, block, [A, B, D]);
      expect((await c.push(tradesOf(A))).data).toMatchObject([{ tx_hash: trade }]);
      await vi.waitFor(() => expect(timers.active).toBe(2));
      timers.advance(wait - 1);
      await live.stream.idle();
      expect(c.on('markets')).toEqual([]);
      timers.advance(1);
    }
    expect(await c.next((m) => m.channel === 'markets')).toEqual({
      channel: 'markets',
      error: {
        code: 'channel_unavailable',
        message: expect.stringMatching(/^Updates for this channel failed 3 times in a row; .+\.$/),
      },
    });
    await live.stream.idle();
    expect(live.stream.stats.channels).toBe(2);
    expect(timers.active).toBe(1);
    // One report for the run of failures, not one per attempt.
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();

    const later = await addSwap(db, { token: A, ts: NOW - 2, block: 1007 });
    await commit(live, 1007, [A, B]);
    expect((await c.push(tradesOf(A))).data).toMatchObject([{ tx_hash: later }]);
  });

  it("pushes no trade scaled by a guess when the token's quote has no config", async () => {
    const db = await seeded();
    const unknown = meme(7);
    await addToken(db, { address: unknown, quote: felt(0x0bad), sqrtRatio: Q128 });
    const timers = new ManualTimers();
    const live = await liveStream({ db, timers });
    const c = await live.open();
    await c.subscribe(tradesOf(unknown));
    await c.subscribe(tradesOf(A));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await addSwap(db, { token: unknown, ts: NOW - 9, block: 1001 });
    const trade = await addSwap(db, { token: A, ts: NOW - 8, block: 1001 });
    await commit(live, 1001, [unknown, A]);
    expect((await c.push(tradesOf(A))).data).toMatchObject([{ tx_hash: trade }]);
    await settle(live, c);
    expect(c.on(tradesOf(unknown))).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toMatch(
      new RegExp(`^stream: refresh failed: quote ${felt(0x0bad)} has no config on sepolia`),
    );
    error.mockRestore();
  });

  it('never gives a channel up for a failure every channel shares', async () => {
    const g = gated(await seeded());
    const { stream, timers } = await directStream(g.db);
    const socket = stub(0);
    const connection = stream.connect(socket, OPEN_TIER);
    for (const channel of [tradesOf(A), tradesOf(B), 'markets']) {
      connection.receive(JSON.stringify({ op: 'subscribe', channel }));
    }
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Every read runs past the statement timeout, pass after pass.
    g.control.failWith = Object.assign(new Error('canceling statement'), { code: '57014' });
    await notifyRaw(g.db, 1001, [A, B]);
    for (let wait = 2_000; wait <= 32_000; wait *= 2) {
      await vi.waitFor(() => expect(timers.active).toBe(4));
      timers.advance(Math.min(wait, 30_000));
      connection.pong();
    }
    await stream.idle();
    // Pings only: no channel was given up, none pushed.
    expect(socket.sent.slice(3).every((m) => m === '{"op":"ping"}')).toBe(true);
    expect(stream.stats.channels).toBe(3);

    // The database recovers: the next retry pushes.
    g.control.failWith = null;
    const trade = await addSwap(g.db, { token: A, ts: NOW - 5, block: 1001 });
    await setIndexed(g.db, { cursorBlock: 1001, headBlock: 1001, updatedAt: NOW - 5 });
    await vi.waitFor(() => expect(timers.active).toBe(4));
    timers.advance(30_000);
    await vi.waitFor(() =>
      expect(socket.sent.map((m) => JSON.parse(m))).toContainEqual({
        channel: tradesOf(A),
        data: [expect.objectContaining({ tx_hash: trade })],
      }),
    );
    expect(socket.sent.some((m) => m.includes('channel_unavailable'))).toBe(false);
    warn.mockRestore();
    await stream.close();
  });

  it('never gives a channel up for an error every channel gets, and resumes on recovery', async () => {
    const g = gated(await seeded());
    const { stream, timers } = await directStream(g.db);
    const socket = stub(0);
    const connection = stream.connect(quiet(socket), OPEN_TIER);
    for (const channel of [tradesOf(A), tradesOf(B), 'markets']) {
      connection.receive(JSON.stringify({ op: 'subscribe', channel }));
    }
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Every read fails after its statements ran, as a server out of memory fails them.
    g.control.failAfter = Object.assign(new Error('out of memory'), { code: '53200' });
    await notifyRaw(g.db, 1001, [A, B]);
    for (const wait of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]) {
      await vi.waitFor(() => expect(timers.active).toBe(4));
      await stream.idle();
      timers.advance(wait);
    }
    await vi.waitFor(() => expect(timers.active).toBe(4));
    await stream.idle();
    expect(socket.sent.slice(3).every((m) => m === '{"op":"ping"}')).toBe(true);
    expect(stream.stats.channels).toBe(3);

    g.control.failAfter = null;
    const trade = await addSwap(g.db, { token: A, ts: NOW - 5, block: 1001 });
    await setIndexed(g.db, { cursorBlock: 1001, headBlock: 1001, updatedAt: NOW - 5 });
    timers.advance(30_000);
    await vi.waitFor(() =>
      expect(socket.sent.map((m) => JSON.parse(m))).toContainEqual({
        channel: tradesOf(A),
        data: [expect.objectContaining({ tx_hash: trade })],
      }),
    );
    expect(socket.sent.some((m) => m.includes('channel_unavailable'))).toBe(false);
    error.mockRestore();
    await stream.close();
  });

  it('never gives up the only subscribed channel, retrying at most every 30 s', async () => {
    const g = gated(await seeded());
    const { stream, timers } = await directStream(g.db);
    const socket = stub(0);
    const connection = stream.connect(quiet(socket), OPEN_TIER);
    connection.receive(JSON.stringify({ op: 'subscribe', channel: tradesOf(A) }));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    g.control.failAfter = Object.assign(new Error('out of memory'), { code: '53200' });
    await notifyRaw(g.db, 1001, [A]);
    await vi.waitFor(() => expect(g.counts.failed).toBe(1));
    for (const wait of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000]) {
      const failed = g.counts.failed;
      await stream.idle();
      timers.advance(wait - 1);
      await stream.idle();
      expect(g.counts.failed).toBe(failed);
      timers.advance(1);
      await vi.waitFor(() => expect(g.counts.failed).toBe(failed + 1));
    }
    await stream.idle();
    expect(socket.sent.slice(1).every((m) => m === '{"op":"ping"}')).toBe(true);
    expect(stream.stats.channels).toBe(1);
    error.mockRestore();
    await stream.close();
  });

  it('retries channels whose back-offs end together in one pass', async () => {
    const g = gated(await seeded());
    const { stream, timers } = await directStream(g.db);
    const socket = stub(0);
    const connection = stream.connect(quiet(socket), OPEN_TIER);
    for (const channel of [tradesOf(A), tradesOf(B), 'markets']) {
      connection.receive(JSON.stringify({ op: 'subscribe', channel }));
    }
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    g.control.failAfter = Object.assign(new Error('out of memory'), { code: '53200' });
    await notifyRaw(g.db, 1001, [A, B]);
    await vi.waitFor(() => expect(timers.active).toBe(4));
    await stream.idle();
    g.control.failAfter = null;
    const before = g.counts.total;
    timers.advance(2_000);
    await vi.waitFor(() => expect(timers.active).toBe(1));
    await stream.idle();
    // One read for the three channels.
    expect(g.counts.total - before).toBe(1);
    error.mockRestore();
    await stream.close();
  });

  it('retries a pass the database could not be reached for, without a read per channel', async () => {
    const g = gated(await seeded());
    const { stream, timers } = await directStream(g.db);
    const socket = stub(0);
    const connection = stream.connect(socket, OPEN_TIER);
    for (const channel of [tradesOf(A), tradesOf(B), 'markets']) {
      connection.receive(JSON.stringify({ op: 'subscribe', channel }));
    }
    await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    g.control.failWith = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
    const before = g.counts.failed;
    await notifyRaw(g.db, 1001, [A, B]);
    await vi.waitFor(() => expect(g.counts.failed - before).toBe(1));
    await stream.idle();
    expect(g.counts.failed - before).toBe(1);
    expect(timers.active).toBe(4);
    warn.mockRestore();
    await stream.close();
  });
});

describe('listen watchdog', () => {
  /** Runs the clock 5 s at a time until `done` holds, letting each cursor read finish. */
  async function clockUntil(timers: ManualTimers, done: () => void) {
    await vi.waitFor(
      () => {
        timers.advance(5_000);
        done();
      },
      { timeout: 10_000, interval: 5 },
    );
  }

  /** Runs the clock for `ms`, 5 s at a time, letting each cursor read finish. */
  async function clockFor(timers: ManualTimers, ms: number) {
    for (let t = 0; t < ms; t += 5_000) {
      timers.advance(5_000);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it('reconnects a listen connection that missed a committed block, and every channel resyncs', async () => {
    const timers = new ManualTimers();
    const live = await liveStream({
      db: await seeded(),
      timers,
      stream: { listenWatchdogMs: 60_000 },
    });
    const c = await live.open();
    await c.subscribe(tradesOf(A));
    await c.subscribe('markets');
    await commit(live, 1001, [A]);
    await c.push('markets');

    // Block 1002 commits, and its notification is lost on the way.
    const missed = await addSwap(live.db, { token: A, ts: NOW - 7, block: 1002 });
    await setIndexed(live.db, { cursorBlock: 1002, headBlock: 1002, updatedAt: NOW - 5 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(live.stream.stats.watchdogReconnects).toBe(0);
    await clockUntil(timers, () => expect(live.notifier.reconnects).toBe(1));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/block 1002.*no notification.*60 s/));
    warn.mockRestore();
    await vi.waitFor(() => expect(live.stream.stats.watchdogReconnects).toBe(1));
    expect(live.stream.stats.listening).toBe(true);
    expect(await c.push(tradesOf(A))).toEqual({ channel: tradesOf(A), op: 'resync' });
    expect(await c.push('markets')).toEqual({ channel: 'markets', op: 'resync' });
    await settle(live, c);

    // From the reseeded position, the next block pushes as usual.
    const later = await addSwap(live.db, { token: A, ts: NOW - 6, block: 1003 });
    await commit(live, 1003, [A]);
    const push = await c.push(tradesOf(A));
    expect(push.data).toMatchObject([{ tx_hash: later }]);
    expect(JSON.stringify(push)).not.toContain(missed);
  });

  it('stays quiet while the indexer is idle or its notifications arrive', async () => {
    const timers = new ManualTimers();
    const live = await liveStream({
      db: await seeded(),
      timers,
      stream: { listenWatchdogMs: 60_000 },
    });
    const c = await live.open();
    await c.subscribe(tradesOf(A));

    // Ten idle minutes: no block, so no cursor move.
    await clockFor(timers, 10 * 60_000);
    // Then blocks keep committing, each heard.
    for (let block = 1001; block <= 1030; block++) {
      await commit(live, block, [A]);
      await clockFor(timers, 10_000);
    }
    await settle(live, c);
    expect(live.notifier.reconnects).toBe(0);
    expect(c.on(tradesOf(A)).filter((m) => m.op === 'resync')).toEqual([]);

    // The watchdog was running all along: the first unheard block trips it.
    await setIndexed(live.db, { cursorBlock: 1031, headBlock: 1031, updatedAt: NOW - 5 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await clockUntil(timers, () => expect(live.notifier.reconnects).toBe(1));
    vi.restoreAllMocks();
  });

  it('starts only once listening, and holds no timer after close', async () => {
    const db = await seeded();
    const { stream, timers } = await directStream(db, { listenWatchdogMs: 60_000 }, false);
    expect(timers.active).toBe(0);
    expect(stream.stats).toMatchObject({ listening: false, watchdogReconnects: 0 });
    await stream.start();
    expect(timers.active).toBe(1);
    expect(stream.stats.listening).toBe(true);
    await stream.close();
    expect(timers.active).toBe(0);
    expect(stream.stats.listening).toBe(false);
  });

  it('is on by default, with the documented quiet time', async () => {
    const db = await seeded();
    const timers = new ManualTimers();
    const notifier = pgliteNotifier((db as unknown as { $client: PGlite }).$client);
    const ctx = createContext({
      db,
      network,
      now: () => NOW * 1000,
      hermesFetch: hermes(),
      ipfsGateway: IPFS_GATEWAY,
      geo: TRUSTED_GEO,
    });
    // No `listenWatchdogMs`: the default applies.
    const stream = createStream(ctx, { notifier, timers });
    await stream.start();
    expect(timers.active).toBe(1);
    await clockFor(timers, 5_000);
    await setIndexed(db, { cursorBlock: 1001, headBlock: 1001, updatedAt: NOW - 5 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await clockFor(timers, 60_000);
    expect(notifier.reconnects).toBe(0);
    await clockUntil(timers, () => expect(notifier.reconnects).toBe(1));
    vi.restoreAllMocks();
    await stream.close();
  });
});

describe('stats', () => {
  it('reports the last pass duration and the p95 of recent passes, null before any', async () => {
    const db = await seeded();
    const g = gated(db);
    const { stream, timers } = await directStream(g.db);
    expect(stream.stats).toMatchObject({ lastPassMs: null, passP95Ms: null });
    const socket = stub(0);
    stream
      .connect(socket, OPEN_TIER)
      .receive(JSON.stringify({ op: 'subscribe', channel: tradesOf(A) }));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    await stream.idle();
    // A subscription read is no pass.
    expect(stream.stats).toMatchObject({ lastPassMs: null, passP95Ms: null });

    for (const [block, ms] of [
      [1001, 120],
      [1002, 30],
      [1003, 45],
    ] as const) {
      await setIndexed(db, { cursorBlock: block, headBlock: block, updatedAt: NOW - 5 });
      // The pass's read is held once it committed, while the clock runs on by `ms`.
      const hold = g.hold();
      await notifyRaw(db, block, [A]);
      await hold.reached;
      timers.advance(ms);
      hold.release();
      await vi.waitFor(() => expect(stream.stats.lastPassMs).toBe(ms));
      await stream.idle();
    }
    expect(stream.stats.passP95Ms).toBe(120);
    await stream.close();
  });
});

describe('notifications during a first subscription read', () => {
  const channel = tradesOf(A);

  async function setup() {
    const db = await seeded();
    for (const block of [1001, 1002, 1003]) {
      await addSwap(db, { token: A, ts: NOW - 30 + (block - 1000), block });
    }
    await setIndexed(db, { cursorBlock: 1003, headBlock: 1003, updatedAt: NOW - 5 });
    const g = gated(db);
    const { stream } = await directStream(g.db);
    await notifyRaw(db, 1003, []);
    await vi.waitFor(() => expect(stream.stats.heard).toBe(1003));
    const socket = stub(0);
    const connection = stream.connect(socket, OPEN_TIER);
    const hold = g.hold();
    connection.receive(JSON.stringify({ op: 'subscribe', channel }));
    // The subscription has read its seed and waits: the channel does not exist yet.
    await hold.reached;
    return { db, stream, socket, release: hold.release };
  }

  it('resyncs the new channel on a rollback heard while its seed was read', async () => {
    const { db, stream, socket, release } = await setup();
    await db.delete(swaps).where(gt(swaps.blockNumber, 1002));
    await setIndexed(db, { cursorBlock: 1002, headBlock: 1002, updatedAt: NOW - 5 });
    await notifyRaw(db, 1002, null);
    await vi.waitFor(() => expect(stream.stats.heard).toBe(1002));

    release();
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(2));
    await stream.idle();
    expect(socket.sent.map((m) => JSON.parse(m))).toEqual([
      { channel, op: 'subscribed' },
      { channel, op: 'resync' },
    ]);
    await stream.close();
  });

  it('resyncs a channel whose seed was read before the stream first listened', async () => {
    const db = await seeded();
    await setIndexed(db, { cursorBlock: 1003, headBlock: 1003, updatedAt: NOW - 5 });
    const g = gated(db);
    const { stream } = await directStream(g.db, {}, false);
    const socket = stub(0);
    const hold = g.hold();
    stream.connect(socket, OPEN_TIER).receive(JSON.stringify({ op: 'subscribe', channel }));
    await hold.reached;
    // Anything notified before the listen below was never heard, a rollback included.
    await stream.start();
    hold.release();
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(2));
    await stream.idle();
    expect(socket.sent.map((m) => JSON.parse(m))).toEqual([
      { channel, op: 'subscribed' },
      { channel, op: 'resync' },
    ]);
    await stream.close();
  });

  it('pushes a trade notified while the seed was read', async () => {
    const { db, stream, socket, release } = await setup();
    const trade = await addSwap(db, { token: A, ts: NOW - 5, block: 1004 });
    await setIndexed(db, { cursorBlock: 1004, headBlock: 1004, updatedAt: NOW - 5 });
    await notifyRaw(db, 1004, [A]);
    await vi.waitFor(() => expect(stream.stats.heard).toBe(1004));

    release();
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(2));
    await stream.idle();
    expect(socket.sent.map((m) => JSON.parse(m))).toEqual([
      { channel, op: 'subscribed' },
      { channel, data: [expect.objectContaining({ tx_hash: trade, block_number: 1004 })] },
    ]);
    await stream.close();
  });
});

const OPEN_TIER = { country: 'SG', site: true, stocks: true };

/** Sends `{block, tokens}` on the indexer's channel, as one committed range would. */
async function notifyRaw(db: Db, block: number, tokens: string[] | null) {
  await db.execute(sql`select pg_notify(${NOTIFY_CHANNEL}, ${notifyPayload(block, tokens)})`);
}

/**
 * `db` whose transactions can be held after they commit, so a test acts while a read's result
 * is on its way, or made to fail. Counts the transactions run, and those in flight (held ones
 * included).
 */
function gated(db: ClosableDb) {
  let holdNext: { reached: () => void; wait: Promise<void> } | null = null;
  let holdAll: Promise<void> | null = null;
  const counts = { inFlight: 0, maxInFlight: 0, total: 0, failed: 0 };
  const control = { failWith: null as unknown, failAfter: null as unknown };
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === 'transaction') {
        return async (...args: Parameters<Db['transaction']>) => {
          counts.total++;
          if (control.failWith !== null) {
            counts.failed++;
            throw control.failWith;
          }
          const gate = holdNext;
          holdNext = null;
          counts.inFlight++;
          counts.maxInFlight = Math.max(counts.maxInFlight, counts.inFlight);
          try {
            const [run, ...rest] = args;
            const failure = control.failAfter;
            const result = await target.transaction(
              async (tx) => {
                const value = await run(tx);
                if (failure !== null) {
                  counts.failed++;
                  throw failure;
                }
                return value;
              },
              ...rest,
            );
            if (gate !== null) {
              gate.reached();
              await gate.wait;
            }
            if (holdAll !== null) await holdAll;
            return result;
          } finally {
            counts.inFlight--;
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    db: proxy,
    counts,
    /**
     * While `failWith` is not null, every transaction fails with it before it starts; while
     * `failAfter` is not null, after its statements ran, so the transaction rolls back.
     */
    control,
    /** Holds the next transaction once it committed. */
    hold() {
      let reached = () => {};
      let release = () => {};
      const reachedP = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      holdNext = { reached, wait };
      return { reached: reachedP, release };
    },
    /** Holds every transaction from now on until the returned function is called. */
    holdEvery() {
      let release = () => {};
      holdAll = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        holdAll = null;
        release();
      };
    },
  };
}

/** A stream with no server: the test plays the sockets. */
async function directStream(db: Db, options: Partial<StreamDeps> = {}, listen = true) {
  const timers = new ManualTimers();
  const notifier = pgliteNotifier((db as unknown as { $client: PGlite }).$client);
  const ctx = createContext({
    db,
    network,
    now: () => NOW * 1000,
    hermesFetch: hermes(),
    ipfsGateway: IPFS_GATEWAY,
    geo: TRUSTED_GEO,
  });
  const stream = createStream(ctx, { notifier, timers, listenWatchdogMs: null, ...options });
  if (listen) await stream.start();
  return { stream, timers, notifier };
}

/** A socket whose unsent bytes grow by `buffered` with each message and never drain. */
/** `socket` without protocol pings, so a test can run the clock for minutes without pongs. */
function quiet(socket: StreamSocket): StreamSocket {
  return {
    send: (text) => socket.send(text),
    close: (code, reason) => socket.close(code, reason),
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
  };
}

function stub(buffered: number) {
  const socket = {
    sent: [] as string[],
    closes: [] as [number, string][],
    pings: 0,
    terminated: 0,
    bufferedAmount: 0,
    send(text: string) {
      socket.sent.push(text);
      socket.bufferedAmount += buffered;
    },
    close(code: number, reason: string) {
      socket.closes.push([code, reason]);
    },
    ping() {
      socket.pings++;
    },
    terminate() {
      socket.terminated++;
    },
  };
  return socket satisfies StreamSocket;
}
