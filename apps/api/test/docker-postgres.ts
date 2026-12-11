/**
 * A throwaway PostgreSQL in Docker for the real-Postgres smoke test (`E2E_POSTGRES=1`). It runs
 * only the image already present locally (`POSTGRES_IMAGE`, never pulled), under a unique name,
 * published on 127.0.0.1 at a port Docker picks, with a password made up here and passed through
 * the environment, never on the command line. `remove` deletes that one container and its volume;
 * so do handlers for SIGINT, SIGTERM and process exit, in case teardown never runs. No other
 * container is ever listed, stopped or removed. Docker is driven through `execFile` with argument
 * arrays, never a shell string.
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createDb } from '@starkets/db';
import { sql } from 'drizzle-orm';

const run = promisify(execFile);

export const POSTGRES_IMAGE = 'postgres:17-alpine';
/** Every container this helper starts is named with this prefix and 12 hex digits. */
export const CONTAINER_PREFIX = 'starkets-e2e-';
const OWN_NAME = /^starkets-e2e-[0-9a-f]{12}$/;

export interface ThrowawayPostgres {
  name: string;
  host: string;
  port: number;
  /** `postgres://` URL of the `starkets` database, as the superuser. */
  url: string;
  remove(): Promise<void>;
}

/** `docker run` arguments for `name`; the password comes from the environment. */
export function runArgs(name: string): string[] {
  return [
    'run',
    '--detach',
    '--pull',
    'never',
    '--name',
    name,
    '--env',
    'POSTGRES_PASSWORD',
    '--env',
    'POSTGRES_DB=starkets',
    '--publish',
    '127.0.0.1::5432',
    POSTGRES_IMAGE,
  ];
}

/** `docker rm` arguments for `name`, which must be a name this helper makes. */
export function removeArgs(name: string): string[] {
  if (!OWN_NAME.test(name)) {
    throw new Error(`${JSON.stringify(name)} is not a container this helper started`);
  }
  return ['rm', '--force', '--volumes', name];
}

/** Removes container `name` synchronously, as a handler at exit or on a signal must. */
function removeSync(name: string): void {
  try {
    execFileSync('docker', removeArgs(name), {
      stdio: 'ignore',
      timeout: 30_000,
      windowsHide: true,
    });
  } catch {
    // Already gone, or Docker is not answering: nothing more can be done from here.
  }
}

/** Where exit and signals are heard: `process`, or an emitter in tests. */
export interface ExitSource {
  on(event: 'SIGINT' | 'SIGTERM' | 'exit', listener: () => void): unknown;
  removeListener(event: 'SIGINT' | 'SIGTERM' | 'exit', listener: () => void): unknown;
}

export interface GuardOptions {
  source?: ExitSource;
  removeSync?: (name: string) => void;
  /** Sends the signal again once the handlers are gone, so it ends the process as usual. */
  resignal?: (signal: 'SIGINT' | 'SIGTERM') => void;
}

/**
 * Removes container `name` if the process exits, or is interrupted, before teardown does. Returns
 * the function that unregisters every handler, which `remove` calls.
 */
export function guardRemoval(name: string, options: GuardOptions = {}): () => void {
  removeArgs(name);
  const source = options.source ?? process;
  const remove = options.removeSync ?? removeSync;
  const resignal = options.resignal ?? ((signal) => process.kill(process.pid, signal));
  const onExit = () => remove(name);
  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => () => {
    unregister();
    remove(name);
    resignal(signal);
  };
  const onInt = onSignal('SIGINT');
  const onTerm = onSignal('SIGTERM');
  function unregister(): void {
    source.removeListener('exit', onExit);
    source.removeListener('SIGINT', onInt);
    source.removeListener('SIGTERM', onTerm);
  }
  source.on('exit', onExit);
  source.on('SIGINT', onInt);
  source.on('SIGTERM', onTerm);
  return unregister;
}

async function docker(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run('docker', args, {
    timeout: 120_000,
    windowsHide: true,
    ...(env === undefined ? {} : { env }),
  });
  return stdout.trim();
}

/**
 * Whether the suite can run here: null when it can, else the one-line reason it is skipped.
 * Nothing is pulled or started.
 */
export async function unavailableReason(): Promise<string | null> {
  try {
    await docker(['version', '--format', '{{.Server.Version}}']);
  } catch {
    return 'E2E_POSTGRES skipped: Docker is not available (no docker CLI, or its daemon is not running).';
  }
  try {
    await docker(['image', 'inspect', '--format', '{{.Id}}', POSTGRES_IMAGE]);
  } catch {
    return `E2E_POSTGRES skipped: the local image ${POSTGRES_IMAGE} is absent, and this suite never pulls images.`;
  }
  return null;
}

/** Starts the container and waits until it answers over TCP; removes it again on failure. */
export async function startPostgres(): Promise<ThrowawayPostgres> {
  const name = `${CONTAINER_PREFIX}${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('hex');
  const unguard = guardRemoval(name);
  let removed = false;
  const remove = async () => {
    if (removed) return;
    removed = true;
    await docker(removeArgs(name)).catch(() => {});
    unguard();
  };
  try {
    await docker(runArgs(name), { ...process.env, POSTGRES_PASSWORD: password });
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
