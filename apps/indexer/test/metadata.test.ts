/**
 * Task 8 end to end: metadata fetched outside the poller and stored sanitised, retried then
 * flagged, impersonation flagged at launch, and the moderation CLI on a real schema. DNS and
 * fetch are stubs and the clock is manual, so nothing leaves the process and nothing waits.
 */
import type { PGlite } from '@electric-sql/pglite';
import { loadNetwork } from '@starkets/chain';
import {
  type ClosableDb,
  createTestDb,
  type Db,
  MODERATION_CHANNEL,
  type ModerationNotice,
  moderation,
  tokens,
} from '@starkets/db';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHandlers } from '../src/handlers/index.ts';
import { createImpersonationCheck } from '../src/impersonation.ts';
import { createMetadataWorker, METADATA_RETRY_DELAYS_MS } from '../src/metadata-worker.ts';
import { runModerationCli } from '../src/moderation.ts';
import { createPoller, NOTIFY_CHANNEL } from '../src/poller.ts';
import { staticQuoteUsd } from '../src/prices.ts';
import { createRpc } from '../src/rpc.ts';
import {
  type PinnedFetch,
  type PinnedRequest,
  parseIpfsGateway,
  type ResolveHost,
} from '../src/safe-fetch.ts';
import { felt, SMOKE_TOKEN } from './fake-rpc.ts';
import { indexToHead } from './harness.ts';
import { DEPLOYER, SMOKE_LAUNCH, SMOKE_POOL_KEY, smokeChain } from './smoke.ts';

const sepolia = loadNetwork('sepolia', {});
const GATEWAY = parseIpfsGateway(undefined);
const CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
const T0 = 1_800_000_000_000;

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

async function testDb(): Promise<ClosableDb> {
  const db = await createTestDb();
  dbs.push(db);
  return db;
}

let nextToken = 1;

/** Adds a launched token with the given metadata URI and returns its address. */
async function addToken(db: Db, metadataUri: string, launchedAt = 1_700_000_000): Promise<string> {
  const n = nextToken++;
  const address = felt(0x7000 + n);
  await db.insert(tokens).values({
    address,
    creator: felt(0xc0),
    quote: felt(0x51),
    name: `Token ${n}`,
    symbol: `TK${n}`,
    metadataUri,
    taxBps: 100,
    creatorWalletBps: 5000,
    payoutWallet: felt(0xc0),
    guardSeconds: 600,
    launchedAt,
    launchBlock: 100 + n,
    positionId: BigInt(n),
    poolId: felt(0x9000 + n),
    memeIsToken0: false,
    initialTick: 0n,
    devBuyOut: 0n,
    viaAgent: false,
  });
  return address;
}

async function tokenRow(db: Db, address: string) {
  const [row] = await db.select().from(tokens).where(eq(tokens.address, address));
  return row;
}

const publicDns: ResolveHost = async () => [{ address: '93.184.215.14', family: 4 }];

function worker(db: Db, respond: (url: URL, request: PinnedRequest) => Promise<Response>) {
  const clock = { now: T0 };
  const hops: { url: string; at: number }[] = [];
  const fetchPinned: PinnedFetch = (url, request) => {
    hops.push({ url: url.href, at: clock.now });
    return respond(url, request);
  };
  const w = createMetadataWorker({
    db,
    fetchPinned,
    resolveHost: publicDns,
    gateway: GATEWAY,
    clock: () => clock.now,
    timeoutMs: 20,
  });
  return { worker: w, clock, hops };
}

const jsonResponse = (value: unknown) =>
  Promise.resolve(new Response(JSON.stringify(value), { status: 200 }));

describe('metadata worker', () => {
  it('stores sanitised metadata: unknown keys and a javascript: image are dropped', async () => {
    const db = await testDb();
    const token = await addToken(db, `ipfs://${CID}/token.json`);
    const { worker: w, hops } = worker(db, () =>
      jsonResponse({
        description: 'Hello <b>world</b>\u0000',
        image: 'javascript:alert(document.cookie)',
        website: 'https://example.com',
        creatorEmail: 'someone@example.com',
        onload: 'alert(1)',
      }),
    );

    expect(await w.runOnce()).toEqual({ stored: [token], retrying: [], unavailable: [] });
    expect(hops.map((h) => h.url)).toEqual([`https://ipfs.io/ipfs/${CID}/token.json`]);
    const row = await tokenRow(db, token);
    expect(row?.metadata).toEqual({
      description: 'Hello <b>world</b>',
      website: 'https://example.com/',
    });
    expect(row?.flags).toEqual([]);

    // Fetched tokens are done.
    expect(await w.runOnce()).toEqual({ stored: [], retrying: [], unavailable: [] });
    expect(hops).toHaveLength(1);
  });

  it('rejects a 1 MiB body after reading at most a little past 64 KiB', async () => {
    const db = await testDb();
    const token = await addToken(db, 'https://meta.example.com/big.json');
    let pulled = 0;
    const { worker: w } = worker(db, async () => {
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (pulled >= 1024 * 1024) return controller.close();
            pulled += 16 * 1024;
            controller.enqueue(new Uint8Array(16 * 1024).fill(0x20));
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: 200 });
    });

    expect(await w.runOnce()).toEqual({ stored: [], retrying: [token], unavailable: [] });
    expect(pulled).toBeLessThanOrEqual(96 * 1024);
    expect((await tokenRow(db, token))?.metadata).toBeNull();
  });

  it('retries a timeout three times over ten minutes, then flags metadata_unavailable', async () => {
    const db = await testDb();
    const token = await addToken(db, 'https://slow.example.com/token.json');
    const {
      worker: w,
      clock,
      hops,
    } = worker(
      db,
      (_url, request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
        }),
    );
    expect(METADATA_RETRY_DELAYS_MS).toEqual([60_000, 180_000, 360_000]);

    const passAt = async (seconds: number) => {
      clock.now = T0 + seconds * 1000;
      return w.runOnce();
    };
    expect(await passAt(0)).toEqual({ stored: [], retrying: [token], unavailable: [] });
    expect(await passAt(59)).toEqual({ stored: [], retrying: [], unavailable: [] });
    expect(await passAt(60)).toEqual({ stored: [], retrying: [token], unavailable: [] });
    expect(await passAt(240)).toEqual({ stored: [], retrying: [token], unavailable: [] });
    expect(await passAt(599)).toEqual({ stored: [], retrying: [], unavailable: [] });
    expect(await passAt(600)).toEqual({ stored: [], retrying: [], unavailable: [token] });

    expect(hops.map((h) => (h.at - T0) / 1000)).toEqual([0, 60, 240, 600]);
    const row = await tokenRow(db, token);
    expect(row?.flags).toEqual(['metadata_unavailable']);
    expect(row?.metadata).toBeNull();

    // A flagged token is never fetched again.
    expect(await passAt(10_000)).toEqual({ stored: [], retrying: [], unavailable: [] });
    expect(hops).toHaveLength(4);
  });

  it('flags a refused URI at once, without retrying or connecting', async () => {
    const db = await testDb();
    const http = await addToken(db, 'http://meta.example.com/token.json');
    const metadataService = await addToken(db, 'https://169.254.169.254/latest/meta-data/');
    const { worker: w, hops } = worker(db, () => jsonResponse({}));

    expect(await w.runOnce()).toEqual({
      stored: [],
      retrying: [],
      unavailable: [http, metadataService],
    });
    expect(hops).toEqual([]);
    expect((await tokenRow(db, http))?.flags).toEqual(['metadata_unavailable']);
    expect((await tokenRow(db, metadataService))?.flags).toEqual(['metadata_unavailable']);
  });

  it('stores {} for an empty URI without fetching', async () => {
    const db = await testDb();
    const token = await addToken(db, '');
    const { worker: w, hops } = worker(db, () => jsonResponse({}));
    expect(await w.runOnce()).toEqual({ stored: [token], retrying: [], unavailable: [] });
    expect((await tokenRow(db, token))?.metadata).toEqual({});
    expect(hops).toEqual([]);
  });

  it('writes nothing, and does not fail, when a reorg removes the token mid-fetch', async () => {
    const db = await testDb();
    const token = await addToken(db, 'https://meta.example.com/token.json');
    const { worker: w } = worker(db, async () => {
      await db.delete(tokens).where(eq(tokens.address, token));
      return new Response(JSON.stringify({ description: 'late' }), { status: 200 });
    });
    expect(await w.runOnce()).toEqual({ stored: [], retrying: [], unavailable: [] });
    expect(await tokenRow(db, token)).toBeUndefined();
  });

  it('writes nothing when a reorg replaces the launch with another URI mid-fetch', async () => {
    const db = await testDb();
    const token = await addToken(db, 'https://meta.example.com/old.json');
    const { worker: w } = worker(db, async () => {
      await db
        .update(tokens)
        .set({ metadataUri: 'https://meta.example.com/new.json' })
        .where(eq(tokens.address, token));
      return new Response(JSON.stringify({ description: 'old' }), { status: 200 });
    });
    await w.runOnce();
    expect((await tokenRow(db, token))?.metadata).toBeNull();
  });

  it('does not let tokens waiting for a retry starve newer ones', async () => {
    const db = await testDb();
    const failing = await addToken(db, 'https://down.example.com/a.json', 1);
    const fresh = await addToken(db, 'https://meta.example.com/b.json', 2);
    const clock = { now: T0 };
    const w = createMetadataWorker({
      db,
      fetchPinned: async (url) =>
        url.hostname === 'down.example.com'
          ? new Response('', { status: 503 })
          : new Response('{}', { status: 200 }),
      resolveHost: publicDns,
      gateway: GATEWAY,
      clock: () => clock.now,
      batchSize: 1,
    });
    expect(await w.runOnce()).toEqual({ stored: [], retrying: [failing], unavailable: [] });
    expect(await w.runOnce()).toEqual({ stored: [fresh], retrying: [], unavailable: [] });
  });

  it('serves a fresh launch before a backlog of due retries, however old they are', async () => {
    const db = await testDb();
    const backlog = [
      await addToken(db, 'https://down.example.com/1.json', 1),
      await addToken(db, 'https://down.example.com/2.json', 2),
      await addToken(db, 'https://down.example.com/3.json', 3),
    ];
    const clock = { now: T0 };
    const w = createMetadataWorker({
      db,
      fetchPinned: async (url) =>
        url.hostname === 'down.example.com'
          ? new Response('', { status: 503 })
          : new Response('{}', { status: 200 }),
      resolveHost: publicDns,
      gateway: GATEWAY,
      clock: () => clock.now,
      batchSize: 1,
    });
    for (const token of backlog) {
      expect(await w.runOnce()).toEqual({ stored: [], retrying: [token], unavailable: [] });
    }

    // Every retry is due by the time a new token launches; the one-token batch goes to it.
    const fresh = await addToken(db, 'https://meta.example.com/new.json', 4);
    clock.now = T0 + METADATA_RETRY_DELAYS_MS[0];
    expect(await w.runOnce()).toEqual({ stored: [fresh], retrying: [], unavailable: [] });
    // Then the backlog, oldest first.
    expect(await w.runOnce()).toEqual({ stored: [], retrying: [backlog[0]], unavailable: [] });
  });

  it('does not let a lookup that hangs delay the next token past its own deadline', async () => {
    const db = await testDb();
    const stuck = await addToken(db, 'https://dead.example.com/a.json', 1);
    const fine = await addToken(db, 'https://meta.example.com/b.json', 2);
    const cancelled: string[] = [];
    const resolveHost: ResolveHost = (hostname, signal) =>
      hostname === 'dead.example.com'
        ? new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              cancelled.push(hostname);
              reject(signal.reason);
            });
          })
        : publicDns(hostname, signal);
    const w = createMetadataWorker({
      db,
      fetchPinned: async () => new Response('{"description":"ok"}', { status: 200 }),
      resolveHost,
      gateway: GATEWAY,
      clock: () => T0,
      timeoutMs: 100,
      concurrency: 1,
    });
    const started = performance.now();
    expect(await w.runOnce()).toEqual({ stored: [fine], retrying: [stuck], unavailable: [] });
    // One deadline for the stuck lookup, then the next token at full speed.
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(cancelled).toEqual(['dead.example.com']);
    expect((await tokenRow(db, fine))?.metadata).toEqual({ description: 'ok' });
  });

  it('tries a flagged token again after an operator refetch', async () => {
    const db = await testDb();
    const token = await addToken(db, 'http://meta.example.com/token.json');
    const { worker: w } = worker(db, () => jsonResponse({}));
    expect(await w.runOnce()).toEqual({ stored: [], retrying: [], unavailable: [token] });

    // The creator cannot change an on-chain URI; here the operator fixes it in place to stand
    // in for a host that came back.
    await db
      .update(tokens)
      .set({ metadataUri: 'https://meta.example.com/token.json' })
      .where(eq(tokens.address, token));
    expect(await w.runOnce()).toEqual({ stored: [], retrying: [], unavailable: [] });
    const out: string[] = [];
    const code = await runModerationCli([token, 'refetch', 'host is back'], {
      env: { DATABASE_URL: 'postgres://test' },
      withDb: (_url, work) => work(db),
      out: (line) => out.push(line),
      err: () => {},
      now: () => 1_800_000_000,
    });
    expect(code).toBe(0);
    expect(out).toEqual([`metadata refetch queued for ${token}: host is back`]);
    expect(await w.runOnce()).toEqual({ stored: [token], retrying: [], unavailable: [] });
    expect((await tokenRow(db, token))?.flags).toEqual([]);
  });

  it('runs passes until stopped, sleeping between them and reporting failed passes', async () => {
    const db = await testDb();
    await addToken(db, '');
    const errors: unknown[] = [];
    const sleeps: number[] = [];
    const stop = new AbortController();
    let passes = 0;
    const w = createMetadataWorker({
      db,
      fetchPinned: () => jsonResponse({}),
      resolveHost: publicDns,
      gateway: GATEWAY,
      clock: () => T0,
      pollIntervalMs: 5_000,
      sleep: async (ms) => {
        sleeps.push(ms);
        passes += 1;
        // The second pass finds the database broken; the third never starts.
        if (passes === 1) await db.execute(sql`alter table tokens rename to tokens_gone`);
        if (passes === 2) stop.abort();
      },
      onError: (err) => errors.push(err),
    });
    await w.run(stop.signal);
    await db.execute(sql`alter table tokens_gone rename to tokens`);
    expect(sleeps).toEqual([5_000, 5_000]);
    expect(errors).toHaveLength(1);
  });
});

describe('metadata notifications', () => {
  /** A database whose `MODERATION_CHANNEL` and chain channel notifications are recorded. */
  async function listening() {
    const db = await testDb();
    const client = (db as unknown as { $client: PGlite }).$client;
    const notices: unknown[] = [];
    const chain: string[] = [];
    await client.listen(MODERATION_CHANNEL, (p) => notices.push(JSON.parse(p)));
    await client.listen(NOTIFY_CHANNEL, (p) => chain.push(p));
    return { db, notices, chain };
  }

  it('announces stored metadata on the moderation channel, never on the chain channel', async () => {
    const { db, notices, chain } = await listening();
    const fetched = await addToken(db, `ipfs://${CID}/token.json`);
    const empty = await addToken(db, '');
    const { worker: w } = worker(db, () => jsonResponse({ description: 'hi' }));

    expect((await w.runOnce()).stored).toEqual([fetched, empty]);
    await vi.waitFor(() => expect(notices).toHaveLength(2));
    const expected: ModerationNotice[] = [
      { token: fetched, action: 'metadata' },
      { token: empty, action: 'metadata' },
    ];
    // Fetches run concurrently, so the notices come in the order the writes committed.
    expect(notices).toEqual(expect.arrayContaining(expected));
    // A token with its metadata is done: no write, no notice.
    await w.runOnce();
    await db.execute(sql`select 1`);
    expect(notices).toHaveLength(2);
    expect(chain).toEqual([]);
  });

  it('announces a token marked metadata_unavailable, and nothing for a retry', async () => {
    const { db, notices } = await listening();
    const refused = await addToken(db, 'http://meta.example.com/token.json');
    const slow = await addToken(db, 'https://meta.example.com/slow.json');
    const { worker: w } = worker(db, (url) =>
      url.pathname === '/slow.json' ? Promise.reject(new Error('reset')) : jsonResponse({}),
    );

    expect(await w.runOnce()).toEqual({ stored: [], retrying: [slow], unavailable: [refused] });
    await vi.waitFor(() => expect(notices).toEqual([{ token: refused, action: 'metadata' }]));
    await db.execute(sql`select 1`);
    expect(notices).toHaveLength(1);
  });

  it('announces nothing when a reorg turned the write into a no-op', async () => {
    const { db, notices } = await listening();
    const token = await addToken(db, 'https://meta.example.com/token.json');
    const { worker: w } = worker(db, async () => {
      await db.delete(tokens).where(eq(tokens.address, token));
      return new Response(JSON.stringify({ description: 'late' }), { status: 200 });
    });
    expect(await w.runOnce()).toEqual({ stored: [], retrying: [], unavailable: [] });
    await db.execute(sql`select 1`);
    expect(notices).toEqual([]);
  });

  it('sends the notice inside the write transaction: a failed notify leaves no write', async () => {
    const db = await testDb();
    const token = await addToken(db, '');
    // Every transaction's `execute` (the notify) fails; the update before it must roll back.
    const failingNotify = new Proxy(db, {
      get(target, property) {
        if (property === 'transaction') {
          return (run: (tx: unknown) => Promise<unknown>) =>
            target.transaction((tx) =>
              run(
                new Proxy(tx, {
                  get(t, p) {
                    if (p === 'execute') return () => Promise.reject(new Error('notify failed'));
                    const value = Reflect.get(t, p, t);
                    return typeof value === 'function' ? value.bind(t) : value;
                  },
                }),
              ),
            );
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const { worker: w } = worker(failingNotify, () => jsonResponse({}));
    await expect(w.runOnce()).rejects.toThrow('notify failed');
    expect((await tokenRow(db, token))?.metadata).toBeNull();
  });
});

describe('metadata worker shutdown', () => {
  it('abandons a fetch in flight when its run signal aborts, without counting a failure', async () => {
    const db = await testDb();
    const token = await addToken(db, 'https://meta.example.com/token.json');
    const errors: unknown[] = [];
    const stop = new AbortController();
    let requests = 0;
    let hang = true;
    const w = createMetadataWorker({
      db,
      // First a transport that answers only when its request signal aborts, then a working one.
      fetchPinned: (_url, request) => {
        requests += 1;
        if (!hang) return jsonResponse({ description: 'back' });
        return new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
          stop.abort();
        });
      },
      resolveHost: publicDns,
      gateway: GATEWAY,
      clock: () => T0,
      // Far longer than the test: only the run signal can end the fetch.
      timeoutMs: 600_000,
      onError: (err) => errors.push(err),
    });
    await w.run(stop.signal);
    expect(requests).toBe(1);
    expect(errors).toEqual([]);
    const row = await tokenRow(db, token);
    expect(row?.metadata).toBeNull();
    expect(row?.flags).not.toContain('metadata_unavailable');
    // Not counted as a failure: the next pass tries the token again at once, not in a minute.
    hang = false;
    expect((await w.runOnce()).stored).toEqual([token]);
  });
});

describe('impersonation at launch', () => {
  it('flags NVIDIA Moon / NVDAON as impersonation_risk inside the launch transaction', async () => {
    const { chain, views } = smokeChain(sepolia, 'launch');
    views.add({
      spec: SMOKE_LAUNCH,
      name: 'NVIDIA Moon',
      symbol: 'NVDAON',
      metadataUri: '',
      payoutWallet: DEPLOYER,
      poolKey: SMOKE_POOL_KEY,
      bounds: { lower: -88722000n, upper: 9490000n },
    });
    const db = await testDb();
    // Sepolia lists no stocks; the check gets its listings from the caller.
    const stocks = [{ ticker: 'NVDA', fullName: 'NVIDIA (Ondo Tokenized)' }];
    const handlers = createHandlers({
      network: sepolia,
      quoteUsdRay: staticQuoteUsd(sepolia),
      onTokenLaunched: createImpersonationCheck(stocks),
    });
    const rpc = createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });
    await indexToHead(createPoller({ rpc, db, network: sepolia, handlers }));

    const row = await tokenRow(db, SMOKE_TOKEN);
    expect(row).toMatchObject({ name: 'NVIDIA Moon', symbol: 'NVDAON' });
    expect(row?.flags).toEqual(['impersonation_risk']);
  });
});

describe('moderation CLI', () => {
  it('writes, updates and clears a moderation row', async () => {
    const db = await testDb();
    const token = await addToken(db, '');
    const out: string[] = [];
    const err: string[] = [];
    const cli = (...argv: string[]) =>
      runModerationCli(argv, {
        env: { DATABASE_URL: 'postgres://test' },
        withDb: (_url, work) => work(db),
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        now: () => 1_800_000_000,
      });
    const short = token.replace(/^0x0+/, '0x');

    expect(await cli(short, 'hidden', 'impersonates a listed issuer')).toBe(0);
    expect(await db.select().from(moderation)).toEqual([
      { token, status: 'hidden', reason: 'impersonates a listed issuer', updatedAt: 1_800_000_000 },
    ]);

    expect(await cli(token, 'flagged', 'under review')).toBe(0);
    expect(await db.select().from(moderation)).toEqual([
      { token, status: 'flagged', reason: 'under review', updatedAt: 1_800_000_000 },
    ]);

    expect(await cli(token, 'clear', 'appeal accepted')).toBe(0);
    expect(await db.select().from(moderation)).toEqual([]);

    expect(out).toEqual([
      `hidden ${token}: impersonates a listed issuer`,
      `flagged ${token}: under review`,
      `cleared ${token}: appeal accepted`,
    ]);
    expect(err).toEqual([]);
  });
});
