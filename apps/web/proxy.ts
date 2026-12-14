import { type NextRequest, NextResponse } from 'next/server';
import { publicConfig } from './lib/config.ts';
import { contentSecurityPolicy, createNonce } from './lib/security-headers.ts';

/**
 * Gives every page a fresh nonce. Next.js reads it from the policy on the request and stamps it
 * on the scripts it renders, which is why every page renders on request (see app/layout.tsx).
 */
export function proxy(request: NextRequest): NextResponse {
  const policy = contentSecurityPolicy(publicConfig(), {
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
    // Every page, prefetched or not, so no HTML document ever goes out without the policy. Only
    // static assets are skipped: build output, optimized images and files whose extension is not
    // .html, such as the favicon.
    '/((?!_next/static/|_next/image|(?:.*/)?[^/]*\\.(?!html?$)[^/.]+$).*)',
  ],
};
