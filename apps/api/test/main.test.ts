/**
 * The entrypoint itself, as a child process: an invalid configuration or a network it cannot
 * serve ends it before it connects anywhere, with one line and exit code 2, and no stack.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

function runMain(env: Record<string, string>) {
  const { PATH, SystemRoot } = process.env;
  return spawnSync(process.execPath, [MAIN], {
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
});
