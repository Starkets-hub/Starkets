/**
 * Exact conversion between decimal text and raw token units. There is no float step: text is
 * split into digit strings and assembled into a bigint, and a bigint is split back into digits.
 */

/** ERC20 decimals are a u8. */
function checkDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError(`decimals must be an integer in [0, 255], got ${decimals}`);
  }
}

// An integer part, either plain digits or digits grouped in threes by commas, then an optional
// fraction; or a fraction alone (".5"). ASCII digits only.
const AMOUNT = /^(?:([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.([0-9]*))?|\.([0-9]+))$/;

/**
 * Parses a user-typed amount into raw units of a token with `decimals` decimals.
 *
 * Accepts ASCII digits, one `.`, commas grouping the integer part in thousands, and surrounding
 * whitespace. Returns null for anything else: empty text, signs, exponents, extra dots,
 * misplaced commas, or more fractional digits than `decimals` (nothing is rounded).
 */
export function parseUnits(text: string, decimals: number): bigint | null {
  checkDecimals(decimals);
  const m = AMOUNT.exec(text.trim());
  if (m === null) return null;
  const intDigits = (m[1] ?? '').replaceAll(',', '');
  const fracDigits = m[2] ?? m[3] ?? '';
  if (fracDigits.length > decimals) return null;
  const scale = 10n ** BigInt(decimals);
  const intPart = intDigits === '' ? 0n : BigInt(intDigits);
  const fracPart = BigInt(fracDigits.padEnd(decimals, '0') || '0');
  return intPart * scale + fracPart;
}

/**
 * Formats raw units as an exact decimal string with no trailing zeros, no grouping and no
 * exponent: `formatUnits(1n, 18)` is `"0.000000000000000001"`.
 */
export function formatUnits(raw: bigint, decimals: number): string {
  checkDecimals(decimals);
  const sign = raw < 0n ? '-' : '';
  const abs = raw < 0n ? -raw : raw;
  const scale = 10n ** BigInt(decimals);
  const intPart = abs / scale;
  const frac =
    decimals === 0 ? '' : (abs % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${sign}${intPart}${frac === '' ? '' : `.${frac}`}`;
}
