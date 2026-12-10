/**
 * Opaque pagination cursors: base64url of `{"f": list, "k": sortKey}`. A cursor is only ever
 * read back by the list that wrote it, and every key part is checked against that list's
 * spelling and column range before it reaches SQL, so a tampered cursor is a 400, never a 500.
 */
import { ApiError } from './errors.ts';

const MAX_CURSOR_LENGTH = 512;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A check of one cursor key part: its spelling and its range, as the SQL column takes it. */
export type KeyPart = (part: string) => boolean;

const INT8_MAX = 2n ** 63n - 1n;
const INT4_MAX = 2 ** 31 - 1;
/** Above any real float8 score, below the float8 maximum, so a key never overflows a cast. */
const FLOAT_MAX = 1e300;

const integerIn =
  (min: bigint, max: bigint): KeyPart =>
  (part) => {
    if (!/^-?\d{1,20}$/.test(part)) return false;
    const n = BigInt(part);
    return n >= min && n <= max;
  };

export const KEY = {
  felt: (part) => /^0x[0-9a-f]{64}$/.test(part),
  /** An `int8` column, such as a timestamp or a tick delta. */
  int8: integerIn(-INT8_MAX, INT8_MAX),
  /** A non-negative `int8` the API also handles as a JS number, such as a block number. */
  safeNonNegative: integerIn(0n, BigInt(Number.MAX_SAFE_INTEGER)),
  /** A non-negative `integer` column, such as a transaction or event index. */
  int4NonNegative: integerIn(0n, BigInt(INT4_MAX)),
  /** A non-negative `numeric` sum, such as a RAY-scaled volume. */
  numeric: (part) => /^\d{1,80}$/.test(part),
  /** A non-negative float8 as Postgres prints it, finite and far from overflow. */
  float: (part) => {
    if (!/^\d{1,30}(\.\d{1,30})?(e[+-]\d{1,3})?$/.test(part)) return false;
    const n = Number(part);
    return Number.isFinite(n) && n >= 0 && n <= FLOAT_MAX;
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

/** The key of a cursor `list` issued, each part passing its check in `shape`. */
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
    if (typeof part !== 'string' || check === undefined || !check(part)) throw invalid();
    key.push(part);
  }
  return key;
}
