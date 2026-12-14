// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareStandalone } from '../scripts/start.mjs';

let app: string;

function write(path: string, content: string) {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), content);
}

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), 'web-start-'));
});
afterEach(() => {
  rmSync(app, { recursive: true, force: true });
});

describe('prepareStandalone', () => {
  it('puts the static files and public folder where the standalone server reads them', () => {
    write('.next/required-server-files.json', JSON.stringify({ relativeAppDir: 'apps/web' }));
    write('.next/standalone/apps/web/server.js', '');
    write('.next/static/chunks/main.js', 'main');
    write('.next/standalone/apps/web/.next/static/chunks/stale.js', 'stale');
    write('public/robots.txt', 'robots');

    const server = prepareStandalone(app);

    const served = join(app, '.next/standalone/apps/web');
    expect(server).toBe(join(served, 'server.js'));
    expect(readFileSync(join(served, '.next/static/chunks/main.js'), 'utf8')).toBe('main');
    expect(existsSync(join(served, '.next/static/chunks/stale.js'))).toBe(false);
    expect(readFileSync(join(served, 'public/robots.txt'), 'utf8')).toBe('robots');
  });

  it('works without a public folder', () => {
    write('.next/required-server-files.json', JSON.stringify({ relativeAppDir: '' }));
    write('.next/standalone/server.js', '');
    write('.next/static/chunks/main.js', 'main');
    expect(prepareStandalone(app)).toBe(join(app, '.next/standalone/server.js'));
    expect(existsSync(join(app, '.next/standalone/public'))).toBe(false);
  });

  it('says to build first when there is no build', () => {
    expect(() => prepareStandalone(app)).toThrow(
      /^There is no production build; run pnpm --filter web build first\.$/,
    );
  });

  it('says what is wrong when the build has no standalone server', () => {
    write('.next/required-server-files.json', JSON.stringify({ relativeAppDir: 'apps/web' }));
    expect(() => prepareStandalone(app)).toThrow(/standalone server/);
  });
});
