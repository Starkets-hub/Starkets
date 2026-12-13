import { describe, expect, it } from 'vitest';
import { addressKey, SlidingWindowLimiter } from '../src/rate-limit.ts';

const limiter = (clock: { ms: number }, maxKeys = 1000) =>
  new SlidingWindowLimiter({ limit: 2, windowMs: 1000, maxKeys, now: () => clock.ms });

describe('SlidingWindowLimiter', () => {
  it('admits `limit` attempts in any window and says when the next one fits', () => {
    const clock = { ms: 0 };
    const l = limiter(clock);
    expect(l.take('a')).toEqual({ allowed: true });
    clock.ms = 400;
    expect(l.take('a')).toEqual({ allowed: true });
    clock.ms = 500;
    expect(l.take('a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(l.take('b')).toEqual({ allowed: true });
    clock.ms = 1000;
    expect(l.take('a')).toEqual({ allowed: true });
  });

  it('forgets clients whose attempts left the window', () => {
    const clock = { ms: 0 };
    const l = limiter(clock);
    for (let i = 0; i < 100; i++) l.take(`client-${i}`);
    expect(l.size).toBe(100);
    clock.ms = 1000;
    l.take('late');
    expect(l.size).toBe(1);
  });

  it('keeps a refused client in its place, so its expiry is not held up', () => {
    const clock = { ms: 0 };
    const l = limiter(clock);
    l.take('a');
    l.take('a');
    clock.ms = 500;
    l.take('b');
    clock.ms = 600;
    expect(l.take('a').allowed).toBe(false);
    // At 1001 a's attempts have left the window and b's has not: a goes, b stays.
    clock.ms = 1001;
    l.take('c');
    expect(l.size).toBe(2);
  });

  it('tracks at most maxKeys clients, forgetting the least recently seen', () => {
    const clock = { ms: 0 };
    const l = limiter(clock, 3);
    // `a` uses its whole allowance first, so it is the least recently seen of a, b and c.
    for (const key of ['a', 'a', 'b', 'c']) l.take(key);
    expect(l.take('d')).toEqual({ allowed: true });
    expect(l.size).toBe(3);
    // `a` was forgotten to make room for `d`, so it starts over.
    expect(l.take('a')).toEqual({ allowed: true });
    // `c` was not, so it keeps its count.
    expect(l.take('c')).toEqual({ allowed: true });
    expect(l.take('c')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(l.size).toBe(3);
  });
});

describe('addressKey', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['::FFFF:c000:201', '192.0.2.1'],
    ['2001:db8:aa:bb::1', '2001:db8:aa:bb::/64'],
    ['2001:0db8:00aa:00bb:ffff:ffff:ffff:ffff', '2001:db8:aa:bb::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['64:ff9b::192.0.2.1', '64:ff9b:0:0::/64'],
  ])('keys %s as %s', (raw, key) => {
    expect(addressKey(raw)).toBe(key);
  });

  it.each(['', 'unknown', '192.0.2.1, 198.51.100.1', '999.1.1.1', 'example.com'])(
    'refuses %j',
    (raw) => {
      expect(addressKey(raw)).toBeUndefined();
    },
  );
});
