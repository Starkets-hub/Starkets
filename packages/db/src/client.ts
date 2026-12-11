/**
 * Database handles. `createDb` is the production path (postgres.js); `createTestDb` runs PGlite
 * in memory with the committed migrations applied. Both return the same `Db` type, so indexer
 * and API code never depends on the driver.
 */
import { fileURLToPath } from 'node:url';
import type { SQL } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.ts';

export type Schema = typeof schema;

/** A Drizzle database over either driver. */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;

/** The transaction handle `db.transaction` passes to its callback. Handlers receive it. */
export type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** A `Db` that owns its connection; `close` releases it. */
export type ClosableDb = Db & { close(): Promise<void> };

/**
 * Runs raw SQL and returns its rows on either driver (postgres.js returns an array, PGlite an
 * object with `rows`). Raw rows skip the column mappers: values arrive as the driver parses them,
 * so cast numerics and int8 to `text` in SQL and convert explicitly.
 */
export async function queryRows<T extends Record<string, unknown>>(
  db: Db | DbTx,
  query: SQL,
): Promise<T[]> {
  const res: unknown = await db.execute(query);
  if (Array.isArray(res)) return res as T[];
  if (typeof res === 'object' && res !== null && Array.isArray((res as { rows?: unknown }).rows)) {
    return (res as { rows: T[] }).rows;
  }
  throw new TypeError('unexpected raw query result shape from the database driver');
}

/** The committed drizzle-kit migrations. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../drizzle', import.meta.url));

export interface CreateDbOptions {
  /** Maximum pool connections. Default 10. */
  max?: number;
  /** Seconds to wait for a new connection; the postgres.js default (30) when absent. */
  connectTimeoutSeconds?: number;
  /**
   * Seconds one statement may wait and run (postgres.js `query_timeout`); none when absent. A
   * statement past it is cancelled and rejects with `QUERY_TIMEOUT`; when a silent server does
   * not answer the cancel within 5 s either, the connection is closed. The backstop for a
   * connection that went silent, which TCP alone notices only after many minutes.
   */
  queryTimeoutSeconds?: number;
}

/** The postgres.js options `options` sets. */
function timeouts(options: CreateDbOptions) {
  return {
    ...(options.connectTimeoutSeconds === undefined
      ? {}
      : { connect_timeout: options.connectTimeoutSeconds }),
    ...(options.queryTimeoutSeconds === undefined
      ? {}
      : { query_timeout: options.queryTimeoutSeconds }),
  };
}

/** Connects to PostgreSQL at `url` with postgres.js. Does not run migrations. */
export function createDb(url: string, options: CreateDbOptions = {}): ClosableDb {
  const client = postgres(url, {
    max: options.max ?? 10,
    onnotice: () => {},
    ...timeouts(options),
  });
  const db = drizzle(client, { schema });
  return Object.assign(db, { close: () => client.end() });
}

/**
 * A `Db` on one dedicated connection, with `closed` settling when that connection ends (dropped,
 * or closed with `close`). For state that lives in a database session, such as a session-level
 * advisory lock: the connection is never recycled for age or idleness. If it drops, a later
 * query opens a new session, which holds none of that state, so callers watch `closed`.
 */
export type SessionDb = ClosableDb & { closed: Promise<void> };

/** Connects one dedicated session to PostgreSQL at `url` with postgres.js. */
export function createSessionDb(url: string, options: CreateDbOptions = {}): SessionDb {
  let settle: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const client = postgres(url, {
    max: 1,
    idle_timeout: null,
    max_lifetime: null,
    onnotice: () => {},
    onclose: () => settle(),
    ...timeouts(options),
  });
  const db = drizzle(client, { schema });
  return Object.assign(db, {
    closed,
    close: async () => {
      await client.end();
      settle();
    },
  });
}

/**
 * A PGlite database with every migration applied, for tests: in memory, or kept in `dataDir`
 * (created if missing), where it survives a close and a reopen. PGlite is loaded on demand, so
 * production installs never need it.
 */
export async function createTestDb(dataDir?: string): Promise<ClosableDb> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle: drizzlePglite } = await import('drizzle-orm/pglite');
  const { migrate } = await import('drizzle-orm/pglite/migrator');
  const client = dataDir === undefined ? new PGlite() : new PGlite(dataDir);
  const db = drizzlePglite(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return Object.assign(db, { close: () => client.close() });
}
