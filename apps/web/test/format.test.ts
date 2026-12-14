import { describe, expect, it } from 'vitest';
import {
  ariaNumber,
  ariaPct,
  ariaUsd,
  compareDecimal,
  formatAmount,
  formatPct,
  formatUsd,
  SUBSCRIPT_DIGITS,
} from '../lib/format.ts';

describe('formatUsd', () => {
  it('formatUsd("4520.1") is "$4.52K"', () => {
    expect(formatUsd('4520.1')).toBe('$4.52K');
  });

  it('formatUsd("0.000000000001234") is "$0.0₁₁1234" with aria label "0.000000000001234 US dollars"', () => {
    expect(formatUsd('0.000000000001234')).toBe('$0.0₁₁1234');
    expect(ariaUsd('0.000000000001234')).toBe('0.000000000001234 US dollars');
  });

  it('abbreviates with K, M, B and T and keeps two decimals', () => {
    expect(formatUsd('1240000')).toBe('$1.24M');
    expect(formatUsd('1000')).toBe('$1.00K');
    expect(formatUsd('3500000000')).toBe('$3.50B');
    expect(formatUsd('7250000000000')).toBe('$7.25T');
    // Past a thousand trillion the T stays and the digits group.
    expect(formatUsd('1234567000000000000')).toBe('$1,234,567.00T');
  });

  it('shows dollars and cents from one to a thousand', () => {
    expect(formatUsd('12.4')).toBe('$12.40');
    expect(formatUsd('1')).toBe('$1.00');
    expect(formatUsd('999.99')).toBe('$999.99');
  });

  it('shows four significant digits below a dollar, and never fewer than two decimals', () => {
    expect(formatUsd('0.5')).toBe('$0.50');
    expect(formatUsd('0.123456')).toBe('$0.1235');
    expect(formatUsd('0.000143')).toBe('$0.000143');
    expect(formatUsd('0.0001')).toBe('$0.0001');
  });

  it('uses subscript zeros below 0.0001 (R8)', () => {
    expect(formatUsd('0.00009999')).toBe('$0.0₄9999');
    expect(formatUsd('0.000000000001')).toBe('$0.0₁₁1');
    expect(formatUsd('0.000000000000000000000000000001')).toBe('$0.0₂₉1');
  });

  it('rounds half up on the digits', () => {
    expect(formatUsd('1.005')).toBe('$1.01');
    expect(formatUsd('1.00499999')).toBe('$1.00');
    expect(formatUsd('4525')).toBe('$4.53K');
    expect(formatUsd('4524.999')).toBe('$4.52K');
    expect(formatUsd('0.00012345')).toBe('$0.0001235');
    expect(formatUsd('0.000000000012345')).toBe('$0.0₁₀1235');
  });

  it('moves to the next unit when rounding reaches it', () => {
    expect(formatUsd('999.995')).toBe('$1.00K');
    expect(formatUsd('999995')).toBe('$1.00M');
    expect(formatUsd('999999999.999')).toBe('$1.00B');
    expect(formatUsd('0.99995')).toBe('$1.00');
    expect(formatUsd('0.000099995')).toBe('$0.0001');
  });

  it('shows zero and negative values plainly', () => {
    expect(formatUsd('0')).toBe('$0.00');
    expect(formatUsd('-0.000')).toBe('$0.00');
    expect(formatUsd('-4520.1')).toBe('-$4.52K');
    expect(formatUsd('-0.5')).toBe('-$0.50');
  });

  it('refuses text that is not a decimal', () => {
    for (const bad of ['', '1e3', 'NaN', 'Infinity', '1,000', '.5', '1.', ' 1', '0x10', '--1']) {
      expect(() => formatUsd(bad), bad).toThrow(RangeError);
    }
  });

  it('formatUsd never returns NaN, Infinity or "e"', () => {
    const random = mulberry32(0x5eed);
    for (let i = 0; i < 1000; i++) {
      const value = randomSigned(random);
      const out = formatUsd(value);
      expect(out, value).not.toMatch(/NaN|Infinity|e/i);
      // A stable shape: one of the four layouts, nothing else.
      expect(out, value).toMatch(USD_SHAPE);
      // A minus exactly when the value is below zero.
      expect(out.startsWith('-'), `${value} -> ${out}`).toBe(compareDecimal(value, '0') < 0);
      // Reading the display back lands within half a unit of its last digit.
      const back = readDisplay(out.replace(/^-?\$/, ''));
      expect(withinHalfUnit(parse(value.replace(/^-/, '')), back), `${value} -> ${out}`).toBe(true);
    }
  });
});

describe('formatAmount', () => {
  it('abbreviates large amounts and trims small ones', () => {
    expect(formatAmount(1_240_000n * 10n ** 18n, 18)).toBe('1.24M');
    expect(formatAmount(5n * 10n ** 17n, 18)).toBe('0.5');
    expect(formatAmount(143n, 6)).toBe('0.000143');
    expect(formatAmount(15n, 1)).toBe('1.5');
    expect(formatAmount(12_345n, 3)).toBe('12.35');
    expect(formatAmount(0n, 18)).toBe('0');
    expect(formatAmount(-25n, 1)).toBe('-2.5');
  });

  it('uses subscript zeros for dust, never an exponent', () => {
    expect(formatAmount(1n, 18)).toBe('0.0₁₇1');
    expect(formatAmount(10n ** 30n, 0)).toBe('1,000,000,000,000,000,000.00T');
  });

  it('moves to the next unit when rounding reaches it', () => {
    expect(formatAmount(99_996n, 2)).toBe('1.00K');
  });

  it('reads API decimal strings the same way', () => {
    expect(formatAmount('1240000')).toBe('1.24M');
    expect(formatAmount('0.50')).toBe('0.5');
  });

  it('refuses decimals that are not a u8', () => {
    expect(() => formatAmount(1n, -1)).toThrow(RangeError);
    expect(() => formatAmount(1n, 1.5)).toThrow(RangeError);
    expect(() => formatAmount(1n, 256)).toThrow(RangeError);
  });

  it('never returns NaN, Infinity or "e" for any raw balance', () => {
    const random = mulberry32(0xba1a);
    for (let i = 0; i < 1000; i++) {
      const digits = 1 + Math.floor(random() * 48);
      let text = '';
      for (let d = 0; d < digits; d++) text += String(Math.floor(random() * 10));
      // Every fiftieth balance is zero; the others take a random sign.
      const raw = i % 50 === 0 ? 0n : BigInt(text) * (random() < 0.5 ? -1n : 1n);
      const out = formatAmount(raw, 18);
      expect(out, String(raw)).not.toMatch(/NaN|Infinity|e/i);
      expect(out, String(raw)).toMatch(AMOUNT_SHAPE);
      expect(out.startsWith('-'), String(raw)).toBe(raw < 0n);
    }
  });
});

describe('formatPct', () => {
  it('formatPct prefixes ▲ for positive and ▼ for negative', () => {
    expect(formatPct('3.2')).toBe('▲ 3.20%');
    expect(formatPct('-1.05')).toBe('▼ 1.05%');
    expect(formatPct('12345.6')).toBe('▲ 12,345.60%');
  });

  it('shows no arrow when the change rounds to zero', () => {
    expect(formatPct('0')).toBe('0.00%');
    expect(formatPct('0.004')).toBe('0.00%');
    expect(formatPct('-0.004')).toBe('0.00%');
    expect(formatPct('0.005')).toBe('▲ 0.01%');
  });

  it('reads the direction out for screen readers', () => {
    expect(ariaPct('3.2')).toBe('up 3.2 percent');
    expect(ariaPct('-1.05')).toBe('down 1.05 percent');
    expect(ariaPct('0.000')).toBe('unchanged, 0 percent');
  });

  it('tells screen readers no direction when the display shows none', () => {
    for (const small of ['0.004', '-0.004', '0.004999']) {
      expect(formatPct(small)).toBe('0.00%');
      expect(ariaPct(small), small).toBe('unchanged, less than 0.01 percent');
    }
    expect(formatPct('0.005')).toBe('▲ 0.01%');
    expect(ariaPct('0.005')).toBe('up 0.005 percent');
    expect(ariaPct('-0.005')).toBe('down 0.005 percent');
  });
});

describe('ariaNumber', () => {
  it('gives the full decimal, without grouping or exponent', () => {
    expect(ariaNumber('4520.100')).toBe('4520.1');
    expect(ariaNumber('007')).toBe('7');
    expect(ariaNumber('-0.0')).toBe('0');
    expect(ariaNumber('-12.50', 'US dollars')).toBe('-12.5 US dollars');
    expect(ariaNumber(1n, 18)).toBe('0.000000000000000001');
    expect(ariaNumber(1_240_000n * 10n ** 18n, 18, '$MEME')).toBe('1240000 $MEME');
  });
});

describe('compareDecimal', () => {
  it('orders decimal strings exactly, at any size', () => {
    expect(compareDecimal('1.10', '1.1')).toBe(0);
    expect(compareDecimal('-0', '0.000')).toBe(0);
    expect(compareDecimal('0.000000000001235', '0.000000000001234')).toBe(1);
    expect(compareDecimal('99999999999999999999.1', '100000000000000000000')).toBe(-1);
    expect(compareDecimal('-2', '-1')).toBe(-1);
    expect(compareDecimal('-1', '0.5')).toBe(-1);
  });
});

it('subscript digits are the Unicode subscripts zero to nine', () => {
  expect(SUBSCRIPT_DIGITS).toBe('₀₁₂₃₄₅₆₇₈₉');
});

// ---------------------------------------------------------------------------------------------
// Helpers: exact decimal arithmetic for the round trip, and a seeded generator.
// ---------------------------------------------------------------------------------------------

const SUB = '[₀₁₂₃₄₅₆₇₈₉]';
const USD_SHAPE = new RegExp(
  `^-?\\$(?:\\d{1,3}(?:,\\d{3})*\\.\\d{2}[KMBT]|[1-9]\\d{0,2}\\.\\d{2}|0\\.\\d{2,7}|0\\.0${SUB}+\\d{1,4})$`,
);
const AMOUNT_SHAPE = new RegExp(
  `^-?(?:\\d{1,3}(?:,\\d{3})*\\.\\d{2}[KMBT]|[1-9]\\d{0,2}(?:\\.\\d{1,3})?|0(?:\\.\\d{1,7})?|0\\.0${SUB}+\\d{1,4})$`,
);

/** A value as units / 10^scale. */
interface Exact {
  units: bigint;
  scale: number;
}

function parse(text: string): Exact {
  const [int = '', frac = ''] = text.split('.');
  return { units: BigInt(int + frac), scale: frac.length };
}

const SUFFIX_POWER: Record<string, number> = { K: 3, M: 6, B: 9, T: 12 };

/**
 * Reads a display back into an exact value, and the size of one unit of its last digit (as a
 * scale): 4.52K is 4520 with a unit of 10; 0.00009999 in
 * subscript form has a unit of 10^-8.
 */
function readDisplay(display: string): Exact & { unitScale: number } {
  const sub = new RegExp(`^0\\.0(${SUB}+)(\\d+)$`).exec(display);
  if (sub) {
    const zeros = Number([...(sub[1] as string)].map((c) => SUBSCRIPT_DIGITS.indexOf(c)).join(''));
    const digits = sub[2] as string;
    const scale = zeros + digits.length;
    return { units: BigInt(digits), scale, unitScale: scale };
  }
  const m = /^([\d,]+)\.(\d+)([KMBT]?)$/.exec(display) as RegExpExecArray;
  const power = SUFFIX_POWER[m[3] as string] ?? 0;
  const frac = m[2] as string;
  const units = BigInt((m[1] as string).replaceAll(',', '') + frac);
  return { units, scale: frac.length - power, unitScale: frac.length - power };
}

/** |a - b| <= half of 10^-unitScale, compared exactly. */
function withinHalfUnit(a: Exact, b: Exact & { unitScale: number }): boolean {
  const scale = Math.max(a.scale, b.scale, b.unitScale + 1);
  const at = (x: Exact) => x.units * 10n ** BigInt(scale - x.scale);
  const diff = at(a) - at(b);
  const halfUnit = 5n * 10n ** BigInt(scale - b.unitScale - 1);
  return (diff < 0n ? -diff : diff) <= halfUnit;
}

/**
 * A decimal from randomDecimal with a random sign, or one in twenty times zero, written as "0"
 * or "-0.000".
 */
function randomSigned(random: () => number): string {
  if (random() < 0.05) return random() < 0.5 ? '0' : '-0.000';
  return (random() < 0.5 ? '-' : '') + randomDecimal(random);
}

/** A decimal between 10^-30 and 10^30 with 1 to 20 significant digits. */
function randomDecimal(random: () => number): string {
  const exponent = Math.floor(random() * 61) - 30;
  const count = 1 + Math.floor(random() * 20);
  let digits = String(1 + Math.floor(random() * 9));
  for (let i = 1; i < count; i++) digits += String(Math.floor(random() * 10));
  // Place the decimal point so the leading digit sits at 10^exponent.
  const intLength = exponent + 1;
  if (intLength <= 0) return `0.${'0'.repeat(-intLength)}${digits}`;
  if (intLength >= digits.length) return digits + '0'.repeat(intLength - digits.length);
  return `${digits.slice(0, intLength)}.${digits.slice(intLength)}`;
}

/** A small seeded PRNG, so every run checks the same 1,000 values. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
