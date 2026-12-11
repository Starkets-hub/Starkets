/**
 * A throwaway PostgreSQL in Docker for the real-Postgres smoke test (`E2E_POSTGRES=1`). It runs
 * only the image already present locally (`POSTGRES_IMAGE`, never pulled), under a unique name,
 * published on 127.0.0.1 at a port Docker picks, with a password made up here. `remove` deletes
 * that one container and its volume; no other container is ever listed, stopped or removed.
 * Docker is driven through `execFile` with argument arrays, never a shell string.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createDb } from '@starkets/db';
import { sql } from 'drizzle-orm';

const run = promisify(execFile);

export const POSTGRES_IMAGE = 'postgres:17-alpine';
/** Every container this helper starts is named with this prefix and random hex. */
export const CONTAINER_PREFIX = 'starkets-e2e-';

export interface ThrowawayPostgres {
  name: string;
  host: string;
  port: number;
  /** `postgres://` URL of the `starkets` database, as the superuser. */
  url: string;
  remove(): Promise<void>;
}

async function docker(args: string[]): Promise<string> {
  const { stdout } = await run('docker', args, { timeout: 120_000, windowsHide: true });
  return stdout.trim();
}

/** Whether `POSTGRES_IMAGE` is present locally. */
export async function imagePresent(): Promise<boolean> {
  try {
    await docker(['image', 'inspect', '--format', '{{.Id}}', POSTGRES_IMAGE]);
    return true;
  } catch {
    return false;
  }
}

/** Starts the container and waits until it answers over TCP; removes it again on failure. */
export async function startPostgres(): Promise<ThrowawayPostgres> {
  if (!(await imagePresent())) {
    throw new Error(
      `The local Docker image ${POSTGRES_IMAGE} is absent, so the E2E_POSTGRES suite cannot run (it never pulls images).`,
    );
  }
  const name = `${CONTAINER_PREFIX}${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('hex');
  let removed = false;
  const remove = async () => {
    if (removed) return;
    removed = true;
    await docker(['rm', '--force', '--volumes', name]).catch(() => {});
  };
  try {
    await docker([
      'run',
      '--detach',
      '--pull',
      'never',
      '--name',
      name,
      '--env',
      `POSTGRES_PASSWORD=${password}`,
      '--env',
      'POSTGRES_DB=starkets',
      '--publish',
      '127.0.0.1::5432',
      POSTGRES_IMAGE,
    ]);
    const mapped = await docker(['port', name, '5432/tcp']);
    const match = /^127\.0\.0\.1:(\d+)$/m.exec(mapped);
    if (match === null) throw new Error(`unexpected port mapping ${JSON.stringify(mapped)}`);
    const port = Number(match[1]);
    const url = `postgres://postgres:${password}@127.0.0.1:${port}/starkets`;
    await waitUntilReady(url);
    return { name, host: '127.0.0.1', port, url, remove };
  } catch (err) {
    await remove();
    throw err;
  }
}

/**
 * Waits for a query to succeed over TCP. The image's first start runs its init scripts on a
 * server that listens on the socket only, then restarts: TCP answers only the final server.
 */
async function waitUntilReady(url: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const db = createDb(url, { max: 1, connectTimeoutSeconds: 2 });
    try {
      await db.execute(sql`select 1`);
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
    } finally {
      await db.close().catch(() => {});
    }
    await delay(500);
  }
}
