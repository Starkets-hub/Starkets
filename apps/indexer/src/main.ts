/**
 * Starts the indexer: `pnpm --filter @starkets/indexer start`, with the environment described
 * in `.env.example`. The work is in `indexer.ts`; this file only reads the environment and
 * passes the real dependencies: the database pool, a dedicated lock connection, the RPC client,
 * the pinned HTTPS fetcher with its DNS resolver (never the global `fetch`) and `process` as
 * the signal source.
 *
 * Exit codes: 0 after a clean stop on SIGINT or SIGTERM, 1 on a failure, a lost writer lock, a
 * second signal or an unhandled rejection or exception, 2 on invalid configuration.
 */
import { createDb, createSessionDb } from '@starkets/db';
import { type IndexerConfig, parseIndexerConfig } from './config.ts';
import { dnsResolveHost } from './dns-resolve.ts';
import { installCrashHandlers, runIndexer } from './indexer.ts';
import { pinnedHttpsFetch } from './pinned-https.ts';
import { createRpc } from './rpc.ts';

installCrashHandlers(
  process,
  (line) => console.error(line),
  (code) => process.exit(code),
);

let config: IndexerConfig;
try {
  config = parseIndexerConfig(process.env);
} catch (err) {
  // The message names the variable and never repeats a URL beyond its scheme and host.
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

// Every statement has a deadline, so a connection that went silent can neither hold up
// shutdown nor hide the loss of the writer lock (see `.env.example`).
const db = createDb(config.databaseUrl, { queryTimeoutSeconds: config.queryTimeoutSeconds });
const lockSession = createSessionDb(config.databaseUrl, {
  queryTimeoutSeconds: config.lockTimeoutSeconds,
});
const code = await runIndexer({
  config,
  db,
  lockSession: {
    db: lockSession,
    closed: lockSession.closed,
    close: () => lockSession.close(),
  },
  // The driver gives up a silent statement after the timeout plus its 5 s cancel wait.
  lockOptions: { checkTimeoutMs: (config.lockTimeoutSeconds + 5) * 1000 },
  createRpc: (options) => createRpc(config.network.rpcUrl, options),
  fetchPinned: pinnedHttpsFetch,
  resolveHost: dnsResolveHost,
  signals: process,
  exit: (c) => process.exit(c),
});
process.exit(code);
