import { describe, expect, it } from 'vitest';
import { publicWebLink, SOCIAL_HOSTS, socialLink } from '../src/links.ts';

describe('publicWebLink', () => {
  it('serialises a public https link', () => {
    expect(publicWebLink('https://Example.COM/a b')).toBe('https://example.com/a%20b');
  });

  it.each([
    'http://example.com/',
    'javascript:alert(1)',
    'https://user:pass@example.com/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://10.0.0.1/',
    `https://example.com/${'a'.repeat(2048)}`,
  ])('refuses %s', (link) => {
    expect(publicWebLink(link)).toBeUndefined();
  });
});

describe('socialLink', () => {
  it('names the hosts each platform accepts', () => {
    expect(SOCIAL_HOSTS).toEqual({
      x: ['x.com', 'twitter.com'],
      telegram: ['t.me', 'telegram.me'],
    });
  });

  it.each([
    ['x', 'https://x.com/starkets'],
    ['x', 'https://www.twitter.com/starkets'],
    ['x', 'https://mobile.x.com/starkets'],
    ['telegram', 'https://t.me/starkets'],
    ['telegram', 'https://telegram.me/starkets'],
  ] as const)('accepts a %s link %s', (platform, link) => {
    expect(socialLink(link, platform)).toBe(link);
  });

  it.each([
    ['x', 'https://t.me/starkets'],
    ['x', 'http://x.com/starkets'],
    ['x', 'https://x.com.evil.io/starkets'],
    ['telegram', 'https://x.com/starkets'],
    ['telegram', 'https://t.me.evil.io/starkets'],
    ['telegram', 'https://user@t.me/starkets'],
  ] as const)('refuses a %s link %s', (platform, link) => {
    expect(socialLink(link, platform)).toBeUndefined();
  });
});
