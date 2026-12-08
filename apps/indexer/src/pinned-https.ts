/**
 * The production network adapters for `safe-fetch.ts`: the system resolver, and an HTTPS
 * transport that connects only to the address the guard validated.
 *
 * `node:https` takes a `lookup` function, which this transport answers with the validated
 * address whatever name it is asked about. The socket therefore connects to exactly the address
 * that was checked, while TLS still verifies the certificate against the URL's host name, so a
 * DNS answer that changes between the check and the connection changes nothing. Global `fetch`
 * offers no such hook in Node without an extra dependency, which is why this is not built on it.
 */

import { lookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import type { PinnedFetch, ResolvedAddress, ResolveHost } from './safe-fetch.ts';

/** Every address of `hostname`, from the operating system's resolver. */
export const systemResolveHost: ResolveHost = async (hostname) => {
  const answers = await lookup(hostname, { all: true, order: 'verbatim' });
  return answers.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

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

/**
 * One GET over a fresh connection (no pooled socket outlives its check) to the validated
 * address. Redirects are returned, not followed; nothing is decompressed.
 */
export const pinnedHttpsFetch: PinnedFetch = (url, { address, headers, signal }) =>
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
