/**
 * The production transport for `safe-fetch.ts`: HTTPS that connects only to the address the
 * guard validated.
 *
 * `node:https` takes a `lookup` function, which this transport answers with the validated
 * address whatever name it is asked about. The socket therefore connects to exactly the address
 * that was checked, while TLS still verifies the certificate against the URL's host name, so a
 * DNS answer that changes between the check and the connection changes nothing. Global `fetch`
 * offers no such hook in Node without an extra dependency, which is why this is not built on it.
 */

import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import type { PinnedFetch, ResolvedAddress } from './safe-fetch.ts';

/** A `lookup` for `net.connect` that always answers `address`. */
export function pinnedLookup(address: ResolvedAddress): LookupFunction {
  return (_hostname, options, callback) => {
    // Happy Eyeballs (`autoSelectFamily`) asks for every address; plain connects ask for one.
    if (options.all === true) {
      callback(null, [{ address: address.address, family: address.family }]);
    } else {
      callback(null, address.address, address.family);
    }
  };
}

export interface PinnedHttpsOptions {
  /**
   * Certificates to trust instead of the bundled public roots. Tests only: production trusts the
   * public roots, as any client following a creator's link would.
   */
  ca?: string;
}

/**
 * One GET over a fresh connection (no pooled socket outlives its check) to the validated
 * address. Redirects are returned, not followed; nothing is decompressed.
 */
export function createPinnedHttpsFetch(options: PinnedHttpsOptions = {}): PinnedFetch {
  const trust = options.ca === undefined ? {} : { ca: options.ca };
  return (url, { address, headers, signal }) =>
    new Promise<Response>((resolve, reject) => {
      const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
      const req = request(
        {
          protocol: 'https:',
          host,
          // The guard only lets the default port through; honouring the URL keeps this transport
          // honest on its own and lets a test point it at a local listener.
          port: url.port === '' ? 443 : Number(url.port),
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          headers: { ...headers },
          agent: false,
          lookup: pinnedLookup(address),
          signal,
          ...trust,
        },
        (res) => {
          try {
            resolve(toResponse(res));
          } catch (err) {
            res.destroy();
            reject(err);
          }
        },
      );
      req.on('error', reject);
      req.end();
    });
}

/** The transport production uses. */
export const pinnedHttpsFetch: PinnedFetch = createPinnedHttpsFetch();

function toResponse(res: IncomingMessage): Response {
  const status = res.statusCode ?? 0;
  const headers = new Headers();
  for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
    headers.append(res.rawHeaders[i] ?? '', res.rawHeaders[i + 1] ?? '');
  }
  if (status === 204 || status === 205 || status === 304) {
    res.resume();
    return new Response(null, { status, headers });
  }
  const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}
