/**
 * Test support for other workspace packages: a database holding the Sepolia smoke launch exactly
 * as the real poller and handlers index it. Exposed as `@starkets/indexer/testing` so the API
 * tests read genuine indexed rows; nothing outside tests may import it. The notification
 * channels and payloads are exposed too, and the moderation CLI's write, so the stream tests
 * notify exactly as the poller and the moderation CLI do. The indexer process itself, its writer
 * lock and the fake chain are exposed for the API's real-Postgres smoke test.
 */
import { loadNetwork, type Network } from '@starkets/chain';
import { type ClosableDb, createTestDb } from '@starkets/db';
import { createHandlers } from '../src/handlers/index.ts';
import { createPoller } from '../src/poller.ts';
import { staticQuoteUsd } from '../src/prices.ts';
import { createRpc } from '../src/rpc.ts';
import { SMOKE_TOKEN } from './fake-rpc.ts';
import { indexToHead } from './harness.ts';
import { DEPLOYER, SMOKE_BLOCKS, SMOKE_POOL_ID, STRK, smokeChain } from './smoke.ts';

export { parseIndexerConfig } from '../src/config.ts';
export { type IndexerLog, runIndexer } from '../src/indexer.ts';
export {
  applyModeration,
  MODERATION_CHANNEL,
  type ModerationNotice,
  moderationPayload,
} from '../src/moderation.ts';
export { NOTIFY_CHANNEL, notifyPayload } from '../src/poller.ts';
export { createRpc } from '../src/rpc.ts';
export { acquireWriterLock, WRITER_LOCK_KEY, WriterLockHeldError } from '../src/writer-lock.ts';
export { i129, u256 } from './events.ts';
export { FakeChain, felt, fixtureTx } from './fake-rpc.ts';
export { addAt, smokeChain } from './smoke.ts';
export { DEPLOYER, SMOKE_BLOCKS, SMOKE_POOL_ID, SMOKE_TOKEN, STRK };

export interface SmokeReplay {
  db: ClosableDb;
  network: Network;
  /** Block timestamps of the five smoke transactions, by fixture name. */
  timestamps: Readonly<Record<keyof typeof SMOKE_BLOCKS, number>>;
  /** The indexed head block. */
  head: number;
}

/**
 * A migrated in-memory database with the smoke launch, its TradeRouter buy and sell, the fee
 * collection and the claim indexed through the real poller. `updatedAt` is written to
 * `indexer_state.updated_at` (unix seconds). The caller closes `db`.
 */
export async function replaySmoke(updatedAt: number): Promise<SmokeReplay> {
  const network = loadNetwork('sepolia', {});
  const { chain } = smokeChain(network);
  const db = await createTestDb();
  const rpc = createRpc('http://rpc.test', { fetch: chain.fetch, sleep: async () => {} });
  const handlers = createHandlers({ network, quoteUsdRay: staticQuoteUsd(network) });
  await indexToHead(createPoller({ rpc, db, network, handlers, now: () => updatedAt }));
  const ts = (n: number) => chain.block(n).timestamp;
  return {
    db,
    network,
    head: chain.head,
    timestamps: {
      launch: ts(SMOKE_BLOCKS.launch),
      buy: ts(SMOKE_BLOCKS.buy),
      sell: ts(SMOKE_BLOCKS.sell),
      collect: ts(SMOKE_BLOCKS.collect),
      claim: ts(SMOKE_BLOCKS.claim),
    },
  };
}
