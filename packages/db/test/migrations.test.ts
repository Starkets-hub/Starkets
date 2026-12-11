import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createTestDb, indexerState, MIGRATIONS_DIR } from '../src/index.ts';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
// drizzle-kit exports no subpaths; its CLI entry sits at the package root.
const DRIZZLE_KIT = join(PACKAGE_DIR, 'node_modules', 'drizzle-kit', 'bin.cjs');

/** Every file under `dir`, relative to it, sorted. */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name).slice(dir.length + 1))
    .sort();
}

describe('committed migrations', () => {
  it('match the schema: drizzle-kit generate finds nothing to add', () => {
    // drizzle-kit resolves `--out` against the working directory even when it is absolute, so the
    // scratch copy lives inside the package (under the ignored node_modules) and is passed relative.
    const cache = join(PACKAGE_DIR, 'node_modules', '.cache');
    mkdirSync(cache, { recursive: true });
    const out = mkdtempSync(join(cache, 'migrations-'));
    try {
      cpSync(MIGRATIONS_DIR, out, { recursive: true });
      const before = listFiles(out);
      expect(before.some((f) => f.endsWith('.sql'))).toBe(true);
      const res = spawnSync(
        process.execPath,
        [
          DRIZZLE_KIT,
          'generate',
          '--dialect',
          'postgresql',
          '--schema',
          'src/schema.ts',
          '--out',
          relative(PACKAGE_DIR, out),
        ],
        { cwd: PACKAGE_DIR, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('No schema changes');
      expect(listFiles(out)).toEqual(before);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('createTestDb on a data directory', () => {
  it('keeps its rows across a reopen, and migrating again changes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starkets-pglite-'));
    try {
      const first = await createTestDb(dir);
      await first.insert(indexerState).values({
        network: 'sepolia',
        cursorBlock: 42,
        cursorHash: null,
        headBlock: 42,
        updatedAt: 1,
      });
      await first.close();
      const again = await createTestDb(dir);
      const rows = await again.select().from(indexerState);
      await again.close();
      expect(rows).toEqual([expect.objectContaining({ network: 'sepolia', cursorBlock: 42 })]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
