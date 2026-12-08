import type { LookupAddress } from 'node:dns';
import { createServer, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { pinnedHttpsFetch, pinnedLookup } from '../src/pinned-https.ts';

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
