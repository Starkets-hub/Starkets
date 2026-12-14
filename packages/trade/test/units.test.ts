import { describe, expect, it } from 'vitest';
import { formatUnits, parseUnits } from '../src/units.ts';

describe('parseUnits', () => {
  it('parseUnits parses "1,000.50" with 6 decimals to 1000500000n', () => {
    expect(parseUnits('1,000.50', 6)).toBe(1000500000n);
  });

  it('parseUnits rejects "1e3", "-1", "1.2.3", "" and 7 decimals for USDC', () => {
    for (const text of ['1e3', '-1', '1.2.3', '', '1.0000001']) {
      expect(parseUnits(text, 6), text).toBeNull();
    }
  });

  it('accepts surrounding spaces, a leading or trailing dot and grouped thousands', () => {
    expect(parseUnits('  25  ', 6)).toBe(25000000n);
    expect(parseUnits('.5', 18)).toBe(500000000000000000n);
    expect(parseUnits('5.', 18)).toBe(5000000000000000000n);
    expect(parseUnits('1,234,567', 0)).toBe(1234567n);
    expect(parseUnits('0.000000000000000001', 18)).toBe(1n);
    expect(parseUnits('007.10', 2)).toBe(710n);
  });

  it('rejects signs, exponents, misplaced commas, inner spaces and non-ASCII digits', () => {
    for (const text of [
      '+1',
      '1E3',
      '.',
      ' ',
      '1,00',
      '1,0000',
      ',100',
      '100,',
      '1.000,5',
      '1 000',
      '0x10',
      'Infinity',
      'NaN',
      // ARABIC-INDIC DIGIT ONE: only ASCII digits are amounts.
      String.fromCharCode(0x661),
      '0.0000000000000000001',
    ]) {
      expect(parseUnits(text, 18), JSON.stringify(text)).toBeNull();
    }
    expect(parseUnits('1.5', 0)).toBeNull();
  });

  it('throws on decimals that are not an integer in [0, 255]', () => {
    expect(() => parseUnits('1', -1)).toThrow(RangeError);
    expect(() => parseUnits('1', 1.5)).toThrow(RangeError);
    expect(() => parseUnits('1', 256)).toThrow(RangeError);
  });
});

describe('formatUnits', () => {
  it('formatUnits round-trips 10^30 wei and 1 wei exactly', () => {
    expect(formatUnits(10n ** 30n, 18)).toBe('1000000000000');
    expect(parseUnits(formatUnits(10n ** 30n, 18), 18)).toBe(10n ** 30n);
    expect(formatUnits(1n, 18)).toBe('0.000000000000000001');
    expect(parseUnits(formatUnits(1n, 18), 18)).toBe(1n);
  });

  it('drops trailing zeros and keeps zero and negative values exact', () => {
    expect(formatUnits(1000500000n, 6)).toBe('1000.5');
    expect(formatUnits(0n, 6)).toBe('0');
    expect(formatUnits(42n, 0)).toBe('42');
    expect(formatUnits(-1500000n, 6)).toBe('-1.5');
  });
});
