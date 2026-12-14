import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

describe('package scripts', () => {
  it('run every Next.js command through the launcher that turns telemetry off', () => {
    for (const name of ['dev', 'build']) {
      expect(pkg.scripts[name], name).toMatch(/^node scripts\/next\.mjs /);
    }
    // start runs the standalone server, which builds no telemetry client; the script turns the
    // variable on all the same.
    expect(pkg.scripts.start).toBe('node scripts/start.mjs');
    expect(readFileSync(join(root, 'scripts', 'start.mjs'), 'utf8')).toContain(
      "process.env.NEXT_TELEMETRY_DISABLED = '1';",
    );
    for (const [name, script] of Object.entries(pkg.scripts)) {
      expect(script, name).not.toMatch(/(^|[\s;&|])next\s/);
    }
  });

  it('serve dev and start on port 3001, leaving 3000 to the API', () => {
    expect(pkg.scripts.dev).toBe('node scripts/next.mjs dev --port 3001');
    expect(readFileSync(join(root, 'scripts', 'start.mjs'), 'utf8')).toContain(
      "process.env.PORT = '3001';",
    );
  });

  it('the launcher reports Next.js telemetry as disabled', () => {
    // Every place a settings file could be written points at a throwaway directory, so this
    // test can never touch the real user settings, and the variable is removed from the
    // inherited environment, so only the launcher can set it.
    const home = mkdtempSync(join(tmpdir(), 'web-telemetry-'));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        XDG_CONFIG_HOME: home,
      };
      delete env.NEXT_TELEMETRY_DISABLED;
      const run = spawnSync(process.execPath, ['scripts/next.mjs', 'telemetry', 'status'], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toMatch(/Status: .*Disabled/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('a bad setting', () => {
  it('stops the build with exit 2 and one sentence, as the API and the indexer do', () => {
    const run = spawnSync(process.execPath, ['scripts/next.mjs', 'build'], {
      cwd: root,
      env: { ...process.env, IPFS_GATEWAY: 'http://gw.example/ipfs/' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status).toBe(2);
    expect(run.stderr.trim()).toBe(
      'IPFS_GATEWAY must be an https URL ending in "/"; got "http://gw.example/ipfs/".',
    );
    expect(`${run.stdout}${run.stderr}`).not.toMatch(/^\s+at /m);
  }, 30_000);
});
