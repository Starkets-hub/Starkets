import { describe, expect, it } from 'vitest';
import { RollingWindow } from '../src/rolling-window.ts';

describe('RollingWindow', () => {
  it('has no last value and no percentile before its first sample', () => {
    const w = new RollingWindow(4);
    expect(w.last).toBeNull();
    expect(w.percentile(95)).toBeNull();
  });

  it('gives the nearest-rank percentile of the samples it holds', () => {
    const w = new RollingWindow(256);
    // 1 to 20, out of order.
    for (const v of [7, 3, 20, 1, 15, 9, 11, 2, 19, 4, 5, 6, 8, 10, 12, 13, 14, 16, 17, 18]) {
      w.add(v);
    }
    expect(w.last).toBe(18);
    expect(w.percentile(95)).toBe(19);
    expect(w.percentile(50)).toBe(10);
    expect(w.percentile(100)).toBe(20);
    const one = new RollingWindow(256);
    one.add(42);
    expect(one.percentile(95)).toBe(42);
  });

  it('forgets samples older than its size', () => {
    const w = new RollingWindow(256);
    // A slow start, then 256 fast passes push it out of the window.
    for (let i = 0; i < 20; i++) w.add(5_000);
    for (let i = 0; i < 256; i++) w.add(2);
    expect(w.percentile(95)).toBe(2);
    expect(w.size).toBe(256);
  });
});
