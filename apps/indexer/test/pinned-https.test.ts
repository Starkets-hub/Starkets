import type { LookupAddress } from 'node:dns';
import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createPinnedHttpsFetch, pinnedHttpsFetch, pinnedLookup } from '../src/pinned-https.ts';
import {
  fetchMetadataJson,
  MetadataFetchError,
  type PinnedFetch,
  parseIpfsGateway,
  type ResolveHost,
} from '../src/safe-fetch.ts';

describe('pinnedLookup', () => {
  it('answers every query with the validated address, whatever name it is asked for', () => {
    const lookup = pinnedLookup({ address: '93.184.215.14', family: 4 });
    const single: unknown[] = [];
    lookup('rebound.example.com', {}, (err, address, family) => single.push(err, address, family));
    expect(single).toEqual([null, '93.184.215.14', 4]);

    const all: unknown[] = [];
    lookup('rebound.example.com', { all: true }, (err, addresses) => all.push(err, addresses));
    expect(all).toEqual([null, [{ address: '93.184.215.14', family: 4 } satisfies LookupAddress]]);
  });
});

describe('pinnedHttpsFetch', () => {
  it('connects to the pinned address without resolving the name, and sends the name as SNI', async () => {
    // A loopback listener in this process stands in for the validated address. `.invalid`
    // never resolves (RFC 6761), so reaching the listener proves no DNS lookup took place.
    const hello = new Promise<Buffer>((resolve) => {
      const server = createServer((socket: Socket) => {
        socket.once('data', (chunk: Buffer) => {
          resolve(chunk);
          socket.destroy();
          server.close();
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const bound = server.address();
        const port = typeof bound === 'object' && bound !== null ? bound.port : 0;
        pinnedHttpsFetch(new URL(`https://pinned.invalid:${port}/token.json`), {
          address: { address: '127.0.0.1', family: 4 },
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(5_000),
        }).catch(() => {});
      });
    });
    const clientHello = await hello;
    // A TLS handshake record whose server_name extension carries the URL's host.
    expect(clientHello[0]).toBe(0x16);
    expect(clientHello.includes(Buffer.from('pinned.invalid'))).toBe(true);
  });
});

// A self-signed certificate for `metadata.test`, generated for these tests only (see the note in
// the files). Not a secret: it is trusted nowhere but here, through the transport's `ca` option.
const CERT = readFileSync(
  new URL('./fixtures/tls/metadata-test-only.cert.pem', import.meta.url),
  'utf8',
);
const KEY = readFileSync(
  new URL('./fixtures/tls/metadata-test-only.key.pem', import.meta.url),
  'utf8',
);
const GATEWAY = parseIpfsGateway(undefined);
const PUBLIC_IP = '93.184.215.14';
const publicDns: ResolveHost = async () => [{ address: PUBLIC_IP, family: 4 }];

interface TlsServer {
  port: number;
  /** Request lines and headers, in arrival order. */
  requests: { url: string; headers: IncomingHttpHeaders }[];
  /** Resolves when every connection accepted so far has closed. */
  allClosed(): Promise<void>;
  close(): Promise<void>;
}

const servers: TlsServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function tlsServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: TlsServer['requests'] = [];
  const closed: Promise<void>[] = [];
  const server = createHttpsServer({ key: KEY, cert: CERT }, (req, res) => {
    requests.push({ url: req.url ?? '', headers: req.headers });
    handler(req, res);
  });
  server.on('connection', (socket: Socket) => {
    closed.push(new Promise((resolve) => socket.once('close', () => resolve())));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const bound = server.address();
  const s: TlsServer = {
    port: typeof bound === 'object' && bound !== null ? bound.port : 0,
    requests,
    allClosed: async () => {
      await Promise.all(closed);
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  servers.push(s);
  return s;
}

/**
 * The guard runs as in production (stub DNS answers a public address, which it validates), and
 * this adapter then sends the pinned request to the loopback server instead: same transport,
 * same TLS checks, different destination.
 */
function viaLoopback(server: TlsServer) {
  const transport = createPinnedHttpsFetch({ ca: CERT });
  const fetchPinned: PinnedFetch = (url, request) => {
    expect(request.address).toEqual({ address: PUBLIC_IP, family: 4 });
    const local = new URL(url);
    local.port = String(server.port);
    return transport(local, { ...request, address: { address: '127.0.0.1', family: 4 } });
  };
  return { fetchPinned, resolveHost: publicDns, gateway: GATEWAY };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof MetadataFetchError) return err.reason;
    throw err;
  }
  throw new Error('expected the fetch to fail');
}

/** Resolves with `promise`, or fails the test after `ms`. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(what)), ms)),
  ]);
}

describe('pinnedHttpsFetch over TLS on loopback', () => {
  it('completes an exchange, sending one accept header and nothing that identifies a user', async () => {
    const server = await tlsServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"description":"hi"}');
    });
    const body = await fetchMetadataJson('https://metadata.test/token.json', viaLoopback(server));
    expect(body).toEqual({ description: 'hi' });
    const [request] = server.requests;
    expect(request?.url).toBe('/token.json');
    expect(request?.headers.accept).toBe('application/json');
    expect(request?.headers.host).toBe(`metadata.test:${server.port}`);
    for (const header of ['cookie', 'authorization', 'accept-encoding', 'user-agent']) {
      expect(request?.headers).not.toHaveProperty(header);
    }
  });

  it('follows a relative redirect over a fresh connection', async () => {
    const server = await tlsServer((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/token.json' });
        res.end();
      } else {
        res.end('{"description":"moved"}');
      }
    });
    const body = await fetchMetadataJson('https://metadata.test/start', viaLoopback(server));
    expect(body).toEqual({ description: 'moved' });
    expect(server.requests.map((r) => r.url)).toEqual(['/start', '/token.json']);
  });

  it('refuses a certificate that does not name the host', async () => {
    const server = await tlsServer((_req, res) => res.end('{}'));
    const uri = 'https://other.test/token.json';
    expect(await failure(fetchMetadataJson(uri, viaLoopback(server)))).toBe('network');
    expect(server.requests).toEqual([]);
  });

  it('stops reading past 64 KiB and closes the connection long before the body ends', async () => {
    const total = 32 * 1024 * 1024;
    let sent = 0;
    const server = await tlsServer(async (_req, res) => {
      const chunk = Buffer.alloc(16 * 1024, 0x20);
      res.writeHead(200);
      // Writes only as fast as the client drains, so `sent` tracks what it actually took in
      // (plus what the socket buffers hold).
      while (sent < total && !res.destroyed) {
        sent += chunk.length;
        if (!res.write(chunk)) {
          await new Promise<void>((resolve) => {
            res.once('drain', resolve);
            res.once('close', resolve);
          });
        }
      }
    });
    const uri = 'https://metadata.test/big.json';
    expect(await failure(fetchMetadataJson(uri, viaLoopback(server)))).toBe('too_large');
    await within(server.allClosed(), 2_000, 'the connection was not closed');
    expect(sent).toBeGreaterThan(64 * 1024);
    expect(sent).toBeLessThan(total);
  });

  it('times out a stalled body and closes the connection', async () => {
    const server = await tlsServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"description":');
    });
    const options = { ...viaLoopback(server), timeoutMs: 200 };
    const started = performance.now();
    expect(await failure(fetchMetadataJson('https://metadata.test/slow.json', options))).toBe(
      'timeout',
    );
    expect(performance.now() - started).toBeLessThan(2_000);
    await within(server.allClosed(), 2_000, 'the connection was not closed');
  });
});
