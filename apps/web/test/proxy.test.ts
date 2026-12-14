// @vitest-environment node
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { proxy } from '../proxy.ts';

describe('proxy', () => {
  it('puts a fresh nonce policy on the response and hands it to the renderer', () => {
    const first = proxy(new NextRequest('http://localhost:3001/'));
    const second = proxy(new NextRequest('http://localhost:3001/'));
    const policy = first.headers.get('Content-Security-Policy') ?? '';
    expect(policy).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(second.headers.get('Content-Security-Policy')).not.toBe(policy);
    // Next.js reads the nonce from the request's policy header to stamp its own scripts.
    expect(first.headers.get('x-middleware-request-content-security-policy')).toBe(policy);
  });

  it('ignores a policy the client sent', () => {
    const response = proxy(
      new NextRequest('http://localhost:3001/', {
        headers: { 'Content-Security-Policy': "script-src 'nonce-chosen'" },
      }),
    );
    expect(response.headers.get('x-middleware-request-content-security-policy')).not.toContain(
      'chosen',
    );
  });
});

describe('proxy settings', () => {
  it('reads only the public settings, so a bad server-only value cannot fail every page', async () => {
    vi.stubEnv('IPFS_GATEWAY', 'http://not-https.example/ipfs');
    vi.resetModules();
    try {
      const { proxy: fresh } = await import('../proxy.ts');
      const response = fresh(new NextRequest('http://localhost:3001/'));
      expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
