import { describe, expect, it } from 'vitest';
import { fromDecimalString, mulDiv, RAY, toDecimalString } from '../src/fixed.ts';

const U256_MAX = 2n ** 256n - 1n;

describe('RAY', () => {
  it('is 10^27', () => {
    expect(RAY).toBe(10n ** 27n);
  });
});

describe('mulDiv', () => {
  it('floors the exact quotient', () => {
    expect(mulDiv(7n, 3n, 2n)).toBe(10n);
    expect(mulDiv(2n, 3n, 6n)).toBe(1n);
    expect(mulDiv(1n, 1n, 3n)).toBe(0n);
  });

  it('floors towards negative infinity for negative results', () => {
    expect(mulDiv(-7n, 3n, 2n)).toBe(-11n);
    expect(mulDiv(7n, 3n, -2n)).toBe(-11n);
    expect(mulDiv(-7n, -3n, 2n)).toBe(10n);
    expect(mulDiv(-6n, 1n, 3n)).toBe(-2n);
  });

  it('keeps intermediate products above 2^256 exact', () => {
    expect(mulDiv(U256_MAX, U256_MAX, U256_MAX)).toBe(U256_MAX);
    expect(mulDiv(U256_MAX, RAY, RAY)).toBe(U256_MAX);
  });

  it('rejects a zero divisor', () => {
    expect(() => mulDiv(1n, 1n, 0n)).toThrow(RangeError);
  });
});

describe('toDecimalString', () => {
  it('renders the smallest RAY step', () => {
    expect(toDecimalString(1n, RAY)).toBe('0.000000000000000000000000001');
  });

  it('renders a large value without exponent notation', () => {
    expect(toDecimalString(10n ** 57n, RAY)).toBe('1000000000000000000000000000000');
  });

  it('drops trailing fractional zeros and a bare point', () => {
    expect(toDecimalString(0n, RAY)).toBe('0');
    expect(toDecimalString(RAY, RAY)).toBe('1');
    expect(toDecimalString((3n * RAY) / 2n, RAY)).toBe('1.5');
    expect(toDecimalString(1_500_000n, 10n ** 6n)).toBe('1.5');
  });

  it('renders negative values', () => {
    expect(toDecimalString(-1n, RAY)).toBe('-0.000000000000000000000000001');
    expect(toDecimalString(-(3n * RAY) / 2n, RAY)).toBe('-1.5');
  });

  it('renders integers exactly with scale 1', () => {
    expect(toDecimalString(U256_MAX, 1n)).toBe(U256_MAX.toString());
  });

  it('rejects a scale that is not a positive power of ten', () => {
    expect(() => toDecimalString(1n, 0n)).toThrow(RangeError);
    expect(() => toDecimalString(1n, 20n)).toThrow(RangeError);
    expect(() => toDecimalString(1n, -10n)).toThrow(RangeError);
  });
});

describe('fromDecimalString', () => {
  it('parses decimal strings into scaled integers', () => {
    expect(fromDecimalString('0.07', RAY)).toBe(7n * 10n ** 25n);
    expect(fromDecimalString('1469.27', RAY)).toBe(146927n * 10n ** 25n);
    expect(fromDecimalString('0.000000000000000000000000001', RAY)).toBe(1n);
    expect(fromDecimalString('-1.5', RAY)).toBe(-(3n * RAY) / 2n);
    expect(fromDecimalString('42', 1n)).toBe(42n);
  });

  it('accepts fractional zeros beyond the scale, which lose nothing', () => {
    expect(fromDecimalString('1.50', 10n)).toBe(15n);
  });

  it('round-trips with toDecimalString', () => {
    const values = [0n, 1n, -1n, 10n ** 57n, U256_MAX, -U256_MAX, 123456789n * RAY + 987654321n];
    for (const v of values) {
      expect(fromDecimalString(toDecimalString(v, RAY), RAY)).toBe(v);
      expect(fromDecimalString(toDecimalString(v, 10n ** 6n), 10n ** 6n)).toBe(v);
    }
    for (const s of ['0.0595', '1469.27', '0.000000000001', '1000000000000000000000000000000']) {
      expect(toDecimalString(fromDecimalString(s, RAY), RAY)).toBe(s);
    }
  });

  it('rejects digits that the scale cannot hold exactly', () => {
    expect(() => fromDecimalString('0.0000000000000000000000000001', RAY)).toThrow(RangeError);
    expect(() => fromDecimalString('1.5', 1n)).toThrow(RangeError);
  });

  it('rejects anything that is not a plain decimal', () => {
    for (const s of [
      '',
      ' 1',
      '1 ',
      '+1',
      '-',
      '.5',
      '1.',
      '1e-12',
      '1E3',
      '0x10',
      'NaN',
      '1,5',
      '--1',
    ]) {
      expect(() => fromDecimalString(s, RAY), s).toThrow(SyntaxError);
    }
  });

  it('normalises negative zero to zero', () => {
    expect(fromDecimalString('-0', RAY)).toBe(0n);
    expect(fromDecimalString('-0.000', RAY)).toBe(0n);
  });

  it('rejects a scale that is not a positive power of ten', () => {
    expect(() => fromDecimalString('1', 3n)).toThrow(RangeError);
  });
});
