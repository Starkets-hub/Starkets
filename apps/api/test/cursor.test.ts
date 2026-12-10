/**
 * Cursor key parts are handed to SQL only in their canonical form, so a key that parses but
 * that Postgres would reject or read differently never reaches a query.
 */
import { describe, expect, it } from 'vitest';
import { KEY } from '../src/cursor.ts';

describe('cursor key parts', () => {
  it('canonicalises a float8 score the way Postgres and JS both read back exactly', () => {
    expect(KEY.float('0')).toBe('0');
    expect(KEY.float('1e-07')).toBe('1e-7');
    expect(KEY.float('3.954321098765432e+28')).toBe('3.954321098765432e+28');
    expect(KEY.float('1e-200')).toBe('1e-200');
    expect(KEY.float('12.50')).toBe('12.5');
    // Canonical output is itself accepted and unchanged: a round trip is stable.
    for (const part of ['1e-200', '3.954321098765432e+28', '0.000123', '1e+300']) {
      const canonical = KEY.float(part);
      expect(canonical).not.toBeNull();
      expect(KEY.float(canonical ?? '')).toBe(canonical);
    }
  });

  it('refuses a float8 part that underflows, is subnormal, overflows or is no number', () => {
    for (const part of [
      '1e-999',
      '1e-400',
      '4.9e-325',
      '5e-324',
      '1e-301',
      '-0',
      '-1',
      '1e+301',
      '1e+999',
      'NaN',
      'Infinity',
      `0.${'0'.repeat(29)}1e-300`,
      '',
    ]) {
      expect([part, KEY.float(part)]).toEqual([part, null]);
    }
  });

  it('canonicalises integer parts, refusing those outside their column', () => {
    expect(KEY.int8('007')).toBe('7');
    expect(KEY.int8('-0')).toBe('0');
    expect(KEY.int8('9223372036854775807')).toBe('9223372036854775807');
    expect(KEY.int8('9223372036854775808')).toBeNull();
    expect(KEY.numeric(`000${'9'.repeat(40)}`)).toBe('9'.repeat(40));
    expect(KEY.numeric('-1')).toBeNull();
    expect(KEY.int4NonNegative('2147483648')).toBeNull();
    expect(KEY.felt(`0x${'a'.repeat(64)}`)).toBe(`0x${'a'.repeat(64)}`);
    expect(KEY.felt(`0x${'A'.repeat(64)}`)).toBeNull();
  });
});
