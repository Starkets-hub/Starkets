/**
 * The entrypoint itself, as a child process: a configuration error ends it before it connects
 * anywhere, with one line naming the variable and exit code 2.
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

  it('never prints a secret from an invalid URL', () => {
    const r = runMain({
      DATABASE_URL: 'postgres://indexer:hunter2@db.test/starkets',
      STARKNET_RPC_URL: 'ftp://rpc.example.com/v2/hunter2',
    });
    expect(r.status).toBe(2);
    expect(r.stderr.trim()).toBe(
      'STARKNET_RPC_URL must be an http(s) URL; got ftp://rpc.example.com/***.',
    );
    expect(`${r.stdout}${r.stderr}`).not.toContain('hunter2');
  });
});
