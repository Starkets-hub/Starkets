/**
 * Starts the API on `PORT` over the database at `DATABASE_URL`. It only reads: the indexer is a
 * separate process.
 */
import { serve } from '@hono/node-server';
import { loadNetwork } from '@starkets/chain';
import { createDb } from '@starkets/db';
import { createApp } from './app.ts';
import { geoStartupWarning, parseApiConfig } from './config.ts';

const config = parseApiConfig(process.env);
const geoWarning = geoStartupWarning(config.geo);
if (geoWarning !== null) console.warn(geoWarning);
const db = createDb(config.databaseUrl, { connectTimeoutSeconds: config.connectTimeoutSeconds });
const app = createApp({
  db,
  network: loadNetwork(config.network, process.env),
  hermesFetch: (url, init) => fetch(url, init),
  ipfsGateway: config.ipfsGateway,
  geo: config.geo,
});

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`Starkets API (${config.network}) listening on port ${info.port}`);
});

function shutdown() {
  server.close(() => {
    db.close().finally(() => process.exit(0));
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
