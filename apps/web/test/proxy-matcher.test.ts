// @vitest-environment node
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { describe, expect, it } from 'vitest';
import { config } from '../proxy.ts';

const matches = (url: string, headers: Record<string, string> = {}) =>
  unstable_doesMiddlewareMatch({ config, url, headers });

describe('proxy matcher', () => {
  it('gives every page its policy, prefetched or not', () => {
    for (const url of ['/', '/does-not-exist', '/token/0x1234', '/launch?step=2', '/page.html']) {
      expect(matches(url), url).toBe(true);
    }
    expect(matches('/', { purpose: 'prefetch' })).toBe(true);
    expect(matches('/', { 'next-router-prefetch': '1' })).toBe(true);
    expect(matches('/', { 'sec-purpose': 'prefetch' })).toBe(true);
  });

  it('skips only static assets', () => {
    for (const url of [
      '/_next/static/chunks/main.js',
      '/_next/image?url=%2Fa.png&w=64&q=75',
      '/favicon.ico',
      '/fonts/a.woff2',
    ]) {
      expect(matches(url), url).toBe(false);
    }
  });
});
