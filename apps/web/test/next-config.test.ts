// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { securityHeaders } from '../lib/security-headers.ts';

vi.stubEnv('IPFS_GATEWAY', 'https://gw.example:8443/ipfs/');
const { default: config } = await import('../next.config.ts');

describe('next.config', () => {
  it('lets next/image fetch only from the configured gateway', () => {
    expect(config.images?.remotePatterns).toEqual([
      { protocol: 'https', hostname: 'gw.example', port: '8443', pathname: '/ipfs/**', search: '' },
    ]);
    expect(config.images?.dangerouslyAllowSVG).toBeUndefined();
  });

  it('sends the security headers on every response', async () => {
    expect(await config.headers?.()).toEqual([{ source: '/:path*', headers: securityHeaders() }]);
  });

  it('keeps Next.js from writing into the project or querying for upgrades', () => {
    expect(config.agentRules).toBe(false);
    expect(config.experimental?.agentUpgrade).toBe(false);
    expect(config.poweredByHeader).toBe(false);
  });
});
