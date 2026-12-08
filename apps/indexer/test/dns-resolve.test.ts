/**
 * The production resolver against a DNS server on loopback: real c-ares queries, no network.
 */
import { pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createDnsResolveHost } from '../src/dns-resolve.ts';
import { type DnsServer, startDnsServer } from './dns-server.ts';

const servers: DnsServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function resolverFor(zone: Parameters<typeof startDnsServer>[0]) {
  const server = await startDnsServer(zone);
  servers.push(server);
  return { server, resolveHost: createDnsResolveHost({ servers: [server.address] }) };
}

const never = () => new AbortController().signal;

describe('createDnsResolveHost', () => {
  it('returns the A and AAAA answers with their families', async () => {
    const { resolveHost } = await resolverFor({
      'meta.example.com': { a: ['93.184.215.14'], aaaa: ['2606:4700::6810:1'] },
    });
    expect(await resolveHost('meta.example.com', never())).toEqual([
      { address: '93.184.215.14', family: 4 },
      { address: '2606:4700::6810:1', family: 6 },
    ]);
  });

  it('returns the A answers of a name without AAAA records', async () => {
    const { resolveHost } = await resolverFor({ 'v4.example.com': { a: ['93.184.215.14'] } });
    expect(await resolveHost('v4.example.com', never())).toEqual([
      { address: '93.184.215.14', family: 4 },
    ]);
  });

  it('returns no answers for a name that does not exist', async () => {
    const { resolveHost } = await resolverFor({});
    expect(await resolveHost('gone.example.com', never())).toEqual([]);
  });

  it('asks the nameserver directly: no hosts file, no search domains', async () => {
    const { server, resolveHost } = await resolverFor({});
    expect(await resolveHost('localhost', never())).toEqual([]);
    expect(server.questions.sort()).toEqual(['localhost/A', 'localhost/AAAA']);
  });

  it('cancels its queries the moment the signal aborts', async () => {
    const { server, resolveHost } = await resolverFor({ 'dead.example.com': 'blackhole' });
    const started = performance.now();
    const pending = resolveHost('dead.example.com', AbortSignal.timeout(50));
    await expect(pending).rejects.toMatchObject({ code: 'ECANCELLED' });
    // The resolver's own give-up time is 2 x 1.5 s; cancellation must not wait for it.
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(server.questions).toContain('dead.example.com/A');
  });

  it('refuses to start on an already aborted signal', async () => {
    const { server, resolveHost } = await resolverFor({});
    const aborted = AbortSignal.abort();
    await expect(resolveHost('meta.example.com', aborted)).rejects.toThrow();
    expect(server.questions).toEqual([]);
  });

  it('lets hung lookups hold no thread: other lookups and the thread pool stay prompt', async () => {
    const { resolveHost } = await resolverFor({
      'dead.example.com': 'blackhole',
      'meta.example.com': { a: ['93.184.215.14'] },
    });
    const stop = new AbortController();
    // Twice libuv's default pool of four threads: getaddrinfo lookups would fill it.
    const hung = Array.from({ length: 8 }, () =>
      resolveHost('dead.example.com', stop.signal).catch(() => 'cancelled'),
    );
    try {
      const started = performance.now();
      expect(await resolveHost('meta.example.com', never())).toEqual([
        { address: '93.184.215.14', family: 4 },
      ]);
      // pbkdf2 runs on the same pool getaddrinfo would have been blocking.
      const derive = promisify(pbkdf2);
      await Promise.all(Array.from({ length: 4 }, () => derive('k', 's', 1, 32, 'sha256')));
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      stop.abort();
    }
    expect(await Promise.all(hung)).toEqual(Array(8).fill('cancelled'));
  });
});
