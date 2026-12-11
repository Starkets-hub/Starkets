/**
 * The migrate entrypoint as a child process: a failure ends it with one masked line and exit
 * code 1, never a stack or an error object that could carry the connection string.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATE = fileURLToPath(new URL('../src/migrate.ts', import.meta.url));

function runMigrate(env: Record<string, string>) {
  const { PATH, SystemRoot } = process.env;
  return spawnSync(process.execPath, [MIGRATE], {
    env: {
      ...(PATH === undefined ? {} : { PATH }),
      ...(SystemRoot === undefined ? {} : { SystemRoot }),
      ...env,
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
}

describe('migrate', () => {
  it('fails with one masked line when the database refuses the connection', () => {
    // Port 1 on the loopback address: refused at once, without DNS.
    const r = runMigrate({ DATABASE_URL: 'postgres://migrator:hunter2(x)@127.0.0.1:1/starkets' });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    const lines = r.stderr.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Migrations failed \(.+\)\.$/);
    expect(r.stderr).not.toContain('hunter2');
  });
});
