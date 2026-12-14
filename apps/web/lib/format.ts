/**
 * Display formatting for money, amounts and percentages (spec 5.9.4, ruling R8).
 *
 * Every function works on digits, never on a float: a value is read from an exact decimal string
 * (the API's form) or from a bigint and its decimals, held as a bigint over a power of ten, and
 * rounded half up on its digits. So the output never shows NaN, Infinity or an exponent, at any
 * size.
 *
 * Layouts:
 * - 1,000 and up: two decimals and a unit, K, M, B or T ($4.52K, 1.24M).
 * - USD from 1 to 1,000: dollars and cents ($12.40).
 * - Amounts from 1 to 1,000: four significant digits, trailing zeros trimmed (12.35, 1.5).
 * - Below 1: four significant digits, trailing zeros trimmed (USD keeps two decimals: $0.50).
 * - Below 0.0001: the zeros after "0.0" as a subscript count, then four significant digits, so
 *   0.000000000001234 shows as "0.0", a subscript 11, and 1234.
 */

/** Unicode subscript digits zero to nine. */
export const SUBSCRIPT_DIGITS = '₀₁₂₃₄₅₆₇₈₉';

const UNITS = ['', 'K', 'M', 'B', 'T'] as const;
const SIGNIFICANT = 4;

/** The API's exact decimal: an optional minus, digits, and an optional fraction. */
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

/** A non-negative value, units / 10^scale. */
interface Magnitude {
  units: bigint;
  scale: number;
}

interface Signed extends Magnitude {
  negative: boolean;
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);

function fromDecimal(text: string): Signed {
  const m = DECIMAL.exec(text);
  if (m === null) throw new RangeError(`Not a decimal string: "${text}"`);
  const frac = m[3] ?? '';
  return { negative: m[1] === '-', units: BigInt((m[2] as string) + frac), scale: frac.length };
}

function fromRaw(raw: bigint, decimals: number): Signed {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError(`decimals must be an integer in [0, 255], got ${decimals}`);
  }
  return { negative: raw < 0n, units: raw < 0n ? -raw : raw, scale: decimals };
}

/** The value at exactly `scale` decimals, rounded half up (away from zero). */
function roundTo(value: Magnitude, scale: number): Magnitude {
  if (scale >= value.scale) return { units: value.units * pow10(scale - value.scale), scale };
  const divisor = pow10(value.scale - scale);
  const units = value.units / divisor;
  const rest = value.units % divisor;
  return { units: 2n * rest >= divisor ? units + 1n : units, scale };
}

/** The power of ten of the leading digit: 2 for 452.1, -3 for 0.00123. Not for zero. */
const leadingPower = (value: Magnitude): number => value.units.toString().length - value.scale - 1;

/** The value rounded to four significant digits (a power-of-ten carry is kept). */
const roundSignificant = (value: Magnitude): Magnitude =>
  roundTo(value, SIGNIFICANT - 1 - leadingPower(value));

/** Whether a value is at least 10^power: units / 10^scale >= 10^power. */
function atLeastPower(value: Magnitude, power: number): boolean {
  const shift = power + value.scale;
  return shift <= 0 ? value.units > 0n : value.units >= pow10(shift);
}

/** Integer and fraction digits of a value with a non-negative scale. */
function digitsOf(value: Magnitude): { int: string; frac: string } {
  const text = value.units.toString().padStart(value.scale + 1, '0');
  return {
    int: text.slice(0, text.length - value.scale),
    frac: text.slice(text.length - value.scale),
  };
}

const group = (int: string): string => int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Fixed decimals: 4,520.10. */
function fixed(value: Magnitude, decimals: number): string {
  const { int, frac } = digitsOf(roundTo(value, decimals));
  return decimals === 0 ? group(int) : `${group(int)}.${frac}`;
}

/** A unit of 1,000 to 1,000^4 with two decimals; T keeps growing past a thousand trillion. */
function compact(value: Magnitude): string {
  let tier = Math.min(UNITS.length - 1, Math.max(1, Math.floor(leadingPower(value) / 3)));
  for (;;) {
    const mantissa = roundTo({ units: value.units, scale: value.scale + 3 * tier }, 2);
    if (tier < UNITS.length - 1 && atLeastPower(mantissa, 3)) {
      tier += 1;
      continue;
    }
    return `${fixed(mantissa, 2)}${UNITS[tier]}`;
  }
}

/**
 * Below 1, at four significant digits (already rounded): trailing zeros trimmed down to
 * `minDecimals`, or subscript zeros below 0.0001.
 */
function small(rounded: Magnitude, minDecimals: number): string {
  const { frac } = digitsOf(rounded);
  const zeros = frac.length - frac.replace(/^0+/, '').length;
  const significant = frac.slice(zeros).replace(/0+$/, '');
  if (zeros >= 4) {
    const count = [...String(zeros)].map((d) => SUBSCRIPT_DIGITS[Number(d)]).join('');
    return `0.0${count}${significant}`;
  }
  const shown = '0'.repeat(zeros) + significant;
  return `0.${shown.padEnd(minDecimals, '0')}`;
}

function isZero(value: Magnitude): boolean {
  return value.units === 0n;
}

/**
 * A USD value from the API's decimal string: $4.52K, $1.24M, $12.40, $0.1235, or subscript zeros
 * below 0.0001.
 * Throws a RangeError for text that is not a decimal.
 */
export function formatUsd(decimal: string): string {
  const value = fromDecimal(decimal);
  if (isZero(value)) return '$0.00';
  const sign = value.negative ? '-' : '';
  let body: string;
  if (atLeastPower(value, 0)) {
    body = atLeastPower(roundTo(value, 2), 3) ? compact(value) : fixed(value, 2);
  } else {
    const rounded = roundSignificant(value);
    body = atLeastPower(rounded, 0) ? fixed(rounded, 2) : small(rounded, 2);
  }
  return `${sign}$${body}`;
}

/** A token amount: 1.24M, 12.35, 0.5, or subscript zeros below 0.0001. */
function quantity(value: Signed): string {
  if (isZero(value)) return '0';
  const sign = value.negative ? '-' : '';
  const rounded = roundSignificant(value);
  let body: string;
  if (atLeastPower(rounded, 3)) body = compact(value);
  else if (atLeastPower(rounded, 0)) {
    // From 1 to 1,000 four significant digits keep one to three decimals.
    const { int, frac } = digitsOf(rounded);
    const trimmed = frac.replace(/0+$/, '');
    body = trimmed === '' ? int : `${int}.${trimmed}`;
  } else body = small(rounded, 1);
  return `${sign}${body}`;
}

/**
 * A token amount, from raw units and the token's decimals or from the API's decimal string:
 * formatAmount(1_240_000n * 10n ** 18n, 18) is 1.24M, formatAmount('0.50') is 0.5.
 */
export function formatAmount(raw: bigint, decimals: number): string;
export function formatAmount(decimal: string): string;
export function formatAmount(value: bigint | string, decimals?: number): string {
  return quantity(typeof value === 'string' ? fromDecimal(value) : fromRaw(value, decimals ?? 0));
}

/**
 * A percentage from the API (12.5 means 12.5%), at two decimals with an arrow for its direction:
 * an up triangle before 3.20%, a down triangle before 1.05%. A change that rounds to zero has no
 * arrow: 0.00%.
 */
export function formatPct(decimal: string): string {
  const value = fromDecimal(decimal);
  const rounded = roundTo(value, 2);
  if (isZero(rounded)) return '0.00%';
  return `${value.negative ? '▼' : '▲'} ${fixed(rounded, 2)}%`;
}

/** The exact decimal with no grouping, no exponent and no trailing zeros. */
function plain(value: Signed): string {
  const { int, frac } = digitsOf(value);
  const whole = int.replace(/^0+(?=\d)/, '');
  const fraction = frac.replace(/0+$/, '');
  const text = fraction === '' ? whole : `${whole}.${fraction}`;
  return value.negative && !isZero(value) ? `-${text}` : text;
}

/**
 * The full decimal for screen readers, followed by a unit when given:
 * ariaNumber('0.000000000001234', 'US dollars'), ariaNumber(raw, 18, '$MEME').
 */
export function ariaNumber(decimal: string, unit?: string): string;
export function ariaNumber(raw: bigint, decimals: number, unit?: string): string;
export function ariaNumber(
  value: string | bigint,
  second?: string | number,
  third?: string,
): string {
  const exact = typeof value === 'string' ? fromDecimal(value) : fromRaw(value, second as number);
  const unit = typeof value === 'string' ? (second as string | undefined) : third;
  const text = plain(exact);
  return unit === undefined ? text : `${text} ${unit}`;
}

/** Orders two decimal strings exactly: -1, 0 or 1. "1.10" and "1.1" are equal. */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const x = fromDecimal(a);
  const y = fromDecimal(b);
  const scale = Math.max(x.scale, y.scale);
  const signed = (v: Signed) => (v.negative ? -v.units : v.units) * pow10(scale - v.scale);
  const [sx, sy] = [signed(x), signed(y)];
  return sx < sy ? -1 : sx > sy ? 1 : 0;
}

/** The full USD decimal for screen readers: "0.000000000001234 US dollars". */
export const ariaUsd = (decimal: string): string => ariaNumber(decimal, 'US dollars');

/**
 * A percentage change for screen readers: "up 3.2 percent", "down 1.05 percent", and
 * "unchanged" when the display shows 0.00%.
 */
export function ariaPct(decimal: string): string {
  const value = fromDecimal(decimal);
  const text = plain({ ...value, negative: false });
  if (isZero(value)) return `unchanged, ${text} percent`;
  // Agrees with formatPct: a change it shows as 0.00%, with no arrow, has no direction here.
  if (isZero(roundTo(value, 2))) return 'unchanged, less than 0.01 percent';
  return `${value.negative ? 'down' : 'up'} ${text} percent`;
}
