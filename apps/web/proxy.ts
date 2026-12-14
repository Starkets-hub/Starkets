import { type NextRequest, NextResponse } from 'next/server';
import { webConfig } from './lib/config.ts';
import { contentSecurityPolicy, createNonce } from './lib/security-headers.ts';

/**
 * Gives every page a fresh nonce. Next.js reads it from the policy on the request and stamps it
 * on the scripts it renders, which is why every page renders on request (see app/layout.tsx).
 */
export function proxy(request: NextRequest): NextResponse {
  const policy = contentSecurityPolicy(webConfig(), {
    nonce: createNonce(),
    dev: process.env.NODE_ENV === 'development',
  });
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  matcher: [
    {
      // Pages only: static files, optimized images and prefetches carry no scripts to stamp.
      source: '/((?!_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
