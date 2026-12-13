/**
 * The entrypoint itself, as a child process: an invalid configuration or a network it cannot
 * serve ends it before it connects anywhere, with one line and exit code 2, and no stack; a
 * rejection or exception nothing handled ends it with exit code 1 and a masked report.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

/** A localhost port nothing listens on right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function runMain(env: Record<string, string>, preload?: string) {
  const { PATH, SystemRoot } = process.env;
  const args = preload === undefined ? [MAIN] : ['--import', preload, MAIN];
  return spawnSync(process.execPath, args, {
    env: {
      ...(PATH === undefined ? {} : { PATH }),
      ...(SystemRoot === undefined ? {} : { SystemRoot }),
      ...env,
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
}

describe('main', () => {
  it('exits 2 with one line when DATABASE_URL is missing', () => {
    const r = runMain({});
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr.trim().split('\n')).toEqual([
      'DATABASE_URL is not set; set it to the PostgreSQL URL the indexer writes to.',
    ]);
  });

  it('exits 2 with one line for a network it cannot serve', () => {
    const r = runMain({
      DATABASE_URL: 'postgres://api:hunter2@db.test/starkets',
      STARKETS_NETWORK: 'mainnet',
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr.trim().split('\n')).toEqual(['mainnet has no Starkets deployment']);
  });

  it('exits 1 on an unhandled rejection with a masked line and frames, never the raw error', async () => {
    // Rejects once the API runs, with a field Node's own report would print.
    const crash = [
      'setTimeout(() => {',
      "  const err = new Error('boom at postgres://api:hunter2@db.test/x');",
      "  err.connection = 'postgres://api:hunter2@db.test/x';",
      '  Promise.reject(err);',
      '}, 500);',
    ].join('\n');
    // A preload file, so its frames name a file: location, as the API's own frames do.
    const dir = mkdtempSync(join(tmpdir(), 'starkets-main-'));
    const preload = join(dir, 'crash.mjs');
    writeFileSync(preload, crash);
    let r: ReturnType<typeof runMain>;
    try {
      r = runMain(
        {
          DATABASE_URL: 'postgres://api:hunter2@127.0.0.1:1/starkets',
          PORT: String(await freePort()),
          DATABASE_CONNECT_TIMEOUT_SECONDS: '1',
        },
        pathToFileURL(preload).href,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(r.status).toBe(1);
    const report = r.stderr.slice(r.stderr.indexOf('Unhandled rejection'));
    const [head, ...frames] = report.trim().split('\n');
    expect(head).toBe('Unhandled rejection (boom at postgres://db.test/***); exiting.');
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^ {4}at /);
    expect(`${r.stdout}${r.stderr}`).not.toContain('hunter2');
  });

  it('never prints a secret from an invalid URL', () => {
    const r = runMain({
      DATABASE_URL: 'postgres://api:hunter2@db.test/starkets',
      DATABASE_LISTEN_URL: 'mysql://api:hunter2@db.test/starkets',
    });
    expect(r.status).toBe(2);
    expect(r.stderr.trim()).toBe(
      'DATABASE_LISTEN_URL must be a postgres:// or postgresql:// URL; got mysql://db.test/***.',
    );
    expect(`${r.stdout}${r.stderr}`).not.toContain('hunter2');
  });

  it('exits 2 with one line for a malformed escape in the IPFS_PIN_URL credentials', () => {
    const r = runMain({
      DATABASE_URL: 'postgres://api:hunter2@db.test/starkets',
      IPFS_PIN_URL: 'http://pinner:hunter2%zz@127.0.0.1:5001',
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr.trim().split('\n')).toEqual([
      'IPFS_PIN_URL has a malformed percent escape in its user name or password; write a literal % as %25.',
    ]);
    expect(`${r.stdout}${r.stderr}`).not.toContain('hunter2');
  });
});
