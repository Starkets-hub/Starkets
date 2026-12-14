import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

/** Every text source file of the app, outside dependencies and build output, as a/b/c paths. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === '.next') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:[cm]?[jt]sx?|css|json|md)$/.test(entry.name)
      ? [relative(root, path).split(sep).join('/')]
      : [];
  });
}

const read = (file: string) => readFileSync(join(root, file), 'utf8');

/** Files whose lines match a pattern, with the matching text. */
function offenders(pattern: RegExp, allowed: (file: string) => boolean): string[] {
  return sourceFiles(root)
    .filter((file) => !allowed(file))
    .flatMap((file) =>
      [...read(file).matchAll(new RegExp(pattern, `${pattern.flags}g`))].map(
        (m) => `${file}: ${m[0]}`,
      ),
    );
}

// The tokens define the colours, and the tokens test restates the spec values to check them.
const SPEC = ['styles/tokens.css', 'test/tokens.test.ts', 'test/colour-rules.test.ts'];
const except =
  (...files: string[]) =>
  (file: string) =>
    SPEC.includes(file) || files.includes(file);

describe('colour rules', () => {
  it('no raw hex colour outside styles/tokens.css', () => {
    expect(offenders(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/i, except())).toEqual([]);
  });

  // Tests may name these classes to assert them; the rules are about where the app applies them.
  const inTests = (file: string) => file.startsWith('test/');

  it('gold marks only stock badges', () => {
    const allowed = except('components/ui/StockBadge.tsx');
    expect(offenders(/\b[\w:-]*-stock(?:\/\d+)?\b/, (f) => allowed(f) || inTests(f))).toEqual([]);
  });

  it('the gradient fills only the primary button among the UI kit', () => {
    const allowed = except('components/ui/Button.tsx');
    expect(offenders(/gradient-button/, (f) => allowed(f) || inTests(f))).toEqual([]);
  });
});
