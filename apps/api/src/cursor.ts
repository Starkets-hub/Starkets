/**
 * Opaque pagination cursors: base64url of `{"f": list, "k": sortKey}`. A cursor is only ever
 * read back by the list that wrote it, and every key part is checked against that list's
 * pattern before it reaches SQL, so a tampered cursor is a 400, never a 500.
 */
import { ApiError } from './errors.ts';

const MAX_CURSOR_LENGTH = 512;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export const KEY = {
  felt: /^0x[0-9a-f]{64}$/,
  int: /^-?\d{1,19}$/,
  nonNegative: /^\d{1,80}$/,
  /** float8 as Postgres prints it. */
  float: /^\d{1,30}(\.\d{1,30})?(e[+-]\d{1,3})?$/,
} as const;

export function encodeCursor(list: string, key: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify({ f: list, k: key.map(String) })).toString('base64url');
}

const invalid = () =>
  new ApiError(
    400,
    'invalid_cursor',
    'cursor is not one this list issued; send the next_cursor of the previous page unchanged.',
  );

/** The key of a cursor `list` issued, each part matching its pattern in `shape`. */
export function decodeCursor(raw: string, list: string, shape: readonly RegExp[]): string[] {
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
    const pattern = shape[i];
    if (typeof part !== 'string' || pattern === undefined || !pattern.test(part)) throw invalid();
    key.push(part);
  }
  return key;
}
