/**
 * Starts the API on `PORT` over the database at `DATABASE_URL`. It only reads: the indexer is a
 * separate process. The live stream listens for the indexer's notifications on a connection of
 * its own, outside the query pool, at `DATABASE_LISTEN_URL` (by default `DATABASE_URL`), which
 * must be a direct or session-mode connection: LISTEN never delivers through a transaction-mode
 * PgBouncer.
 *
 * Exit codes: 0 after a clean stop on SIGINT or SIGTERM, 1 when that stop takes longer than
 * `SHUTDOWN_DEADLINE_MS` or on an unhandled rejection or exception (reported masked, as the
 * indexer does), 2 on invalid configuration or a network it cannot serve, before it connects
 * anywhere.
 */
import { serve } from '@hono/node-server';
import { loadNetwork, type Network } from '@starkets/chain';
import { createDb, createNotifier, installCrashHandlers, reasonOf } from '@starkets/db';
import { createApp } from './app.ts';
import { type ApiConfig, geoStartupWarning, parseApiConfig } from './config.ts';
import { pinnerFromConfig } from './pinning.ts';

/** Wait before listening again when the database refused the listen connection. */
const LISTEN_RETRY_MS = 5_000;

installCrashHandlers(
  process,
  (text) => console.error(text),
  (code) => process.exit(code),
);

let config: ApiConfig;
let network: Network;
try {
  config = parseApiConfig(process.env);
  network = loadNetwork(config.network, process.env);
} catch (err) {
  // One line, no stack: the message names the variable, and a URL in it keeps only its scheme
  // and host.
  console.error(reasonOf(err));
  process.exit(2);
}
const geoWarning = geoStartupWarning(config.geo);
if (geoWarning !== null) console.warn(geoWarning);
const db = createDb(config.databaseUrl, { connectTimeoutSeconds: config.connectTimeoutSeconds });
const notifier = createNotifier(config.listenUrl, {
  connectTimeoutSeconds: config.connectTimeoutSeconds,
});
const app = createApp({
  db,
  network,
  hermesFetch: (url, init) => fetch(url, init),
  ipfsGateway: config.ipfsGateway,
  geo: config.geo,
  webOrigins: config.webOrigins,
  pinner: pinnerFromConfig(config.pinning),
  maxUploadsInFlight: config.maxUploadsInFlight,
  stream: {
    notifier,
    maxConnections: config.stream.maxConnections,
    seedConcurrency: config.stream.seedConcurrency,
    listenWatchdogMs: config.stream.listenWatchdogSeconds * 1000,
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
    console.error(`Live stream cannot listen yet (${reasonOf(err)}); retrying in 5 s.`);
    retry = setTimeout(listen, LISTEN_RETRY_MS);
  });
}
listen();

/**
 * Longest a shutdown may take: the listen connections end within `NOTIFIER_END_TIMEOUT_MS`,
 * and this backstop covers anything else that hangs (a pool connection, a lingering socket),
 * so a SIGTERM always ends the process within a supervisor's usual grace period.
 */
const SHUTDOWN_DEADLINE_MS = 10_000;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(retry);
  setTimeout(() => {
    console.error(`Shutdown took longer than ${SHUTDOWN_DEADLINE_MS / 1000} s; exiting now.`);
    process.exit(1);
  }, SHUTDOWN_DEADLINE_MS).unref();
  // Sockets close with 1001 first, then the stream stops listening.
  await stream
    .close()
    .catch((err: unknown) => console.error(`Closing the live stream failed (${reasonOf(err)}).`));
  server.close(() => {
    Promise.allSettled([db.close(), notifier.close()]).finally(() => process.exit(0));
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
