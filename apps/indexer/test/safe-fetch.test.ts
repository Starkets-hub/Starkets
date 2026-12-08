/**
 * The metadata fetcher's guard: which URLs it refuses before any connection, how it follows
 * redirects, and the limits on time and size. Fetch and DNS are stubs; nothing leaves the process.
 */
import { describe, expect, it } from 'vitest';
import {
  fetchMetadataJson,
  METADATA_LIMITS,
  type MetadataFailure,
  MetadataFetchError,
  type PinnedFetch,
  type PinnedRequest,
  parseIpfsGateway,
  type ResolvedAddress,
  type ResolveHost,
} from '../src/safe-fetch.ts';

const GATEWAY = parseIpfsGateway(undefined);
const PUBLIC_IP = '93.184.215.14';
const CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';

interface Hop {
  url: string;
  request: PinnedRequest;
}

/** DNS answers from a table; any other name fails like NXDOMAIN. Records every query. */
function dnsTable(table: Record<string, readonly string[]>) {
  const queries: string[] = [];
  const resolveHost: ResolveHost = async (hostname) => {
    queries.push(hostname);
    const answers = table[hostname];
    if (answers === undefined) throw new Error(`ENOTFOUND ${hostname}`);
    return answers.map(
      (address): ResolvedAddress => ({
        address,
        family: address.includes(':') ? 6 : 4,
      }),
    );
  };
  return { resolveHost, queries };
}

/** A transport that answers from `respond` and records every hop it was asked to make. */
function transport(respond: (url: URL, request: PinnedRequest) => Response | Promise<Response>) {
  const hops: Hop[] = [];
  const fetchPinned: PinnedFetch = async (url, request) => {
    hops.push({ url: url.href, request });
    return respond(url, request);
  };
  return { fetchPinned, hops };
}

const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), { status: 200, ...init });

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

/** A body that produces `total` bytes in `chunk`-sized pieces, only as they are read. */
function meteredBody(total: number, chunk = 16 * 1024) {
  const meter = { pulled: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (meter.pulled >= total) {
          controller.close();
          return;
        }
        const n = Math.min(chunk, total - meter.pulled);
        meter.pulled += n;
        controller.enqueue(new Uint8Array(n).fill(0x20));
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, meter };
}

async function failure(promise: Promise<unknown>): Promise<MetadataFailure> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof MetadataFetchError) return err.reason;
    throw err;
  }
  throw new Error('expected the fetch to fail');
}

const publicDns = () => dnsTable({ 'meta.example.com': [PUBLIC_IP], 'ipfs.io': [PUBLIC_IP] });

describe('limits', () => {
  it('are a 5 s total timeout, 64 KiB of body and two redirects', () => {
    expect(METADATA_LIMITS).toEqual({ timeoutMs: 5_000, maxBytes: 65_536, maxRedirects: 2 });
  });
});

describe('refused before any connection', () => {
  it.each([
    ['http://meta.example.com/token.json', 'plain http'],
    ['file:///etc/passwd', 'file'],
    ['ftp://meta.example.com/token.json', 'ftp'],
    ['javascript:alert(1)', 'javascript'],
    ['data:application/json,{}', 'data'],
    ['gopher://meta.example.com/', 'gopher'],
    ['//meta.example.com/token.json', 'scheme-relative'],
    ['https://user:pass@meta.example.com/token.json', 'credentials'],
    ['https://meta.example.com:8443/token.json', 'a non-default port'],
    ['https://metadata/token.json', 'a single-label name'],
    [`ipfs://${CID}/../../ipns/evil`, 'an ipfs path that climbs out of its CID'],
    [`ipfs://${CID}/..%2F..%2Fipns%2Fevil.com`, 'an ipfs path with escaped slashes'],
    [`ipfs://${CID}/a%2fb`, 'an ipfs path with a lowercase escaped slash'],
    [`ipfs://${CID}/..%5C..%5Cipns`, 'an ipfs path with escaped backslashes'],
    [`ipfs://${CID}/meta%00.json`, 'an ipfs path with an escaped NUL'],
    [`ipfs://${CID}?x=1`, 'an ipfs query'],
    ['ipfs://', 'an ipfs URI without a CID'],
    [`https://meta.example.com/${'a'.repeat(2048)}`, 'more than 2048 characters'],
  ])('%s (%s)', async (uri) => {
    const dns = publicDns();
    const t = transport(() => json({}));
    const reason = await failure(fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY }));
    expect(reason).toBe('unsupported_uri');
    expect(dns.queries).toEqual([]);
    expect(t.hops).toEqual([]);
  });

  it.each([
    ['https://127.0.0.1/token.json', 'loopback'],
    ['https://[::1]/token.json', 'IPv6 loopback'],
    ['https://169.254.169.254/latest/meta-data/', 'cloud metadata'],
    ['https://10.0.0.7/token.json', 'private 10/8'],
    ['https://192.168.1.1/token.json', 'private 192.168/16'],
    ['https://100.64.1.1/token.json', 'CGNAT'],
    ['https://0.0.0.0/token.json', 'unspecified'],
    ['https://[::ffff:127.0.0.1]/token.json', 'IPv4-mapped loopback'],
    ['https://[fe80::1]/token.json', 'IPv6 link-local'],
    ['https://0x7f.1/token.json', 'hex-obfuscated loopback'],
    ['https://2130706433/token.json', 'decimal-obfuscated loopback'],
    ['https://0177.0.0.1/token.json', 'octal-obfuscated loopback'],
    ['https://0xa9.0xfe.0xa9.0xfe/token.json', 'hex-obfuscated metadata address'],
    ['https://8.8.8.8/token.json', 'a public IPv4 address'],
    ['https://0x5db8d70e/token.json', 'a hex-obfuscated public address'],
    ['https://[2001:4860:4860::8888]/token.json', 'a public IPv6 address'],
  ])('%s (%s): IP address hosts are never fetched', async (uri) => {
    const dns = publicDns();
    const t = transport(() => json({}));
    const reason = await failure(fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY }));
    expect(reason).toBe('unsupported_uri');
    expect(dns.queries).toEqual([]);
    expect(t.hops).toEqual([]);
  });

  it('a name that resolves to a private address', async () => {
    const dns = dnsTable({ 'internal.example.com': ['10.1.2.3'] });
    const t = transport(() => json({}));
    const uri = 'https://internal.example.com/token.json';
    expect(await failure(fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY }))).toBe(
      'blocked_address',
    );
    expect(dns.queries).toEqual(['internal.example.com']);
    expect(t.hops).toEqual([]);
  });

  it('a name with any private address among its answers', async () => {
    const dns = dnsTable({ 'mixed.example.com': [PUBLIC_IP, '::1'] });
    const t = transport(() => json({}));
    const uri = 'https://mixed.example.com/token.json';
    expect(await failure(fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY }))).toBe(
      'blocked_address',
    );
    expect(t.hops).toEqual([]);
  });

  it('a name that does not resolve', async () => {
    const dns = dnsTable({});
    const t = transport(() => json({}));
    const uri = 'https://gone.example.com/token.json';
    expect(await failure(fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY }))).toBe('dns');
    expect(t.hops).toEqual([]);
  });
});

describe('requests', () => {
  it('connect to the validated address and carry no cookies or credentials', async () => {
    const dns = publicDns();
    const t = transport(() => json({ description: 'hi' }));
    const body = await fetchMetadataJson('https://meta.example.com/t.json', {
      ...dns,
      ...t,
      gateway: GATEWAY,
    });
    expect(body).toEqual({ description: 'hi' });
    expect(t.hops).toHaveLength(1);
    const [hop] = t.hops;
    expect(hop?.url).toBe('https://meta.example.com/t.json');
    expect(hop?.request.address).toEqual({ address: PUBLIC_IP, family: 4 });
    expect(hop?.request.headers).toEqual({ accept: 'application/json' });
  });

  it('rewrite ipfs:// onto the configured gateway', async () => {
    const dns = publicDns();
    const t = transport(() => json({}));
    await fetchMetadataJson(`ipfs://${CID}/meta/token.json`, { ...dns, ...t, gateway: GATEWAY });
    expect(t.hops.map((h) => h.url)).toEqual([`https://ipfs.io/ipfs/${CID}/meta/token.json`]);
  });

  it('use a custom gateway', async () => {
    const gateway = parseIpfsGateway('https://gw.example.com/ipfs/');
    const dns = dnsTable({ 'gw.example.com': [PUBLIC_IP] });
    const t = transport(() => json({}));
    await fetchMetadataJson(`ipfs://${CID}`, { ...dns, ...t, gateway });
    expect(t.hops.map((h) => h.url)).toEqual([`https://gw.example.com/ipfs/${CID}`]);
  });

  it.each([
    'http://gw.example.com/ipfs/',
    'https://gw.example.com/ipfs',
    'https://u:p@gw.example.com/ipfs/',
    'https://gw.example.com/ipfs/?x=1',
    'not a url',
  ])('refuse the gateway %s', (value) => {
    expect(() => parseIpfsGateway(value)).toThrow(/IPFS_GATEWAY/);
  });
});

describe('redirects', () => {
  it('follow two, re-validating each hop', async () => {
    const dns = dnsTable({
      'meta.example.com': [PUBLIC_IP],
      'a.example.com': [PUBLIC_IP],
      'b.example.com': ['2606:4700::6810:1'],
    });
    const t = transport((url) => {
      if (url.hostname === 'meta.example.com') return redirect('https://a.example.com/one');
      if (url.pathname === '/one') return redirect('/two', 308);
      return json({ ok: true });
    });
    const uri = 'https://meta.example.com/t.json';
    expect(await fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY })).toEqual({ ok: true });
    expect(t.hops.map((h) => h.url)).toEqual([
      'https://meta.example.com/t.json',
      'https://a.example.com/one',
      'https://a.example.com/two',
    ]);
    expect(dns.queries).toEqual(['meta.example.com', 'a.example.com', 'a.example.com']);
  });

  it('refuse a third', async () => {
    const dns = publicDns();
    let n = 0;
    const t = transport(() => redirect(`https://meta.example.com/${++n}`));
    const uri = 'https://meta.example.com/t.json';
    expect(await failure(fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY }))).toBe(
      'too_many_redirects',
    );
    expect(t.hops).toHaveLength(3);
  });

  it('refuse one to a name that resolves to a private address, without connecting', async () => {
    const dns = dnsTable({
      'meta.example.com': [PUBLIC_IP],
      'intranet.example.com': ['192.168.0.10'],
    });
    const t = transport(() => redirect('https://intranet.example.com/admin'));
    const uri = 'https://meta.example.com/t.json';
    expect(await failure(fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY }))).toBe(
      'blocked_address',
    );
    expect(t.hops.map((h) => h.url)).toEqual(['https://meta.example.com/t.json']);
  });

  it.each([
    ['https://169.254.169.254/latest/meta-data/', 'unsupported_uri'],
    ['https://[::1]/', 'unsupported_uri'],
    ['http://meta.example.com/plain', 'unsupported_uri'],
    ['file:///etc/passwd', 'unsupported_uri'],
    [`ipfs://${CID}`, 'unsupported_uri'],
  ] as const)('refuse one to %s', async (location, reason) => {
    const dns = publicDns();
    const t = transport(() => redirect(location));
    const uri = 'https://meta.example.com/t.json';
    expect(await failure(fetchMetadataJson(uri, { ...dns, ...t, gateway: GATEWAY }))).toBe(reason);
    expect(t.hops).toHaveLength(1);
  });

  it('fail on a redirect without a location', async () => {
    const t = transport(() => new Response(null, { status: 302 }));
    const uri = 'https://meta.example.com/t.json';
    expect(await failure(fetchMetadataJson(uri, { ...publicDns(), ...t, gateway: GATEWAY }))).toBe(
      'http_status',
    );
  });
});

describe('bodies', () => {
  const uri = 'https://meta.example.com/t.json';

  it('stop reading past 64 KiB and reject a 1 MiB body', async () => {
    const { stream, meter } = meteredBody(1024 * 1024);
    const t = transport(() => new Response(stream, { status: 200 }));
    expect(await failure(fetchMetadataJson(uri, { ...publicDns(), ...t, gateway: GATEWAY }))).toBe(
      'too_large',
    );
    expect(meter.pulled).toBeGreaterThan(64 * 1024);
    expect(meter.pulled).toBeLessThanOrEqual(64 * 1024 + 2 * 16 * 1024);
  });

  it('reject a declared 1 MiB body without reading it', async () => {
    const { stream, meter } = meteredBody(1024 * 1024);
    const t = transport(
      () => new Response(stream, { status: 200, headers: { 'content-length': '1048576' } }),
    );
    expect(await failure(fetchMetadataJson(uri, { ...publicDns(), ...t, gateway: GATEWAY }))).toBe(
      'too_large',
    );
    expect(meter.pulled).toBe(0);
  });

  it('cap a body whose Content-Length understates it', async () => {
    const { stream, meter } = meteredBody(1024 * 1024);
    const t = transport(
      () => new Response(stream, { status: 200, headers: { 'content-length': '10' } }),
    );
    expect(await failure(fetchMetadataJson(uri, { ...publicDns(), ...t, gateway: GATEWAY }))).toBe(
      'too_large',
    );
    expect(meter.pulled).toBeLessThan(1024 * 1024);
  });

  it('accept exactly 64 KiB and refuse one byte more', async () => {
    const fill = (size: number) => {
      const shell = JSON.stringify({ description: '' });
      return JSON.stringify({ description: 'a'.repeat(size - shell.length) });
    };
    const exact = transport(() => new Response(fill(65_536), { status: 200 }));
    const body = await fetchMetadataJson(uri, { ...publicDns(), ...exact, gateway: GATEWAY });
    expect(typeof body.description).toBe('string');
    const over = transport(() => new Response(fill(65_537), { status: 200 }));
    expect(
      await failure(fetchMetadataJson(uri, { ...publicDns(), ...over, gateway: GATEWAY })),
    ).toBe('too_large');
  });

  it.each([
    ['not json', 'not_json'],
    ['[1, 2]', 'not_object'],
    ['null', 'not_object'],
    ['"text"', 'not_object'],
    ['', 'not_json'],
  ] as const)('reject %j', async (text, reason) => {
    const t = transport(() => new Response(text, { status: 200 }));
    expect(await failure(fetchMetadataJson(uri, { ...publicDns(), ...t, gateway: GATEWAY }))).toBe(
      reason,
    );
  });

  it('reject a body that is not UTF-8', async () => {
    const t = transport(
      () =>
        new Response(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), { status: 200 }),
    );
    expect(await failure(fetchMetadataJson(uri, { ...publicDns(), ...t, gateway: GATEWAY }))).toBe(
      'not_json',
    );
  });

  it('reject an error status', async () => {
    const t = transport(() => json({ description: 'x' }, { status: 500 }));
    expect(await failure(fetchMetadataJson(uri, { ...publicDns(), ...t, gateway: GATEWAY }))).toBe(
      'http_status',
    );
  });
});

describe('timeouts', () => {
  const uri = 'https://meta.example.com/t.json';

  it('abort a request that never answers', async () => {
    let signal: AbortSignal | undefined;
    const t = transport(
      (_url, request) =>
        new Promise<Response>(() => {
          signal = request.signal;
        }),
    );
    const opts = { ...publicDns(), ...t, gateway: GATEWAY, timeoutMs: 20 };
    expect(await failure(fetchMetadataJson(uri, opts))).toBe('timeout');
    expect(signal?.aborted).toBe(true);
  });

  it('abort a body that stalls', async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"description":'));
      },
    });
    const t = transport(() => new Response(stalled, { status: 200 }));
    const opts = { ...publicDns(), ...t, gateway: GATEWAY, timeoutMs: 20 };
    expect(await failure(fetchMetadataJson(uri, opts))).toBe('timeout');
  });

  it('abort a DNS lookup that hangs', async () => {
    const t = transport(() => json({}));
    const resolveHost: ResolveHost = () => new Promise(() => {});
    const opts = { resolveHost, ...t, gateway: GATEWAY, timeoutMs: 20 };
    expect(await failure(fetchMetadataJson(uri, opts))).toBe('timeout');
    expect(t.hops).toEqual([]);
  });
});
