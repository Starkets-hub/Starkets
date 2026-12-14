import { describe, expect, it } from 'vitest';
import { parseWebConfig } from '../lib/config.ts';
import {
  CARTRIDGE_KEYCHAIN_ORIGIN,
  contentSecurityPolicy,
  createNonce,
  securityHeaders,
} from '../lib/security-headers.ts';

const config = parseWebConfig({
  NEXT_PUBLIC_API_URL: 'https://api.example/base',
  NEXT_PUBLIC_WS_URL: 'wss://stream.example/v1/stream',
  NEXT_PUBLIC_RPC_URL: 'https://rpc.example/starknet/v0_9?key=public',
  NEXT_PUBLIC_PAYMASTER_URL: 'https://paymaster.example',
});
const NONCE = 'bm9uY2Utbm9uY2Utbm9uY2U=';

/** The directives of a policy, each with its sources. */
function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy
      .split(';')
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0])
      .map(([name, ...sources]) => [name as string, sources]),
  );
}

describe('content security policy', () => {
  it('CSP header has no unsafe-eval and lists only configured origins', () => {
    const policy = contentSecurityPolicy(config, { nonce: NONCE, dev: false });
    expect(policy).not.toContain('unsafe-eval');
    const d = directives(policy);
    expect(d.get('default-src')).toEqual(["'self'"]);
    expect(d.get('connect-src')).toEqual([
      "'self'",
      'https://api.example',
      'wss://stream.example',
      'https://rpc.example',
      'https://paymaster.example',
    ]);
    expect(d.get('frame-src')).toEqual([CARTRIDGE_KEYCHAIN_ORIGIN]);
    expect(CARTRIDGE_KEYCHAIN_ORIGIN).toBe('https://x.cartridge.gg');
    expect(d.get('img-src')).toEqual(["'self'", 'data:', 'blob:']);
    expect(d.get('frame-ancestors')).toEqual(["'none'"]);
    // No other host appears anywhere in the policy.
    const hosts = policy.match(/[a-z]+:\/\/[^\s;]+/g) ?? [];
    expect(new Set(hosts)).toEqual(
      new Set([
        'https://api.example',
        'wss://stream.example',
        'https://rpc.example',
        'https://paymaster.example',
        'https://x.cartridge.gg',
      ]),
    );
  });

  it('allows scripts only by the request nonce, never inline or eval', () => {
    const d = directives(contentSecurityPolicy(config, { nonce: NONCE, dev: false }));
    expect(d.get('script-src')).toEqual(["'self'", `'nonce-${NONCE}'`, "'strict-dynamic'"]);
    expect(d.get('style-src')).toEqual(["'self'", `'nonce-${NONCE}'`]);
    // Style attributes, which next/image writes on every image, cannot carry a nonce.
    expect(d.get('style-src-attr')).toEqual(["'unsafe-inline'"]);
    expect(d.get('object-src')).toEqual(["'none'"]);
    expect(d.get('base-uri')).toEqual(["'none'"]);
    expect(d.get('form-action')).toEqual(["'self'"]);
    expect(d.get('font-src')).toEqual(["'self'"]);
  });

  it('relaxes only what the development server needs', () => {
    const d = directives(contentSecurityPolicy(config, { nonce: NONCE, dev: true }));
    expect(d.get('script-src')).toEqual([
      "'self'",
      `'nonce-${NONCE}'`,
      "'strict-dynamic'",
      "'unsafe-eval'",
    ]);
    expect(d.get('style-src')).toEqual(["'self'", "'unsafe-inline'"]);
  });

  it('refuses a nonce that could break out of the header', () => {
    expect(() =>
      contentSecurityPolicy(config, { nonce: "x' 'unsafe-inline", dev: false }),
    ).toThrow();
  });

  it('creates a fresh base64 nonce of 128 bits for every request', () => {
    const a = createNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(createNonce()).not.toBe(a);
  });
});

describe('security headers', () => {
  it('send no referrer and refuse framing, sniffing and unused device features', () => {
    expect(Object.fromEntries(securityHeaders().map((h) => [h.key, h.value]))).toEqual({
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), browsing-topics=()',
    });
  });
});
