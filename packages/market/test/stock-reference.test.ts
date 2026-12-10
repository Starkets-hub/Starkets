/**
 * The Pyth Hermes reference price of a stock. Hermes is always stubbed: no test touches the
 * network.
 */
import { fromDecimalString, RAY, type StockAsset } from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import {
  type FetchFn,
  HERMES_TIMEOUT_MS,
  StockReferenceCache,
  stockReference,
} from '../src/stock-reference.ts';

const FEED = '49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688';
const URL = `https://hermes.pyth.network/v2/updates/price/latest?ids[]=${FEED}&parsed=true`;
const PUBLISH_TIME = 1_796_745_600;

const stockWith = (referenceMultiplier: string): StockAsset => ({
  address: `0x06${'cd'.repeat(31)}`,
  symbol: 'AAPLon',
  decimals: 18,
  kind: 'stock',
  usd: { source: 'fixed', priceRay: RAY },
  ticker: 'AAPL',
  issuerName: 'Ondo Global Markets',
  entryPool: {
    token0: `0x05${'00'.repeat(31)}`,
    token1: `0x06${'cd'.repeat(31)}`,
    fee: 0n,
    tickSpacing: 1000n,
    extension: '0x0',
  },
  pythFeedId: FEED,
  referenceMultiplier,
  fullName: 'Apple (Ondo Tokenized)',
});
const AAPL = stockWith('1');

/** Hermes' answer for one feed, as `/v2/updates/price/latest?parsed=true` serves it. */
const hermesBody = (price: string, expo: number, id = FEED) => ({
  binary: { encoding: 'hex', data: ['504e4155'] },
  parsed: [
    {
      id,
      price: { price, conf: '1234', expo, publish_time: PUBLISH_TIME },
      ema_price: { price, conf: '1300', expo, publish_time: PUBLISH_TIME },
      metadata: {
        slot: 1,
        proof_available_time: PUBLISH_TIME,
        prev_publish_time: PUBLISH_TIME - 1,
      },
    },
  ],
});

/** A stub Hermes that records each request and answers with `reply`. */
function hermes(reply: () => Response | Promise<Response>) {
  const urls: string[] = [];
  const fetchFn: FetchFn = async (url) => {
    urls.push(url);
    return reply();
  };
  return { fetchFn, urls };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const fresh = () => new StockReferenceCache(() => 0);

describe('stockReference', () => {
  it('scales the Pyth price by its exponent and the multiplier, exactly', async () => {
    const { fetchFn, urls } = hermes(() => json(hermesBody('12345', -2)));
    expect(await stockReference(AAPL, fetchFn, fresh())).toEqual({
      priceRay: fromDecimalString('123.45', RAY),
      publishTime: PUBLISH_TIME,
    });
    expect(urls).toEqual([URL]);
  });

  it('keeps every digit of a huge price with a negative exponent', async () => {
    // The largest int64 Pyth can publish, with 8 fractional digits.
    const { fetchFn } = hermes(() => json(hermesBody('9223372036854775807', -8)));
    expect((await stockReference(AAPL, fetchFn, fresh()))?.priceRay).toBe(
      fromDecimalString('92233720368.54775807', RAY),
    );
  });

  it('applies a positive exponent', async () => {
    const { fetchFn } = hermes(() => json(hermesBody('5', 3)));
    expect((await stockReference(AAPL, fetchFn, fresh()))?.priceRay).toBe(5000n * RAY);
  });

  it('applies a decimal multiplier', async () => {
    const { fetchFn } = hermes(() => json(hermesBody('12345', -2)));
    expect((await stockReference(stockWith('0.5'), fetchFn, fresh()))?.priceRay).toBe(
      fromDecimalString('61.725', RAY),
    );
    expect((await stockReference(stockWith('10'), fetchFn, fresh()))?.priceRay).toBe(
      fromDecimalString('1234.5', RAY),
    );
  });

  it('answers null when Hermes fails', async () => {
    expect(await stockReference(AAPL, hermes(() => json({}, 500)).fetchFn, fresh())).toBeNull();
    const down: FetchFn = async () => {
      throw new TypeError('fetch failed');
    };
    expect(await stockReference(AAPL, down, fresh())).toBeNull();
  });

  it.each([
    ['a body that is not JSON', () => new Response('<html>oops</html>', { status: 200 })],
    ['no parsed prices', () => json({ binary: {}, parsed: [] })],
    ['another feed', () => json(hermesBody('12345', -2, 'ab'.repeat(32)))],
    ['a fractional price', () => json(hermesBody('123.45', 0))],
    ['a price in exponent notation', () => json(hermesBody('1e5', 0))],
    ['a zero price', () => json(hermesBody('0', -2))],
    ['a negative price', () => json(hermesBody('-12345', -2))],
    ['a fractional exponent', () => json(hermesBody('12345', -2.5))],
    ['an absurd exponent', () => json(hermesBody('12345', -1_000_000_000))],
    [
      'no publish time',
      () => {
        const body = hermesBody('12345', -2);
        const { publish_time: _, ...price } = body.parsed[0]?.price ?? {};
        return json({ parsed: [{ id: FEED, price }] });
      },
    ],
  ])('answers null for %s', async (_, reply) => {
    expect(await stockReference(AAPL, hermes(reply).fetchFn, fresh())).toBeNull();
  });

  it('answers null for a multiplier that is not a decimal', async () => {
    const { fetchFn } = hermes(() => json(hermesBody('12345', -2)));
    expect(await stockReference(stockWith('1e3'), fetchFn, fresh())).toBeNull();
  });

  it('matches a feed id configured with 0x or in upper case', async () => {
    for (const pythFeedId of [`0x${FEED}`, FEED.toUpperCase(), `0X${FEED.toUpperCase()}`]) {
      const { fetchFn, urls } = hermes(() => json(hermesBody('12345', -2)));
      expect((await stockReference({ ...AAPL, pythFeedId }, fetchFn, fresh()))?.priceRay).toBe(
        fromDecimalString('123.45', RAY),
      );
      expect(urls).toEqual([URL]);
    }
  });

  it('matches an entry whose id Hermes prefixes with 0x', async () => {
    const { fetchFn } = hermes(() => json(hermesBody('12345', -2, `0x${FEED}`)));
    expect((await stockReference(AAPL, fetchFn, fresh()))?.priceRay).toBe(
      fromDecimalString('123.45', RAY),
    );
  });

  it('answers null without asking Hermes for a feed id that is not 32 bytes of hex', async () => {
    const { fetchFn, urls } = hermes(() => json(hermesBody('12345', -2)));
    expect(await stockReference({ ...AAPL, pythFeedId: 'aapl' }, fetchFn, fresh())).toBeNull();
    expect(urls).toEqual([]);
  });

  it.each(['0', '-1', '0.000'])('answers null for the multiplier %s', async (multiplier) => {
    const { fetchFn } = hermes(() => json(hermesBody('12345', -2)));
    expect(await stockReference(stockWith(multiplier), fetchFn, fresh())).toBeNull();
  });

  it('serves a cached answer for 15 s, then the last one while it asks Hermes again', async () => {
    let now = 1_000_000;
    const cache = new StockReferenceCache(() => now);
    let price = '12345';
    const { fetchFn, urls } = hermes(() => json(hermesBody(price, -2)));

    const first = await stockReference(AAPL, fetchFn, cache);
    price = '20000';
    now += 14_999;
    expect(await stockReference(AAPL, fetchFn, cache)).toEqual(first);
    expect(urls).toHaveLength(1);

    // Expired: the caller gets the last answer at once and the refresh runs behind it.
    now += 1;
    expect(await stockReference(AAPL, fetchFn, cache)).toEqual(first);
    expect(urls).toHaveLength(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect((await stockReference(AAPL, fetchFn, cache))?.priceRay).toBe(200n * RAY);
    expect(urls).toHaveLength(2);
  });

  it('never makes a caller wait on a refresh, and keeps the last answer when it fails', async () => {
    let now = 0;
    const cache = new StockReferenceCache(() => now);
    let reply: () => Promise<Response> = async () => json(hermesBody('12345', -2));
    const fetchFn: FetchFn = () => reply();
    const first = await stockReference(AAPL, fetchFn, cache);
    expect(first?.priceRay).toBe(fromDecimalString('123.45', RAY));

    now += 15_000;
    // A refresh that never settles.
    reply = () => new Promise<Response>(() => {});
    expect(await stockReference(AAPL, fetchFn, cache)).toEqual(first);

    now += 15_000;
    reply = async () => json({}, 500);
    expect(await stockReference(AAPL, fetchFn, cache)).toEqual(first);
  });

  it('waits for the first answer, and caches a failure for 15 s when there is none', async () => {
    let now = 0;
    const cache = new StockReferenceCache(() => now);
    let ok = false;
    const { fetchFn, urls } = hermes(() => (ok ? json(hermesBody('1', 0)) : json({}, 503)));
    expect(await stockReference(AAPL, fetchFn, cache)).toBeNull();
    ok = true;
    now += 14_999;
    expect(await stockReference(AAPL, fetchFn, cache)).toBeNull();
    expect(urls).toHaveLength(1);
    now += 1;
    expect((await stockReference(AAPL, fetchFn, cache))?.priceRay).toBe(RAY);
    expect(urls).toHaveLength(2);
  });

  it('gives up on a Hermes that does not answer within 1.5 s', async () => {
    expect(HERMES_TIMEOUT_MS).toBe(1_500);
    const hung: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    const started = Date.now();
    expect(await stockReference(AAPL, hung, fresh())).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('shares one request among concurrent callers', async () => {
    const { fetchFn, urls } = hermes(() => json(hermesBody('12345', -2)));
    const cache = fresh();
    const answers = await Promise.all([1, 2, 3].map(() => stockReference(AAPL, fetchFn, cache)));
    expect(new Set(answers.map((a) => a?.priceRay))).toEqual(
      new Set([fromDecimalString('123.45', RAY)]),
    );
    expect(urls).toHaveLength(1);
  });

  it('keeps feeds apart in the cache', async () => {
    const other = { ...AAPL, pythFeedId: 'ab'.repeat(32) };
    const { fetchFn, urls } = hermes(() => json(hermesBody('1', 0, 'ab'.repeat(32))));
    const cache = fresh();
    await stockReference(AAPL, fetchFn, cache);
    expect((await stockReference(other, fetchFn, cache))?.priceRay).toBe(RAY);
    expect(urls).toHaveLength(2);
  });
});
