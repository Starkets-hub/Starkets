/**
 * Opaque pagination cursors: base64url of `{"f": list, "k": sortKey}`. A cursor is only ever
 * read back by the list that wrote it, and every key part is checked against that list's
 * spelling and column range and reaches SQL only in canonical form, so a tampered cursor is a
 * 400, never a 500.
 */
import { ApiError } from './errors.ts';

const MAX_CURSOR_LENGTH = 512;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * One cursor key part: its canonical form as the SQL column reads it back exactly, or null when
 * its spelling or value is outside that column. Only the canonical form reaches SQL, never the
 * cursor's own text, so a value Postgres would refuse to cast can never cause a 500.
 */
export type KeyPart = (part: string) => string | null;

const INT8_MAX = 2n ** 63n - 1n;
const INT4_MAX = 2 ** 31 - 1;
/**
 * Bounds of a float8 key: far inside the float8 range either way, so a key never overflows,
 * underflows or turns subnormal in a cast. Real scores are RAY-scaled volumes, far above the
 * lower bound.
 */
const FLOAT_MAX = 1e300;
const FLOAT_MIN_POSITIVE = 1e-300;
const FLOAT_TEXT = /^(\d{1,30})(?:\.(\d{1,30}))?(?:e[+-]\d{1,3})?$/;

const integerIn =
  (min: bigint, max: bigint): KeyPart =>
  (part) => {
    if (!/^-?\d{1,20}$/.test(part)) return null;
    const n = BigInt(part);
    return n >= min && n <= max ? n.toString() : null;
  };

export const KEY = {
  felt: (part) => (/^0x[0-9a-f]{64}$/.test(part) ? part : null),
  /** An `int8` column, such as a timestamp or a tick delta. */
  int8: integerIn(-INT8_MAX, INT8_MAX),
  /** A non-negative `int8` the API also handles as a JS number, such as a block number. */
  safeNonNegative: integerIn(0n, BigInt(Number.MAX_SAFE_INTEGER)),
  /** A non-negative `integer` column, such as a transaction or event index. */
  int4NonNegative: integerIn(0n, BigInt(INT4_MAX)),
  /** A non-negative `numeric` sum, such as a RAY-scaled volume. */
  numeric: (part) => (/^\d{1,80}$/.test(part) ? BigInt(part).toString() : null),
  /**
   * A non-negative float8 as Postgres prints it. Canonical form is the shortest text that reads
   * back as the same double, which Postgres and JS print alike, so a round trip is stable.
   */
  float: (part) => {
    const match = FLOAT_TEXT.exec(part);
    if (match === null) return null;
    const n = Number(part);
    if (!Number.isFinite(n) || n < 0 || n > FLOAT_MAX) return null;
    // Non-zero digits that parse to 0 underflowed; a non-zero value this small is subnormal
    // territory. Either way the text does not mean the double it would become.
    const digits = `${match[1]}${match[2] ?? ''}`;
    if (n === 0 ? /[1-9]/.test(digits) : n < FLOAT_MIN_POSITIVE) return null;
    return String(n);
  },
} as const satisfies Record<string, KeyPart>;

export function encodeCursor(list: string, key: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify({ f: list, k: key.map(String) })).toString('base64url');
}

const invalid = () =>
  new ApiError(
    400,
    'invalid_cursor',
    'cursor is not one this list issued; send the next_cursor of the previous page unchanged.',
  );

/** The key of a cursor `list` issued, each part in the canonical form its check in `shape` gives. */
export function decodeCursor(raw: string, list: string, shape: readonly KeyPart[]): string[] {
  if (raw.length > MAX_CURSOR_LENGTH || !BASE64URL.test(raw)) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (typeof parsed !== 'object' || parsed === null) throw invalid();
  const { f, k } = parsed as { f?: unknown; k?: unknown };
  if (f !== list || !Array.isArray(k) || k.length !== shape.length) throw invalid();
  const key: string[] = [];
  for (const [i, part] of k.entries()) {
    const check = shape[i];
    const canonical = typeof part === 'string' && check !== undefined ? check(part) : null;
    if (canonical === null) throw invalid();
    key.push(canonical);
  }
  return key;
}
