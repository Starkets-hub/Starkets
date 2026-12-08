import { describe, expect, it } from 'vitest';
import { sanitizeDescription, sanitizeMetadata } from '../src/metadata-sanitize.ts';

const CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';

describe('sanitizeMetadata', () => {
  it('keeps the five known fields in canonical form', () => {
    expect(
      sanitizeMetadata({
        description: 'A meme.',
        image: `ipfs://${CID}/logo.png`,
        website: 'https://Example.COM/a b',
        x: 'https://x.com/starkets',
        telegram: 'https://t.me/starkets',
      }),
    ).toEqual({
      description: 'A meme.',
      image: `ipfs://${CID}/logo.png`,
      website: 'https://example.com/a%20b',
      x: 'https://x.com/starkets',
      telegram: 'https://t.me/starkets',
    });
  });

  it('drops unknown keys, prototype keys included', () => {
    const raw = JSON.parse('{"description":"d","name":"n","__proto__":{"x":"https://x.com/a"}}');
    const out = sanitizeMetadata(raw);
    expect(out).toEqual({ description: 'd' });
    expect(Object.keys(out)).toEqual(['description']);
  });

  it('drops a field that fails and keeps the rest', () => {
    expect(
      sanitizeMetadata({ description: 42, image: 'javascript:alert(1)', website: 'https://ok.io' }),
    ).toEqual({ website: 'https://ok.io/' });
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'http://example.com/logo.png',
    'ftp://example.com/logo.png',
    'ipfs://',
    'ipfs://not a cid/x',
    `ipfs://${CID}/../x`,
    `ipfs://${CID}/..%2F..%2Fipns%2Fevil.com`,
    '/relative/logo.png',
    'https://user:pass@example.com/logo.png',
    'https://127.0.0.1/logo.png',
    'https://[::1]/logo.png',
    'https://192.168.1.1/logo.png',
    `https://example.com/${'a'.repeat(2048)}`,
  ])('drops the image %s', (image) => {
    expect(sanitizeMetadata({ image })).toEqual({});
  });

  it('accepts an https image', () => {
    expect(sanitizeMetadata({ image: 'https://cdn.example.com/logo.png' })).toEqual({
      image: 'https://cdn.example.com/logo.png',
    });
  });

  it.each([
    ['website', `ipfs://${CID}`],
    ['website', 'http://example.com'],
    ['website', 'https://:pass@example.com'],
    ['x', 'https://evil.example.com/starkets'],
    ['x', 'https://x.com.evil.example/starkets'],
    ['x', '@starkets'],
    ['telegram', 'https://evil.example.com/starkets'],
    ['telegram', 'tg://resolve?domain=starkets'],
  ])('drops the %s link %s', (key, value) => {
    expect(sanitizeMetadata({ [key]: value })).toEqual({});
  });

  it.each([
    ['x', 'https://twitter.com/starkets'],
    ['x', 'https://www.x.com/starkets'],
    ['telegram', 'https://telegram.me/starkets'],
  ])('accepts the %s link %s', (key, value) => {
    expect(sanitizeMetadata({ [key]: value })).toEqual({ [key]: value });
  });

  it('accepts a link of exactly 2048 characters', () => {
    const base = 'https://example.com/';
    const website = base + 'a'.repeat(2048 - base.length);
    expect(sanitizeMetadata({ website })).toEqual({ website });
  });
});

describe('sanitizeDescription', () => {
  it('keeps HTML as inert text', () => {
    const html = '<script>alert(1)</script><img src=x onerror=alert(1)>';
    expect(sanitizeDescription(html)).toBe(html);
  });

  it('strips control characters and keeps spaces', () => {
    expect(sanitizeDescription('a\u0000b\u0007c\u001bd\u007fe\u0085f  g')).toBe('abcdef  g');
  });

  it('keeps line breaks as \\n and turns tabs into spaces', () => {
    expect(sanitizeDescription('one\r\ntwo\rthree\nfour\tfive')).toBe('one\ntwo\nthree\nfour five');
  });

  it('strips bidirectional overrides', () => {
    expect(sanitizeDescription('safe\u202Etxt.exe\u2066x\u2069')).toBe('safetxt.exex');
  });

  it('strips format characters except the zero-width joiner, and keeps line separators', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const text = `\uFEFFsoft\u00ADhyphen zero\u200Bwidth non\u200Cjoiner word\u2060joiner ${family}`;
    expect(sanitizeDescription(text)).toBe(`softhyphen zerowidth nonjoiner wordjoiner ${family}`);
    expect(sanitizeDescription('line\u2028para\u2029end')).toBe('line\u2028para\u2029end');
  });

  it('collapses three or more line breaks, blank-looking lines included, into two', () => {
    expect(sanitizeDescription('a\n\nb\n\n\nc\n \n  \n\nd\r\n\r\n\r\ne')).toBe(
      'a\n\nb\n\nc\n\nd\n\ne',
    );
  });

  it('replaces lone surrogates', () => {
    expect(sanitizeDescription('a\uD800b\uDC00c')).toBe('a\uFFFDb\uFFFDc');
  });

  it('trims surrounding whitespace and drops an empty result', () => {
    expect(sanitizeDescription('  \n hi \n ')).toBe('hi');
    expect(sanitizeDescription(' \u0000\n ')).toBeUndefined();
  });

  it('truncates at 500 code points without splitting a surrogate pair', () => {
    const emoji = '\u{1F680}';
    const out = sanitizeDescription(`${'a'.repeat(499)}${emoji}${emoji}`);
    expect(out).toBe(`${'a'.repeat(499)}${emoji}`);
    expect(Array.from(out ?? '')).toHaveLength(500);
    expect(sanitizeDescription('b'.repeat(501))).toBe('b'.repeat(500));
  });
});
