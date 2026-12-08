/**
 * Exact fixed-point helpers. Prices and USD values are bigints scaled by RAY and travel as
 * decimal strings, never as floats.
 */

/** Fixed-point scale for prices and USD values: 10^27. */
export const RAY = 10n ** 27n;

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

/** Number of decimal places of `scale`, which must be a power of ten (1, 10, 100, ...). */
function scaleDigits(scale: bigint): number {
  if (scale < 1n) throw new RangeError(`scale must be a positive power of ten, got ${scale}`);
  const digits = scale.toString().length - 1;
  if (10n ** BigInt(digits) !== scale) {
    throw new RangeError(`scale must be a positive power of ten, got ${scale}`);
  }
  return digits;
}

/** `floor(a * b / c)`, exact for any size, rounding towards negative infinity. */
export function mulDiv(a: bigint, b: bigint, c: bigint): bigint {
  if (c === 0n) throw new RangeError('mulDiv: division by zero');
  const n = a * b;
  const q = n / c;
  // BigInt division truncates towards zero; step down when the exact result is negative.
  return n % c !== 0n && n < 0n !== c < 0n ? q - 1n : q;
}

/**
 * Renders `v / scale` as an exact decimal string: no exponent, no trailing fractional zeros,
 * at most as many fractional digits as `scale` has zeros.
 */
export function toDecimalString(v: bigint, scale: bigint): string {
  const digits = scaleDigits(scale);
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  const whole = (abs / scale).toString();
  if (digits === 0) return sign + whole;
  const frac = (abs % scale).toString().padStart(digits, '0').replace(/0+$/, '');
  return frac === '' ? sign + whole : `${sign}${whole}.${frac}`;
}

/**
 * Parses a plain decimal string (`123`, `-0.07`) into `value * scale`. Throws a SyntaxError on
 * any other format (exponents, signs other than a leading minus, blanks) and a RangeError when
 * the value has more significant fractional digits than `scale` can hold, so nothing is ever
 * rounded silently.
 */
export function fromDecimalString(s: string, scale: bigint): bigint {
  const digits = scaleDigits(scale);
  const m = DECIMAL.exec(s);
  if (m === null) throw new SyntaxError(`not a decimal string: ${JSON.stringify(s)}`);
  const [, sign, whole = '', fracRaw = ''] = m;
  const frac = fracRaw.replace(/0+$/, '');
  if (frac.length > digits) {
    throw new RangeError(`${s} has more than ${digits} significant fractional digits`);
  }
  const abs = BigInt(whole) * scale + BigInt(frac.padEnd(digits, '0') || '0');
  return sign === '-' ? -abs : abs;
}
