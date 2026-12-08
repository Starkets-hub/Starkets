import { describe, expect, it } from 'vitest';
import { Lru } from '../src/lru.ts';

describe('Lru', () => {
  it('evicts the least recently used entry, counting reads as use', () => {
    const lru = new Lru<string, string | null>(2);
    lru.set('a', 'A');
    lru.set('b', null);
    expect(lru.get('a')).toBe('A');
    lru.set('c', 'C');

    expect(lru.has('b')).toBe(false);
    expect(lru.get('a')).toBe('A');
    expect(lru.get('c')).toBe('C');
    expect(lru.size).toBe(2);
  });

  it('keeps a cached null distinct from a miss', () => {
    const lru = new Lru<string, string | null>(1);
    lru.set('l1-handler', null);
    expect(lru.get('l1-handler')).toBeNull();
    expect(lru.get('missing')).toBeUndefined();
  });

  it('rejects a size below one', () => {
    expect(() => new Lru(0)).toThrow(RangeError);
  });
});
