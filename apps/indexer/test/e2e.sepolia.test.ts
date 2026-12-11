/**
 * End to end against live Sepolia: the real indexer process (`runIndexer`) indexes from the
 * deployment block up to a block past the smoke launch's claim, over the public RPC, into PGlite
 * on a temporary directory; then the API serves that database in process. It runs only with
 * `E2E_SEPOLIA=1`, reads the chain only (no transaction, no key), and uses `STARKNET_RPC_URL`
 * when set, else the network's keyless public RPC. Run it with
 * `E2E_SEPOLIA=1 pnpm --filter indexer test e2e`.
 *
 * The API is imported from its sources: the indexer package does not depend on it, and the API
 * package already depends on this one.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadNetwork, toDecimalString } from '@starkets/chain';
import { type ClosableDb, claims, createTestDb, indexerState } from '@starkets/db';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../api/src/app.ts';
import { parseGeoPolicy } from '../../api/src/config.ts';
import { parseIndexerConfig } from '../src/config.ts';
import { runIndexer } from '../src/indexer.ts';
import { createRpc } from '../src/rpc.ts';
import { SMOKE_TOKEN } from './fake-rpc.ts';
import { SMOKE_BLOCKS } from './smoke.ts';

const ENABLED = process.env.E2E_SEPOLIA === '1';
/** The Starkets Sepolia deployment block, where indexing starts. */
const START_BLOCK = 19315977;
/** The smoke launch's claim transaction. */
const CLAIM_BLOCK = 19316019;
/** Indexing stops here: a block past the claim. */
const STOP_BLOCK = CLAIM_BLOCK + 1;
const CLAIMED_QUOTE = 2996999999999999n;
const OPEN = { 'CF-IPCountry': 'SG' };

describe.skipIf(!ENABLED)('Sepolia end to end (E2E_SEPOLIA=1)', () => {
  // Made in the test, not here: a skipped suite's body still runs while tests are collected.
  let dir: string | null = null;
  const open: ClosableDb[] = [];

  afterAll(async () => {
    for (const db of open) await db.close().catch(() => {});
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  });

  it(
    'indexes the smoke launch from the deployment block, and the API serves it',
    async () => {
      const config = parseIndexerConfig({
        DATABASE_URL: 'postgres://unused.test/starkets',
        STARKETS_NETWORK: 'sepolia',
        ...(process.env.STARKNET_RPC_URL === undefined
          ? {}
          : { STARKNET_RPC_URL: process.env.STARKNET_RPC_URL }),
      });
      const { network } = config;
      expect(network.deploymentBlock).toBe(START_BLOCK);
      expect(SMOKE_BLOCKS.claim).toBe(CLAIM_BLOCK);

      const data = mkdtempSync(join(tmpdir(), 'starkets-e2e-sepolia-'));
      dir = data;
      const db = await createTestDb(data);
      const lockDb = await createTestDb();
      open.push(db, lockDb);
      const signals = new EventEmitter();
      const lines: string[] = [];
      let stopped = false;
      const run = runIndexer({
        config,
        db,
        lockSession: { db: lockDb, closed: new Promise(() => {}), close: () => lockDb.close() },
        createRpc: (options) => {
          const rpc = createRpc(network.rpcUrl, options);
          // The chain ends at STOP_BLOCK as far as this run knows.
          return { ...rpc, blockNumber: async () => Math.min(await rpc.blockNumber(), STOP_BLOCK) };
        },
        // Read-only RPC only: metadata is never fetched here.
        fetchPinned: async () => {
          throw new Error('no metadata fetch in this test');
        },
        resolveHost: async () => {
          throw new Error('no metadata fetch in this test');
        },
        runPointsEpochs: async () => 0,
        signals,
        exit: () => {
          throw new Error('the indexer asked to exit at once');
        },
        log: {
          info: (l) => lines.push(l),
          warn: (l) => lines.push(`warn: ${l}`),
          error: (l) => lines.push(`error: ${l}`),
        },
      });
      // A run that rejects stops the wait as one that resolves; `await run` below reports it.
      const stop = () => {
        stopped = true;
      };
      run.then(stop, stop);

      // Indexed once the cursor reaches the stop block; the indexer then idles, and is stopped.
      const deadline = Date.now() + 8 * 60_000;
      for (;;) {
        if (stopped) throw new Error(`the indexer stopped early:\n${lines.join('\n')}`);
        const [state] = await db.select().from(indexerState);
        if (state?.cursorBlock === STOP_BLOCK) break;
        if (Date.now() > deadline) throw new Error(`not indexed in time:\n${lines.join('\n')}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      signals.emit('SIGTERM');
      expect(await run).toBe(0);
      expect(lines.filter((l) => l.startsWith('error: '))).toEqual([]);
      expect(lines).toContain(`Indexing sepolia from block ${START_BLOCK}.`);

      // The API, in process, over the same database reopened from its directory.
      const apiDb = await createTestDb(data);
      open.push(apiDb);
      const [claim] = await apiDb.select().from(claims);
      expect(claim).toMatchObject({ blockNumber: CLAIM_BLOCK, quoteAmount: CLAIMED_QUOTE });
      const app = createApp({
        db: apiDb,
        network: loadNetwork('sepolia', {}),
        hermesFetch: async () => {
          throw new Error('no network in this test');
        },
        ipfsGateway: 'https://ipfs.io/ipfs/',
        geo: parseGeoPolicy({ TRUST_CF_HEADER: 'true' }),
      });
      const get = async (path: string) => {
        const res = await app.request(path, { headers: OPEN });
        expect([path, res.status]).toEqual([path, 200]);
        return ((await res.json()) as { data: unknown }).data;
      };

      const markets = (await get('/v1/markets?filter=new')) as { token: string }[];
      expect(markets.map((m) => m.token)).toContain(SMOKE_TOKEN);

      const trades = (await get(`/v1/tokens/${SMOKE_TOKEN}/trades`)) as unknown[];
      expect(trades).toHaveLength(3);

      const earnings = (await get(`/v1/tokens/${SMOKE_TOKEN}/earnings`)) as {
        claimable: { quote: string };
        claimed: { quote: string };
      };
      expect(earnings.claimable.quote).toBe('0');
      expect(earnings.claimed.quote).toBe(toDecimalString(CLAIMED_QUOTE, 10n ** 18n));

      const holders = (await get(`/v1/tokens/${SMOKE_TOKEN}/holders`)) as {
        account: string;
        label?: string;
      }[];
      expect(holders.find((h) => h.account === network.ekubo.core)).toMatchObject({
        label: 'pool',
      });

      const health = (await get('/v1/health')) as { status: string; lag_seconds: number };
      expect(health).toMatchObject({
        indexed_block: STOP_BLOCK,
        status: 'ok',
        lag_seconds: expect.any(Number),
      });
    },
    10 * 60_000,
  );
});
