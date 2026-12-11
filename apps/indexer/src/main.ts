/**
 * Starts the indexer: `pnpm --filter @starkets/indexer start`, with the environment described
 * in `.env.example`. The work is in `indexer.ts`; this file only reads the environment and
 * passes the real dependencies: the database pool, a dedicated lock connection, the RPC client,
 * the pinned HTTPS fetcher with its DNS resolver (never the global `fetch`) and `process` as
 * the signal source.
 *
 * Exit codes: 0 after a clean stop on SIGINT or SIGTERM, 1 on a failure, a lost writer lock or a
 * second signal, 2 on invalid configuration.
 */
import { createDb, createSessionDb } from '@starkets/db';
import { type IndexerConfig, parseIndexerConfig } from './config.ts';
import { dnsResolveHost } from './dns-resolve.ts';
import { runIndexer } from './indexer.ts';
import { pinnedHttpsFetch } from './pinned-https.ts';
import { createRpc } from './rpc.ts';

let config: IndexerConfig;
try {
  config = parseIndexerConfig(process.env);
} catch (err) {
  // The message names the variable and never repeats a URL beyond its scheme and host.
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

const db = createDb(config.databaseUrl);
const lockSession = createSessionDb(config.databaseUrl);
const code = await runIndexer({
  config,
  db,
  lockSession: {
    db: lockSession,
    closed: lockSession.closed,
    close: () => lockSession.close(),
  },
  createRpc: (options) => createRpc(config.network.rpcUrl, options),
  fetchPinned: pinnedHttpsFetch,
  resolveHost: dnsResolveHost,
  signals: process,
  exit: (c) => process.exit(c),
});
process.exit(code);
