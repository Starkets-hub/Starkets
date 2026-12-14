import type { PublicConfig } from './config.ts';

/**
 * The Cartridge Controller keychain, the only page the app may frame (passkey sign-in). It is
 * the KEYCHAIN_URL of the controller package's constants.
 */
export const CARTRIDGE_KEYCHAIN_ORIGIN = 'https://x.cartridge.gg';

export interface Header {
  key: string;
  value: string;
}

/**
 * Headers for every response, set from next.config.ts. The Content-Security-Policy is not
 * among them: it carries a per-request nonce, so proxy.ts sets it on each page.
 */
export function securityHeaders(): Header[] {
  return [
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    // frame-ancestors 'none' says the same to browsers that read the policy.
    { key: 'X-Frame-Options', value: 'DENY' },
    // Keeps the opener for popups the app opens itself, such as a wallet sign-in window.
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
    // Passkeys stay at their default, so the keychain frame can still be granted them.
    {
      key: 'Permissions-Policy',
      value: 'camera=(), microphone=(), geolocation=(), browsing-topics=()',
    },
  ];
}

export interface PolicyOptions {
  /** Base64 nonce of this request; Next.js stamps it on its own scripts. */
  nonce: string;
  /** The development server, which needs eval and unstamped styles. */
  dev: boolean;
}

/**
 * The page policy. Scripts run only when they carry the request nonce, or when a script that
 * carries it loads them ('strict-dynamic'); nothing inline and no eval outside development.
 * The browser connects only to this app and the configured API, stream, RPC and paymaster,
 * frames only the Cartridge keychain, and is framed by no one.
 */
export function contentSecurityPolicy(config: PublicConfig, { nonce, dev }: PolicyOptions): string {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(nonce)) {
    throw new Error('The nonce must be base64.');
  }
  const connect = [config.apiUrl, config.wsUrl, config.rpcUrl, config.paymasterUrl].map(
    (url) => new URL(url).origin,
  );
  const directives: [string, ...string[]][] = [
    ['default-src', "'self'"],
    [
      'script-src',
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      ...(dev ? ["'unsafe-eval'"] : []),
    ],
    // The development server injects styles without the nonce; a build serves them as files.
    ['style-src', "'self'", dev ? "'unsafe-inline'" : `'nonce-${nonce}'`],
    // Style attributes cannot carry a nonce, and next/image writes one on every image.
    ['style-src-attr', "'unsafe-inline'"],
    ['img-src', "'self'", 'data:', 'blob:'],
    ['font-src', "'self'"],
    // 'self' carries the app's own navigation requests.
    ['connect-src', "'self'", ...new Set(connect)],
    ['frame-src', CARTRIDGE_KEYCHAIN_ORIGIN],
    ['frame-ancestors', "'none'"],
    ['object-src', "'none'"],
    ['base-uri', "'none'"],
    ['form-action', "'self'"],
  ];
  return directives.map((d) => d.join(' ')).join('; ');
}

/** 128 random bits, base64. */
export function createNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}
