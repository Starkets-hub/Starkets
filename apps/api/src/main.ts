/**
 * Starts the API on `PORT` over the database at `DATABASE_URL`. It only reads: the indexer is a
 * separate process. The live stream listens for the indexer's notifications on a connection of
 * its own, outside the query pool, at `DATABASE_LISTEN_URL` (by default `DATABASE_URL`), which
 * must be a direct or session-mode connection: LISTEN never delivers through a transaction-mode
 * PgBouncer.
 */
import { serve } from '@hono/node-server';
import { loadNetwork } from '@starkets/chain';
import { createDb, createNotifier } from '@starkets/db';
import { createApp } from './app.ts';
import { geoStartupWarning, maskUrl, parseApiConfig } from './config.ts';

/** Wait before listening again when the database refused the listen connection. */
const LISTEN_RETRY_MS = 5_000;

const config = parseApiConfig(process.env);
const geoWarning = geoStartupWarning(config.geo);
if (geoWarning !== null) console.warn(geoWarning);
const db = createDb(config.databaseUrl, { connectTimeoutSeconds: config.connectTimeoutSeconds });
const notifier = createNotifier(config.listenUrl, {
  connectTimeoutSeconds: config.connectTimeoutSeconds,
});
const app = createApp({
  db,
  network: loadNetwork(config.network, process.env),
  hermesFetch: (url, init) => fetch(url, init),
  ipfsGateway: config.ipfsGateway,
  geo: config.geo,
  stream: {
    notifier,
    maxConnections: config.stream.maxConnections,
    seedConcurrency: config.stream.seedConcurrency,
  },
});
if (app.stream === null) throw new Error('the app was built without its stream');
const stream = app.stream;

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`Starkets API (${config.network}) listening on port ${info.port}`);
});
stream.injectWebSocket(server);

let stopping = false;
let retry: ReturnType<typeof setTimeout> | undefined;

/** Listens for the indexer; REST serves meanwhile, and a database that is down is retried. */
function listen(): void {
  stream.start().catch((err: unknown) => {
    if (stopping) return;
    // A driver error may quote the connection string: only its scheme and host are logged.
    const reason = (err instanceof Error ? err.message : String(err)).replace(
      /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi,
      (url) => maskUrl(url),
    );
    console.error(`Live stream cannot listen yet (${reason}); retrying in 5 s.`);
    retry = setTimeout(listen, LISTEN_RETRY_MS);
  });
}
listen();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(retry);
  // Sockets close with 1001 first, then the stream stops listening.
  await stream.close().catch((err: unknown) => console.error(err));
  server.close(() => {
    Promise.allSettled([db.close(), notifier.close()]).finally(() => process.exit(0));
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
