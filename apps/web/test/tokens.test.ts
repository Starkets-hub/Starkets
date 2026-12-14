import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const tokensPath = join(root, 'styles', 'tokens.css');
const tokens = readFileSync(tokensPath, 'utf8');

/** Every `--name: value;` declaration of a stylesheet, comments removed, in source order. */
function declarations(css: string): [string, string][] {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...code.matchAll(/(--[\w-]+(?:\*)?)\s*:\s*([^;{}]+);/g)].map((m) => [
    m[1] as string,
    (m[2] as string).trim().replace(/\s+/g, ' '),
  ]);
}

/**
 * A value as the browser reads it: the repository formatter writes hex digits in lower case and
 * spaces after commas, which changes no colour.
 */
const canonical = (value: string) => value.toLowerCase().replace(/\s+/g, '');

/** The `@utility` blocks of a stylesheet, by name. */
function utilities(css: string): Map<string, string> {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return new Map(
    [...code.matchAll(/@utility\s+([\w-]+)\s*\{([^}]*)\}/g)].map((m) => [
      m[1] as string,
      m[2] as string,
    ]),
  );
}

// Spec 5.9.4, verbatim.
const COLOURS: Record<string, string> = {
  '--color-bg': '#07080B',
  '--color-surface-1': '#0D0F14',
  '--color-surface-2': '#12151C',
  '--color-surface-3': '#181C25',
  '--color-line': 'rgba(255,255,255,0.07)',
  '--color-line-hover': 'rgba(255,255,255,0.12)',
  '--color-fg-1': '#F2F4F8',
  '--color-fg-2': '#A6ACB8',
  '--color-fg-3': '#6B7180',
  '--color-accent': '#8B9CFF',
  '--color-up': '#2ED18A',
  '--color-down': '#FF5D6C',
  '--color-warn': '#F2B544',
  '--color-stock': '#E2C27D',
};

const GRADIENT_CLASSES = ['gradient-button', 'gradient-graduation', 'gradient-glow'];

describe('design tokens', () => {
  it('tokens.css defines every Global Constraints colour with its exact value', () => {
    const colours = declarations(tokens).filter(([name]) => name.startsWith('--color-'));
    // The default palette is cleared, so no colour outside the spec can be used.
    expect(colours[0]).toEqual(['--color-*', 'initial']);
    expect(
      Object.fromEntries(colours.slice(1).map(([name, value]) => [name, canonical(value)])),
    ).toEqual(
      Object.fromEntries(Object.entries(COLOURS).map(([name, value]) => [name, canonical(value)])),
    );
    expect(colours.length - 1).toBe(Object.keys(COLOURS).length);
  });

  it('text colours keep their contrast on the page and every surface', () => {
    // Ruling P4: fg-1 and fg-2 at least 4.5:1, fg-3 (placeholders, disabled, separators) 3:1.
    for (const surface of ['bg', 'surface-1', 'surface-2', 'surface-3']) {
      const back = COLOURS[`--color-${surface}`] as string;
      expect(contrast(COLOURS['--color-fg-1'] as string, back), surface).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrast(COLOURS['--color-fg-2'] as string, back), surface).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrast(COLOURS['--color-fg-3'] as string, back), surface).toBeGreaterThanOrEqual(3);
    }
  });

  it('defines the spec radii, type scale, weights, easing and durations', () => {
    const all = Object.fromEntries(declarations(tokens));
    expect(all).toMatchObject({
      '--radius-input': '10px',
      '--radius-card': '16px',
      '--radius-panel': '24px',
      '--text-eyebrow': '11px',
      '--text-eyebrow--letter-spacing': '0.08em',
      '--text-12': '12px',
      '--text-13': '13px',
      '--text-14': '14px',
      '--text-16': '16px',
      '--text-20': '20px',
      '--text-28': '28px',
      '--text-40': '40px',
      '--text-56': '56px',
      '--font-weight-normal': '400',
      '--font-weight-medium': '500',
      '--font-weight-semibold': '600',
      '--ease-standard': 'cubic-bezier(0.32, 0.72, 0, 1)',
      '--transition-duration-hover': '160ms',
      '--transition-duration-base': '240ms',
      '--transition-duration-slow': '400ms',
      '--container-page': '1320px',
      '--spacing-gutter': '24px',
    });
  });

  it('the gradient token is used by at most the three allowed classes', () => {
    const defined = declarations(tokens).filter(([name]) => name === '--gradient-brand');
    expect(defined.map(([, value]) => canonical(value))).toEqual([
      canonical('linear-gradient(135deg, #8B9CFF, #B79CFF)'),
    ]);

    const users = [...utilities(tokens)]
      .filter(([, body]) => body.includes('--gradient-brand'))
      .map(([name]) => name);
    expect(users.length).toBeLessThanOrEqual(3);
    expect(GRADIENT_CLASSES).toEqual(expect.arrayContaining(users));
    // Every use of the token in tokens.css sits inside one of those classes.
    expect(tokens.match(/var\(--gradient-brand\)/g)?.length).toBe(users.length);

    // The landing glow stays at or below 12% opacity.
    const glow = utilities(tokens).get('gradient-glow') ?? '';
    const opacity = Number(/opacity:\s*([\d.]+)/.exec(glow)?.[1]);
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThanOrEqual(0.12);

    // No other file in the app names the token, its second colour or any gradient at all.
    const forbidden =
      /--gradient-brand|#B79CFF|(linear|radial|conic)-gradient|bg-(linear|radial|conic|gradient)\b/i;
    const offenders = sourceFiles(root)
      .filter((file) => file !== tokensPath && file !== import.meta.filename)
      .filter((file) => forbidden.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });

  it('the theme produces the classes the components build on', async () => {
    const css = await buildCss([
      'bg-surface-2',
      'text-fg-2',
      'border-line',
      'rounded-card',
      'rounded-panel',
      'rounded-input',
      'rounded-full',
      'duration-hover',
      'ease-standard',
      'font-mono',
      'text-14',
      'max-w-page',
      'bg-red-500',
    ]);
    const rule = (selector: string) => {
      const m = new RegExp(`\\.${selector} \\{([^}]*)\\}`).exec(css);
      return m?.[1]?.replace(/\s+/g, ' ').trim();
    };
    expect(rule('bg-surface-2')).toBe('background-color: var(--color-surface-2);');
    expect(rule('text-fg-2')).toBe('color: var(--color-fg-2);');
    expect(rule('border-line')).toBe('border-color: var(--color-line);');
    expect(rule('rounded-card')).toBe('border-radius: var(--radius-card);');
    expect(rule('rounded-panel')).toBe('border-radius: var(--radius-panel);');
    expect(rule('rounded-input')).toBe('border-radius: var(--radius-input);');
    expect(rule('duration-hover')).toContain(
      'transition-duration: var(--transition-duration-hover);',
    );
    expect(rule('ease-standard')).toContain('transition-timing-function: var(--ease-standard);');
    expect(rule('font-mono')).toContain('font-family: var(--font-mono);');
    expect(rule('font-mono')).toContain('font-variant-numeric: tabular-nums;');
    expect(rule('text-14')).toContain('font-size: var(--text-14);');
    expect(rule('max-w-page')).toBe('max-width: var(--container-page);');
    // Colours outside the spec do not exist.
    expect(rule('bg-red-500')).toBeUndefined();
  });

  it('the price flash is a 600ms opacity fade of a 12% up or down overlay', async () => {
    const css = await buildCss(['animate-flash', 'bg-up/12', 'bg-down/12']);
    expect(css).toMatch(/\.animate-flash \{\s*animation: var\(--animate-flash\);\s*\}/);
    expect(Object.fromEntries(declarations(tokens))['--animate-flash']).toBe(
      'flash var(--transition-duration-flash) var(--ease-standard) both',
    );
    // The keyframes move opacity and nothing else.
    const keyframes = /@keyframes flash \{([\s\S]*?\})\s*\}/.exec(css)?.[1] ?? '';
    expect(keyframes.match(/[\w-]+(?=:)/g)).toEqual(['opacity', 'opacity']);
    expect(css).toContain('color-mix(in oklab, var(--color-up) 12%, transparent)');
    expect(css).toContain('color-mix(in oklab, var(--color-down) 12%, transparent)');
  });
});

/** WCAG 2 contrast ratio of two #RRGGBB colours. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Compiles app/globals.css with Tailwind, as the build does, for the given class names. */
async function buildCss(candidates: string[]): Promise<string> {
  const require = createRequire(import.meta.url);
  const entry = join(root, 'app', 'globals.css');
  const compiler = await compile(readFileSync(entry, 'utf8'), {
    base: dirname(entry),
    async loadStylesheet(id, base) {
      const path =
        id === 'tailwindcss' ? require.resolve('tailwindcss/index.css') : resolve(base, id);
      return { path, base: dirname(path), content: readFileSync(path, 'utf8') };
    },
  });
  return compiler.build(candidates);
}

/** Every file of the app outside dependencies and build output. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === '.next') return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : [path];
  });
}
