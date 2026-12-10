import { fromDecimalString, RAY } from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import {
  DEVIATION_WARN_PCT,
  deviationMicroPct,
  deviationPct,
  deviationWarns,
} from '../src/deviation.ts';

const usd = (v: string) => fromDecimalString(v, RAY);

describe('deviationPct', () => {
  it('gives 5 for a pool at 105 against a reference of 100, which warns', () => {
    const pct = deviationPct(usd('105'), usd('100'));
    expect(pct).toBe(5);
    expect(pct !== null && deviationWarns(pct)).toBe(true);
  });

  it('is negative below the reference, and warns from 5 points either way', () => {
    expect(deviationPct(usd('95'), usd('100'))).toBe(-5);
    expect(deviationWarns(-5)).toBe(true);
    expect(deviationPct(usd('96'), usd('100'))).toBe(-4);
    expect(deviationWarns(-4)).toBe(false);
    expect(deviationPct(usd('104.99'), usd('100'))).toBe(4.99);
    expect(deviationWarns(4.99)).toBe(false);
    expect(DEVIATION_WARN_PCT).toBe(5);
  });

  it('is exact for the same ratio at any scale', () => {
    // 10^-25 USD and 10^52 USD prices: the bigint difference keeps every digit.
    expect(deviationPct(105n, 100n)).toBe(5);
    expect(deviationPct(105n * 10n ** 50n * RAY, 100n * 10n ** 50n * RAY)).toBe(5);
    // One part in 10^8 of a price far beyond 2^53 raw units.
    expect(deviationPct(10n ** 40n + 10n ** 32n, 10n ** 40n)).toBe(0.000001);
  });

  it('gives -100 for a pool priced at zero', () => {
    expect(deviationPct(0n, usd('100'))).toBe(-100);
  });

  it('has no deviation, rather than an error, against a reference that is not positive', () => {
    expect(deviationPct(usd('1'), 0n)).toBeNull();
    expect(deviationPct(usd('1'), -1n)).toBeNull();
  });
});

describe('deviationMicroPct', () => {
  it('gives the deviation in millionths of a percentage point, exactly', () => {
    expect(deviationMicroPct(usd('104.99'), usd('100'))).toBe(4_990_000n);
    expect(deviationMicroPct(10n ** 40n + 10n ** 32n, 10n ** 40n)).toBe(1n);
    expect(deviationMicroPct(usd('95'), usd('100'))).toBe(-5_000_000n);
    expect(deviationMicroPct(usd('1'), 0n)).toBeNull();
  });
});
