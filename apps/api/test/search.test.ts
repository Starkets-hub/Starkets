import { hourStart } from '@starkets/db/queries';
import { describe, expect, it } from 'vitest';
import {
  addCandle,
  addReferencePool,
  addSwap,
  addToken,
  appFor,
  felt,
  freshDb,
  get,
  HOUR,
  meme,
  moderate,
  NOW,
  STOCK,
  usd,
} from './support.ts';

const PEPE = meme(1);
const PEPE_CLASSIC = meme(2);
const PEPE_WORLD = meme(3);
const DOG = meme(4);

interface Item {
  token: string;
}
const tokensOf = (body: { data?: unknown }) => (body.data as Item[]).map((i) => i.token);

describe('GET /v1/search', () => {
  it('search finds a token by full address in upper-case spelling', async () => {
    const db = await freshDb();
    await addToken(db, { address: PEPE, name: 'Pepe', symbol: 'PEPE' });
    await addToken(db, { address: DOG, name: 'Dog', symbol: 'DOG' });
    const app = appFor(db);
    const { status, body } = await get(app, `/v1/search?q=0x${PEPE.slice(2).toUpperCase()}`);
    expect(status).toBe(200);
    expect(tokensOf(body)).toEqual([PEPE]);
    expect(body.data).toEqual([expect.objectContaining({ token: PEPE, symbol: 'PEPE' })]);
    expect(body.meta).toMatchObject({ network: 'sepolia', indexed_block: 1000 });
    expect(body.exact_symbol).toBe(false);
  });

  it('search ranks the exact symbol before name prefixes', async () => {
    const db = await freshDb();
    await addToken(db, { address: PEPE, name: 'Frog', symbol: 'PEPE' });
    await addToken(db, { address: PEPE_CLASSIC, name: 'Pepe Classic', symbol: 'PEPEC' });
    await addToken(db, { address: PEPE_WORLD, name: 'pepe world', symbol: 'PW' });
    await addToken(db, { address: DOG, name: 'Dog', symbol: 'DOG' });
    // Name prefix matches rank by 24 h volume; the exact symbol outranks them with none.
    await addSwap(db, { token: PEPE_CLASSIC, ts: NOW - 60, volumeUsdRay: usd('500') });
    await addSwap(db, { token: PEPE_WORLD, ts: NOW - 60, volumeUsdRay: usd('900') });
    const app = appFor(db);
    const { status, body } = await get(app, '/v1/search?q=pepe');
    expect(status).toBe(200);
    expect(tokensOf(body)).toEqual([PEPE, PEPE_WORLD, PEPE_CLASSIC]);
    expect(body.exact_symbol).toBe(true);
    // A symbol matches whole, never by prefix.
    expect(tokensOf((await get(app, '/v1/search?q=PEP')).body)).toEqual([PEPE_WORLD, PEPE_CLASSIC]);
    expect((await get(app, '/v1/search?q=pepe&limit=2')).body.data).toHaveLength(2);
  });

  it('ranks name matches by 24 h volume, closed hours and market pools only', async () => {
    const db = await freshDb();
    await addToken(db, { address: PEPE_CLASSIC, name: 'Pepe Classic', symbol: 'PEPEC' });
    await addToken(db, { address: PEPE_WORLD, name: 'Pepe World', symbol: 'PW' });
    await addToken(db, { address: DOG, name: 'Pepe Dog', symbol: 'PDOG' });
    await addSwap(db, { token: PEPE_WORLD, ts: NOW - 60, volumeUsdRay: usd('900') });
    // A closed hour inside the window counts; one before it does not.
    await addCandle(db, {
      token: PEPE_CLASSIC,
      bucketStart: hourStart(NOW) - 2 * HOUR,
      close: usd('1'),
      volume: usd('1000'),
    });
    await addCandle(db, {
      token: DOG,
      bucketStart: hourStart(NOW) - 24 * HOUR,
      close: usd('1'),
      volume: usd('5000'),
    });
    // A reference pool swap is no market trade.
    await addReferencePool(db, felt(0x5eed), DOG);
    await addSwap(db, { token: DOG, pool: felt(0x5eed), ts: NOW - 60, volumeUsdRay: usd('5000') });
    const { body } = await get(appFor(db), '/v1/search?q=pepe');
    expect(tokensOf(body)).toEqual([PEPE_CLASSIC, PEPE_WORLD, DOG]);
  });

  it('a one-character q matches an exact symbol but not name prefixes', async () => {
    const db = await freshDb();
    await addToken(db, { address: PEPE, name: 'Zed', symbol: 'A' });
    await addToken(db, { address: DOG, name: 'Apple Dog', symbol: 'ADOG' });
    const app = appFor(db);
    const one = await get(app, '/v1/search?q=a');
    expect(tokensOf(one.body)).toEqual([PEPE]);
    expect(one.body.exact_symbol).toBe(true);
    expect(tokensOf((await get(app, '/v1/search?q=ap')).body)).toEqual([DOG]);
    // One character beyond the Basic Multilingual Plane is still one character.
    expect((await get(app, `/v1/search?q=${encodeURIComponent('\u{1F438}')}`)).body.data).toEqual(
      [],
    );
  });

  it('ranks at most 200 name matches, the first by lowercase name', async () => {
    const db = await freshDb();
    const names = Array.from({ length: 201 }, (_, i) => `Cap ${String(i).padStart(3, '0')}`);
    for (const [i, name] of names.entries()) {
      await addToken(db, { address: meme(100 + i), name, symbol: `C${i}` });
    }
    // The 201st name by order holds all the volume, yet never becomes a candidate; an exact
    // symbol is never cut by the bound.
    await addSwap(db, { token: meme(300), ts: NOW - 60, volumeUsdRay: usd('1000') });
    await addToken(db, { address: PEPE, name: 'Zed', symbol: 'CAP' });
    const { body } = await get(appFor(db), '/v1/search?q=cap&limit=20');
    expect(tokensOf(body)).toEqual([PEPE, ...names.slice(0, 19).map((_, i) => meme(100 + i))]);
  });

  it('treats LIKE wildcards in q as plain characters', async () => {
    const db = await freshDb();
    await addToken(db, { address: PEPE, name: 'Pepe', symbol: 'PEPE' });
    await addToken(db, { address: PEPE_CLASSIC, name: '50% off', symbol: 'HALF' });
    const app = appFor(db);
    for (const q of ['%25', '_epe', 'p%25', '%5C']) {
      expect(tokensOf((await get(app, `/v1/search?q=${q}`)).body), q).toEqual([]);
    }
    expect(tokensOf((await get(app, '/v1/search?q=50%25')).body)).toEqual([PEPE_CLASSIC]);
  });

  it('search excludes hidden tokens but reports exact_symbol for them as false', async () => {
    const db = await freshDb();
    await addToken(db, { address: PEPE, name: 'Hidden Frog', symbol: 'HIDE' });
    await moderate(db, PEPE, 'hidden');
    await addToken(db, { address: DOG, name: 'Dog', symbol: 'DOG' });
    await moderate(db, DOG, 'flagged');
    const app = appFor(db);
    const hidden = await get(app, '/v1/search?q=hide');
    expect(hidden.status).toBe(200);
    expect(hidden.body.data).toEqual([]);
    expect(hidden.body.exact_symbol).toBe(false);
    expect((await get(app, `/v1/search?q=${PEPE}`)).body.data).toEqual([]);
    // A flagged token is listed, with its status.
    const flagged = await get(app, '/v1/search?q=dog');
    expect(flagged.body.data).toEqual([expect.objectContaining({ token: DOG, status: 'flagged' })]);
    expect(flagged.body.exact_symbol).toBe(true);
  });

  it('search excludes stock-paired tokens for a restricted region', async () => {
    const db = await freshDb();
    await addToken(db, { address: PEPE, quote: STOCK, name: 'Apple Frog', symbol: 'AFROG' });
    await addToken(db, { address: DOG, name: 'Apple Dog', symbol: 'ADOG' });
    const app = appFor(db);
    const open = await get(app, '/v1/search?q=apple');
    expect(tokensOf(open.body).sort()).toEqual([PEPE, DOG].sort());
    for (const headers of [{ 'CF-IPCountry': 'US' }, {}]) {
      const closed = await get(app, '/v1/search?q=apple', headers);
      expect(closed.status).toBe(200);
      expect(tokensOf(closed.body)).toEqual([DOG]);
      expect(closed.headers.get('Vary')).toContain('CF-IPCountry');
      // The ticker warning of the launch form ignores the region, and says nothing more.
      const exact = await get(app, '/v1/search?q=afrog', headers);
      expect(exact.body.data).toEqual([]);
      expect(exact.body.exact_symbol).toBe(true);
    }
  });

  it('search rejects q longer than 64 chars with 400', async () => {
    const app = appFor(await freshDb());
    const long = await get(app, `/v1/search?q=${'a'.repeat(65)}`);
    expect(long.status).toBe(400);
    expect(long.body).toEqual({
      error: {
        code: 'invalid_parameter',
        message: expect.stringMatching(/^q must .+; send a shorter search text\.$/),
      },
    });
    // Missing or blank: the fix is to send something, not something shorter.
    for (const path of ['/v1/search', '/v1/search?q=', '/v1/search?q=%20%20']) {
      const { status, body } = await get(app, path);
      expect(status, path).toBe(400);
      expect(body, path).toEqual({
        error: {
          code: 'invalid_parameter',
          message: 'q must hold 1 to 64 characters after trimming; send a search text.',
        },
      });
    }
    const max = await get(app, `/v1/search?q=${'a'.repeat(64)}`);
    expect(max.status).toBe(200);
    expect(max.body.data).toEqual([]);
  });
});
