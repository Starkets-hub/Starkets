// @vitest-environment node
// Builds the app and serves it as production does, then checks the nonce on real responses.
// It rewrites .next and takes port 3001, so it runs only with E2E_WEB=1.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const origin = 'http://localhost:3001';
let server: ChildProcess | undefined;
let output = '';

async function reachable(): Promise<boolean> {
  try {
    await fetch(origin, { method: 'HEAD' });
    return true;
  } catch {
    return false;
  }
}

/** The nonce of a response's policy, and the opening tag of every script in its body. */
async function page(path: string) {
  const response = await fetch(origin + path);
  const policy = response.headers.get('content-security-policy') ?? '';
  const nonce = /script-src[^;]*'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)?.[1];
  const scripts = (await response.text()).match(/<script\b[^>]*>/g) ?? [];
  return { response, nonce, scripts };
}

describe.skipIf(!process.env.E2E_WEB)('production server', () => {
  beforeAll(async () => {
    if (await reachable()) throw new Error('Port 3001 is in use; stop what serves it first.');
    const build = spawnSync(process.execPath, ['scripts/next.mjs', 'build'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 180_000,
    });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    server = spawn(process.execPath, ['scripts/start.mjs'], { cwd: root });
    server.stdout?.on('data', (chunk) => {
      output += chunk;
    });
    server.stderr?.on('data', (chunk) => {
      output += chunk;
    });
    const deadline = Date.now() + 30_000;
    while (!(await reachable())) {
      if (Date.now() > deadline) throw new Error(`The server did not start:\n${output}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }, 240_000);

  afterAll(() => {
    server?.kill();
  });

  it('stamps every script of a page with the nonce of its own policy', async () => {
    for (const [path, status] of [
      ['/', 200],
      ['/does-not-exist', 404],
    ] as const) {
      const { response, nonce, scripts } = await page(path);
      expect(response.status, path).toBe(status);
      expect(nonce, path).toBeDefined();
      expect(scripts.length, path).toBeGreaterThan(0);
      for (const tag of scripts) expect(tag, path).toContain(`nonce="${nonce}"`);
      expect(response.headers.get('referrer-policy'), path).toBe('no-referrer');
    }
  });

  it('uses a new nonce for every request', async () => {
    const first = await page('/');
    const second = await page('/');
    expect(second.nonce).not.toBe(first.nonce);
  });

  it('serves the favicon as an icon, not as a page', async () => {
    const response = await fetch(`${origin}/favicon.ico`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/x-icon');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      readFileSync(join(root, 'app', 'favicon.ico')),
    );
  });

  it('starts without warnings', () => {
    expect(output).toContain('Ready');
    expect(output).not.toMatch(/warn|\u26a0/i);
  });
});
