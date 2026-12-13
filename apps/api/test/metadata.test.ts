/**
 * `POST /v1/metadata`: a creator's image and metadata JSON, pinned to an IPFS node over the
 * Kubo RPC API. Every byte is hostile: the image type comes from its first bytes alone, sizes
 * are capped before anything is buffered, links follow the indexer's rules, and the node's URL
 * and credentials never reach a log. The node is a fake on 127.0.0.1.
 */
import * as schema from '@starkets/db';
import { sanitizeMetadata } from '@starkets/market';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseApiConfig, parseGeoPolicy } from '../src/config.ts';
import { createKuboPinner, type Pinner, pinnerFromConfig } from '../src/pinning.ts';
import { type FakeKubo, fakeCid, fakeKubo } from './fake-kubo.ts';
import { appFor, NOW, OPEN_COUNTRY } from './support.ts';

const MIB = 1024 * 1024;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));

/** `size` bytes that start with `magic`, then a counting pattern. */
function bytesOf(magic: readonly number[], size = 64): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  out.set(magic.slice(0, size));
  for (let i = magic.length; i < size; i++) out[i] = i & 0xff;
  return out;
}

const png = (size = 64) => bytesOf(PNG_MAGIC, size);
const file = (bytes: Uint8Array<ArrayBuffer>, name = 'logo.png', type = 'image/png') =>
  new File([bytes], name, { type });

const IP = '203.0.113.7';
const from = (ip = IP, country = OPEN_COUNTRY) => ({
  'CF-IPCountry': country,
  'CF-Connecting-IP': ip,
});

let kubo: FakeKubo;
beforeEach(async () => {
  kubo = await fakeKubo();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await kubo.close();
});

const DB = drizzle.mock({ schema });

/** An app over the fake node; `clock` drives the upload limit. */
function appWith(
  deps: {
    pinner?: Pinner | null;
    clock?: { ms: number };
    trust?: boolean;
    maxInFlight?: number;
    bodyDeadlineMs?: number;
  } = {},
) {
  const clock = deps.clock ?? { ms: NOW * 1000 };
  return appFor(DB, {
    now: () => clock.ms,
    pinner:
      deps.pinner === undefined
        ? createKuboPinner({ url: kubo.url, timeoutMs: 2_000 })
        : deps.pinner,
    ...(deps.trust === false ? { geo: parseGeoPolicy({}) } : {}),
    ...(deps.maxInFlight === undefined ? {} : { maxUploadsInFlight: deps.maxInFlight }),
    ...(deps.bodyDeadlineMs === undefined ? {} : { uploadBodyDeadlineMs: deps.bodyDeadlineMs }),
  });
}

const MULTIPART = 'multipart/form-data; boundary=b';

/** A body that yields `chunks` chunks of 1 KiB, then errors, ends or stalls; counts its pulls. */
function streamed(chunks: number, then: 'error' | 'end' | 'stall') {
  const body = { pulls: 0, stream: null as unknown as ReadableStream<Uint8Array> };
  body.stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      body.pulls++;
      if (body.pulls <= chunks) controller.enqueue(new Uint8Array(1024));
      else if (then === 'error') controller.error(new Error('the client went away'));
      else if (then === 'end') controller.close();
      else return new Promise<void>(() => {});
      return undefined;
    },
  });
  return body;
}

async function post(app: App, body: RequestInit['body'], headers: Record<string, string>) {
  const res = await app.request(METADATA, {
    method: 'POST',
    body,
    headers,
    duplex: 'half',
  } as RequestInit);
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

const METADATA = '/v1/metadata';

type App = ReturnType<typeof appWith>;

async function upload(
  app: App,
  fields: Record<string, string | File>,
  headers: Record<string, string> = from(),
  env?: unknown,
) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const res = await app.request(
    '/v1/metadata',
    { method: 'POST', body: form, headers },
    env as Record<string, unknown>,
  );
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

const errorCode = (body: Record<string, unknown>) =>
  (body.error as { code?: string } | undefined)?.code;

/** Every line the process writes to the console while `run` runs. */
async function captureLogs(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const keep = (...args: unknown[]) => {
    lines.push(
      args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' '),
    );
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation(keep);
  }
  await run();
  return lines;
}

describe('POST /v1/metadata', () => {
  it('pins a PNG then the JSON and returns both ipfs URIs', async () => {
    const image = png(1000);
    const res = await upload(appWith(), {
      image: file(image),
      description: 'The first meme on Starkets.',
      website: 'https://Example.COM/a b',
      x: 'https://x.com/starkets',
      telegram: 'https://t.me/starkets',
    });
    expect(res.status).toBe(201);
    const imageCid = fakeCid(image);
    expect(kubo.calls).toHaveLength(2);
    const [first, second] = kubo.calls;
    expect(first?.path).toBe('/api/v0/add');
    expect(first?.query).toBe('cid-version=1&pin=true');
    expect(first?.bytes).toEqual(image);
    expect(second?.path).toBe('/api/v0/add');
    expect(second?.query).toBe('cid-version=1&pin=true');
    const json = new TextDecoder().decode(second?.bytes);
    // Exactly the shape the indexer reads, keys in a fixed order, links in canonical form.
    expect(json).toBe(
      JSON.stringify({
        description: 'The first meme on Starkets.',
        image: `ipfs://${imageCid}`,
        website: 'https://example.com/a%20b',
        x: 'https://x.com/starkets',
        telegram: 'https://t.me/starkets',
      }),
    );
    expect(res.body).toEqual({
      uri: `ipfs://${fakeCid(second?.bytes ?? new Uint8Array())}`,
      image: `ipfs://${imageCid}`,
    });
  });

  it.each([
    ['plain fields', { description: 'A meme.', x: 'https://x.com/starkets' }],
    [
      'text the indexer would rewrite',
      {
        description: '  Line one\r\nline\ttwo\u200b\u202e\n\n\n\n\nend \u{1F600}\u200d\u{1F525}  ',
        website: 'https://Example.COM/a b?q=1#top',
      },
    ],
    [
      'links in other spellings',
      {
        website: 'https://example.com:443/./x/../y',
        x: 'https://www.twitter.com/starkets',
        telegram: 'https://telegram.me/starkets',
      },
    ],
    ['a description of 240 code points', { description: `${'\u{1F600}'.repeat(239)}a` }],
  ])('pins JSON that reads back unchanged through the indexer sanitizer: %s', async (_, fields) => {
    const res = await upload(appWith(), { image: file(png()), ...fields });
    expect(res.status).toBe(201);
    const pinned = JSON.parse(new TextDecoder().decode(kubo.calls[1]?.bytes)) as Record<
      string,
      unknown
    >;
    expect(sanitizeMetadata(pinned)).toEqual(pinned);
    expect(Object.keys(pinned)).toEqual(
      ['description', 'image', 'website', 'x', 'telegram'].filter((k) => k in pinned),
    );
  });

  it('pins only the image key when no text field is sent, and treats empty fields as absent', async () => {
    const image = png();
    const res = await upload(appWith(), { image: file(image), website: '', x: '' });
    expect(res.status).toBe(201);
    expect(new TextDecoder().decode(kubo.calls[1]?.bytes)).toBe(
      JSON.stringify({ image: `ipfs://${fakeCid(image)}` }),
    );
  });

  it.each([
    ['JPEG', [0xff, 0xd8, 0xff, 0xe0]],
    ['GIF87a', ascii('GIF87a')],
    ['GIF89a', ascii('GIF89a')],
    ['WebP', [...ascii('RIFF'), 0x24, 0, 0, 0, ...ascii('WEBP')]],
  ])('accepts a %s image whatever its declared type and name', async (_, magic) => {
    const res = await upload(appWith(), {
      image: file(bytesOf(magic), 'notes.txt', 'text/plain'),
    });
    expect(res.status).toBe(201);
  });

  it('rejects an SVG renamed to .png as invalid_image', async () => {
    const svg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    const res = await upload(appWith(), { image: file(svg, 'logo.png', 'image/png') });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: {
        code: 'invalid_image',
        message:
          'The image is not a PNG, JPEG, GIF or WebP file; attach an image in one of those formats.',
      },
    });
    expect(kubo.calls).toHaveLength(0);
  });

  it.each([
    ['HTML', new TextEncoder().encode('<!doctype html><script>alert(1)</script>')],
    ['a polyglot with a leading space', new Uint8Array([0x20, ...PNG_MAGIC, 0, 0])],
    ['a truncated PNG signature', new Uint8Array(PNG_MAGIC.slice(0, 7))],
    ['RIFF that is not WebP', new Uint8Array([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WAVE')])],
    ['an empty file', new Uint8Array()],
  ])('rejects %s as invalid_image', async (_, bytes) => {
    const res = await upload(appWith(), { image: file(new Uint8Array(bytes)) });
    expect([res.status, errorCode(res.body)]).toEqual([400, 'invalid_image']);
    expect(kubo.calls).toHaveLength(0);
  });

  it('rejects a form without an image file as invalid_image', async () => {
    const missing = await upload(appWith(), { description: 'no image' });
    expect([missing.status, errorCode(missing.body)]).toEqual([400, 'invalid_image']);
    const text = await upload(appWith(), { image: 'not a file' });
    expect([text.status, errorCode(text.body)]).toEqual([400, 'invalid_image']);
  });

  it('accepts an image of exactly 2 MiB', async () => {
    const res = await upload(appWith(), { image: file(png(2 * MIB)) });
    expect(res.status).toBe(201);
    expect(kubo.calls[0]?.bytes.length).toBe(2_097_152);
  });

  it('rejects 2 MiB + 1 byte with 413', async () => {
    const res = await upload(appWith(), { image: file(png(2 * MIB + 1)) });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      error: {
        code: 'image_too_large',
        message: 'The image is larger than 2 MB; attach an image of at most 2 MB.',
      },
    });
    expect(kubo.calls).toHaveLength(0);
  });

  it('refuses a body far over the limit before buffering it, with or without Content-Length', async () => {
    const app = appWith();
    const declared = await app.request('/v1/metadata', {
      method: 'POST',
      body: 'x',
      headers: {
        ...from(),
        'Content-Type': 'multipart/form-data; boundary=b',
        'Content-Length': String(1024 * MIB),
      },
    });
    expect(declared.status).toBe(413);
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const chunked = await app.request('/v1/metadata', {
      method: 'POST',
      body: endless,
      headers: { ...from('203.0.113.8'), 'Content-Type': 'multipart/form-data; boundary=b' },
      duplex: 'half',
    } as RequestInit);
    expect(chunked.status).toBe(413);
    expect(((await chunked.json()) as Record<string, unknown>).error).toMatchObject({
      code: 'image_too_large',
    });
    expect(pulled).toBeLessThan(4 * MIB);
    expect(kubo.calls).toHaveLength(0);
  });

  it('rejects a telegram link on another host', async () => {
    const res = await upload(appWith(), {
      image: file(png()),
      telegram: 'https://t.me.evil.io/starkets',
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: {
        code: 'invalid_field',
        message:
          'telegram must be an https link on t.me or telegram.me; check the link and send it again.',
      },
    });
    expect(kubo.calls).toHaveLength(0);
  });

  it.each([
    ['x', 'https://t.me/starkets'],
    ['x', 'http://x.com/starkets'],
    ['website', 'http://example.com'],
    ['website', 'javascript:alert(1)'],
    ['website', 'https://192.168.1.1/'],
    ['website', 'https://user:pass@example.com/'],
    ['description', 'a'.repeat(241)],
    ['description', '\u{1F600}'.repeat(241)],
  ])('rejects %s %s as invalid_field', async (key, value) => {
    const res = await upload(appWith(), { image: file(png()), [key]: value });
    expect([res.status, errorCode(res.body)]).toEqual([400, 'invalid_field']);
    expect(kubo.calls).toHaveLength(0);
  });

  it('counts the description in code points: 240 emoji pass', async () => {
    const res = await upload(appWith(), {
      image: file(png()),
      description: '\u{1F600}'.repeat(240),
    });
    expect(res.status).toBe(201);
  });

  it('rejects unknown, repeated and file-valued text fields as invalid_field', async () => {
    for (const extra of [
      { name: 'Meme' },
      { description: file(png(), 'd.txt', 'text/plain') },
    ] as Record<string, string | File>[]) {
      const res = await upload(appWith(), { image: file(png()), ...extra });
      expect([res.status, errorCode(res.body)]).toEqual([400, 'invalid_field']);
    }
    const form = new FormData();
    form.append('image', file(png()));
    form.append('x', 'https://x.com/a');
    form.append('x', 'https://x.com/b');
    const repeated = await appWith().request('/v1/metadata', {
      method: 'POST',
      body: form,
      headers: from(),
    });
    expect(repeated.status).toBe(400);
    expect(kubo.calls).toHaveLength(0);
  });

  it('rejects a body that is not multipart/form-data as invalid_field', async () => {
    const app = appWith();
    for (const init of [
      { body: '{"image":"x"}', headers: { ...from(), 'Content-Type': 'application/json' } },
      {
        body: '--b\r\nbroken',
        headers: { ...from(), 'Content-Type': 'multipart/form-data; boundary=b' },
      },
    ]) {
      const res = await app.request('/v1/metadata', { method: 'POST', ...init });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Record<string, unknown>).error).toMatchObject({
        code: 'invalid_field',
      });
    }
  });

  it('answers 503 when IPFS_PIN_URL is unset', async () => {
    const config = parseApiConfig({ DATABASE_URL: 'postgres://localhost/starkets' });
    expect(config.pinning).toBeNull();
    const res = await upload(appWith({ pinner: pinnerFromConfig(config.pinning) }), {
      image: file(png()),
    });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: {
        code: 'pinning_unavailable',
        message:
          'Image uploads are turned off on this server; try again later or ask its operator to turn them on.',
      },
    });
  });

  it('answers 503 when the node times out', async () => {
    kubo.mode = 'hang';
    const app = appWith({ pinner: createKuboPinner({ url: kubo.url, timeoutMs: 200 }) });
    const started = Date.now();
    let res: Awaited<ReturnType<typeof upload>> | undefined;
    const logs = await captureLogs(async () => {
      res = await upload(app, { image: file(png()) });
    });
    expect(res?.status).toBe(503);
    expect(res?.body).toEqual({
      error: {
        code: 'pinning_unavailable',
        message: 'The IPFS node did not take the upload; try again in a few minutes.',
      },
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(logs.join('\n')).toContain('did not answer within 200 ms');
  });

  it('answers 503 when the node answers HTTP 500 or the pinner throws', async () => {
    kubo.mode = 'fail';
    await captureLogs(async () => {
      const res = await upload(appWith(), { image: file(png()) });
      expect([res.status, errorCode(res.body)]).toEqual([503, 'pinning_unavailable']);
    });
    const junk: Pinner = { pin: async () => Promise.reject(new Error('junk')) };
    await captureLogs(async () => {
      const res = await upload(appWith({ pinner: junk }), { image: file(png()) });
      expect([res.status, errorCode(res.body)]).toEqual([503, 'pinning_unavailable']);
    });
  });

  it.each([
    ['an answer without a valid CID', 'junk', 'the IPFS node answered without a valid CID'],
    ['an answer over 64 KiB', 'huge', 'the IPFS node answered more than 65536 bytes'],
    ['a redirect, never followed', 'redirect', 'the IPFS node could not be reached'],
  ] as const)('answers 503 for %s', async (_, mode, reason) => {
    const elsewhere = await fakeKubo();
    try {
      kubo.mode = mode;
      kubo.redirectTo = `${elsewhere.url}/api/v0/add?cid-version=1&pin=true`;
      const app = appWith({
        pinner: createKuboPinner({ url: kubo.url, authHeader: 'Bearer tok-1', timeoutMs: 2_000 }),
      });
      let res: Awaited<ReturnType<typeof upload>> | undefined;
      const logs = await captureLogs(async () => {
        res = await upload(app, { image: file(png()) });
      });
      expect([res?.status, errorCode(res?.body ?? {})]).toEqual([503, 'pinning_unavailable']);
      expect(logs.join('\n')).toContain(reason);
      expect(kubo.calls).toHaveLength(1);
      // The authorization header never followed the redirect anywhere.
      expect(elsewhere.calls).toHaveLength(0);
    } finally {
      await elsewhere.close();
    }
  });

  it('the 5th concurrent upload is refused while 4 hang on the fake node', async () => {
    kubo.mode = 'hang';
    const app = appWith({
      pinner: createKuboPinner({ url: kubo.url, timeoutMs: 1_000 }),
      maxInFlight: 4,
    });
    await captureLogs(async () => {
      const hanging = Promise.all(
        [0, 1, 2, 3].map((i) => upload(app, { image: file(png()) }, from(`198.51.100.${i}`))),
      );
      await vi.waitFor(() => expect(kubo.calls).toHaveLength(4));
      const fifth = streamed(10_000, 'end');
      const refused = await post(app, fifth.stream, {
        ...from('198.51.100.9'),
        'Content-Type': MULTIPART,
      });
      expect(refused.status).toBe(503);
      expect(refused.body).toEqual({
        error: {
          code: 'pinning_busy',
          message: 'Too many uploads are in progress on this server; try again in a few seconds.',
        },
      });
      expect(refused.headers.get('Retry-After')).toBe('5');
      // Refused before its body was read: at most the stream's own first pull happened.
      expect(fifth.pulls).toBeLessThanOrEqual(1);
      expect(kubo.calls).toHaveLength(4);
      for (const res of await hanging) {
        expect([res.status, errorCode(res.body)]).toEqual([503, 'pinning_unavailable']);
      }
    });
    // Every slot came back once the node timed out.
    kubo.mode = 'ok';
    const after = await Promise.all(
      [0, 1, 2, 3].map((i) => upload(app, { image: file(png()) }, from(`198.51.100.${20 + i}`))),
    );
    expect(after.map((r) => r.status)).toEqual([201, 201, 201, 201]);
  });

  it('releases the upload slot after every failure mode', async () => {
    const app = appWith({
      pinner: createKuboPinner({ url: kubo.url, timeoutMs: 200 }),
      maxInFlight: 1,
      bodyDeadlineMs: 300,
    });
    let n = 0;
    const next = () => from(`192.0.2.${++n}`);
    const succeeds = async () => {
      kubo.mode = 'ok';
      expect((await upload(app, { image: file(png()) }, next())).status).toBe(201);
    };
    const failures: [string, () => Promise<unknown>, number, string][] = [
      [
        'an invalid image',
        () => upload(app, { image: file(new Uint8Array([1])) }, next()),
        400,
        'invalid_image',
      ],
      [
        'a declared body over the cap',
        () =>
          post(app, 'x', {
            ...next(),
            'Content-Type': MULTIPART,
            'Content-Length': String(64 * MIB),
          }),
        413,
        'image_too_large',
      ],
      [
        'a streamed body over the cap',
        () => post(app, streamed(4096, 'end').stream, { ...next(), 'Content-Type': MULTIPART }),
        413,
        'image_too_large',
      ],
      [
        'a client that goes away mid-body',
        () => post(app, streamed(8, 'error').stream, { ...next(), 'Content-Type': MULTIPART }),
        400,
        'invalid_field',
      ],
      [
        'a client that stops sending',
        () => post(app, streamed(8, 'stall').stream, { ...next(), 'Content-Type': MULTIPART }),
        408,
        'upload_timeout',
      ],
      [
        'a node that fails',
        async () => {
          kubo.mode = 'fail';
          return upload(app, { image: file(png()) }, next());
        },
        503,
        'pinning_unavailable',
      ],
      [
        'a node that times out',
        async () => {
          kubo.mode = 'hang';
          return upload(app, { image: file(png()) }, next());
        },
        503,
        'pinning_unavailable',
      ],
    ];
    await captureLogs(async () => {
      for (const [, fail, status, code] of failures) {
        const res = (await fail()) as { status: number; body: Record<string, unknown> };
        expect([res.status, errorCode(res.body)]).toEqual([status, code]);
        await succeeds();
      }
    });
  });

  it('the 11th upload in an hour from one IP gets 429', async () => {
    const clock = { ms: NOW * 1000 };
    const app = appWith({ clock });
    // Failed attempts count as well as pins: a client cannot probe for free.
    const bad = await upload(app, { image: file(new Uint8Array([1, 2, 3])) });
    expect(bad.status).toBe(400);
    for (let i = 1; i < 10; i++) {
      clock.ms += 60_000;
      expect((await upload(app, { image: file(png(64 + i)) })).status).toBe(201);
    }
    clock.ms += 60_000;
    const limited = await upload(app, { image: file(png()) });
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({
      error: {
        code: 'rate_limited',
        message:
          'This IP address has made 10 upload attempts, failed ones included, in the past hour; try again in 50 minutes.',
      },
    });
    expect(limited.headers.get('Retry-After')).toBe(String(50 * 60));
    expect(kubo.calls).toHaveLength(18);

    // Another address has its own allowance.
    expect((await upload(app, { image: file(png()) }, from('198.51.100.20'))).status).toBe(201);
    // The window slides: an hour after the first attempt, one more upload fits.
    clock.ms = NOW * 1000 + 3600_000;
    expect((await upload(app, { image: file(png()) })).status).toBe(201);
    expect((await upload(app, { image: file(png()) })).status).toBe(429);
  });

  it('counts an IPv6 client by its /64, however the address is spelled', async () => {
    const app = appWith();
    for (let i = 0; i < 10; i++) {
      const ip = `2001:db8:aa:bb:${i}::${i + 1}`;
      expect((await upload(app, { image: file(png()) }, from(ip))).status).toBe(201);
    }
    const res = await upload(app, { image: file(png()) }, from('2001:0DB8:00AA:00BB:ffff::1'));
    expect(res.status).toBe(429);
  });

  it('keys by the socket address when CF-Connecting-IP is not trusted', async () => {
    const app = appWith({ trust: false });
    const socket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
    for (let i = 0; i < 10; i++) {
      // A client picking a new CF-Connecting-IP each time gains nothing.
      const res = await upload(
        app,
        { image: file(png()) },
        { 'CF-Connecting-IP': `198.51.100.${i}` },
        socket('::ffff:192.0.2.1'),
      );
      expect(res.status).toBe(201);
    }
    const res = await upload(
      app,
      { image: file(png()) },
      { 'CF-Connecting-IP': '198.51.100.99' },
      socket('192.0.2.1'),
    );
    expect(res.status).toBe(429);
  });

  it('a sanctioned region gets 451', async () => {
    const app = appWith();
    for (let i = 0; i < 11; i++) {
      const res = await upload(app, { image: file(png()) }, from(IP, 'IR'));
      expect(res.status).toBe(451);
      expect(res.body).toEqual({
        error: { code: 'region_unavailable', message: 'Starkets is not available in your region.' },
      });
    }
    expect(kubo.calls).toHaveLength(0);
    // Refused at the edge, so none of those counted against the address.
    expect((await upload(app, { image: file(png()) })).status).toBe(201);
  });

  it('the node URL with credentials never appears in logs', async () => {
    const secret = 'pin-pass-7c1e';
    const token = 'tok-9f2b8d';
    const withUserinfo = `http://pinuser:${secret}@127.0.0.1:${kubo.port}/`;
    const config = parseApiConfig({
      DATABASE_URL: 'postgres://localhost/starkets',
      IPFS_PIN_URL: withUserinfo,
      IPFS_PIN_TIMEOUT_MS: '1000',
    });
    const closed = await fakeKubo();
    await closed.close();
    const logs = await captureLogs(async () => {
      // Credentials in the URL ride as Basic auth, never in the request line.
      kubo.mode = 'fail';
      const failed = await upload(appWith({ pinner: pinnerFromConfig(config.pinning) }), {
        image: file(png()),
      });
      expect(failed.status).toBe(503);
      expect(kubo.calls[0]?.authorization).toBe(
        `Basic ${Buffer.from(`pinuser:${secret}`).toString('base64')}`,
      );
      // An explicit authorization header, against a node that hangs.
      kubo.mode = 'hang';
      const bearer = createKuboPinner({
        url: withUserinfo.replace(`pinuser:${secret}@`, ''),
        authHeader: `Bearer ${token}`,
        timeoutMs: 200,
      });
      expect((await upload(appWith({ pinner: bearer }), { image: file(png()) })).status).toBe(503);
      expect(kubo.calls[1]?.authorization).toBe(`Bearer ${token}`);
      // A node that refuses the connection.
      const refused = createKuboPinner({
        url: `http://pinuser:${secret}@127.0.0.1:${closed.port}`,
        timeoutMs: 1000,
      });
      expect((await upload(appWith({ pinner: refused }), { image: file(png()) })).status).toBe(503);
    });
    expect(logs.length).toBeGreaterThanOrEqual(3);
    const text = logs.join('\n');
    for (const leak of [
      secret,
      token,
      'pinuser',
      Buffer.from(`pinuser:${secret}`).toString('base64'),
      `127.0.0.1:${kubo.port}`,
    ]) {
      expect([leak, text.includes(leak)]).toEqual([leak, false]);
    }
  });
});
