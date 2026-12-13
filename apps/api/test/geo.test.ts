/**
 * The geoblocking edge (spec 7). Sanctioned countries get 451 on every route but `GET /v1/geo`;
 * countries where stock-paired markets are restricted, and visitors whose country is unknown,
 * get 451 on stocks and stock-paired tokens and lists without stock-paired markets. Every
 * answer depends on the region, so none may be cached across visitors.
 */
import { NETWORK_CONFIGS, resolveNetwork } from '@starkets/chain';
import { createTestDb, feeCollections, pointsLedger } from '@starkets/db';
import { describe, expect, it, vi } from 'vitest';
import { parseGeoPolicy } from '../src/config.ts';
import { geoTier } from '../src/geo.ts';
import { buildOpenApiDocument } from '../src/openapi.ts';
import {
  addBalance,
  addQuoteConfig,
  addSwap,
  addToken,
  appFor,
  felt,
  freshDb,
  get,
  meme,
  moderate,
  NOW,
  STOCK,
  TRUSTED_GEO,
  USDC,
  usd,
} from './support.ts';

const REGION_UNAVAILABLE = {
  error: { code: 'region_unavailable', message: 'Starkets is not available in your region.' },
};
const STOCKS_UNAVAILABLE = {
  error: {
    code: 'stocks_unavailable',
    message: 'Stock-paired markets are not available in your region.',
  },
};

const CRYPTO = meme(1);
const PAIRED = meme(2);
const UNKNOWN_TOKEN = meme(99);
const ME = felt(0x5e1f);

const from = (country: string) => ({ 'CF-IPCountry': country });
const NO_HEADER = {};

/** A crypto-paired and a stock-paired launch, both created by, held by and owing fees to ME. */
async function seeded() {
  const db = await freshDb();
  for (const [token, quote, launchedAt] of [
    [CRYPTO, USDC, NOW - 100],
    [PAIRED, STOCK, NOW - 50],
  ] as const) {
    await addToken(db, { address: token, quote, launchedAt, creator: ME, payoutWallet: ME });
    await addBalance(db, token, ME, 10n ** 18n);
    await db.insert(feeCollections).values({
      txHash: felt(BigInt(token) & 0xffffn),
      eventIndex: 0,
      txIndex: 0,
      blockNumber: 960,
      ts: NOW - 60,
      token,
      creatorMeme: 10n ** 18n,
      burnMeme: 0n,
      creatorQuote: 1n,
      creatorBuybackQuote: 0n,
      protocolQuote: 0n,
    });
  }
  await db.insert(pointsLedger).values({
    account: ME,
    kind: 'lp',
    epochStart: NOW - 3600,
    ref: '1',
    amountMicro: 5n,
  });
  return db;
}

interface Item {
  token: string;
}
const tokensOf = (body: { data?: unknown }) => (body.data as Item[]).map((i) => i.token);
const nextCursor = (body: Record<string, unknown>) =>
  (body.meta as { next_cursor: string | null }).next_cursor;

/** Every documented GET path, its parameters filled in. */
function documentedPaths(token: string): string[] {
  return Object.keys(buildOpenApiDocument().paths ?? {}).map((p) =>
    p.replace('{address}', token).replace('{account}', ME).replace('{ticker}', 'AAPL'),
  );
}

/** Every route a stock-paired token has. */
const tokenPaths = (token: string) =>
  ['', '/trades', '/holders', '/ohlc', '/earnings'].map((s) => `/v1/tokens/${token}${s}`);

describe('geoTier', () => {
  const tier = (headers: Record<string, string>, policy = TRUSTED_GEO) =>
    geoTier(new Headers(headers), policy);

  it('opens everything in an unlisted country, stocks nowhere a list names', () => {
    expect(tier(from('SG'))).toEqual({ country: 'SG', site: true, stocks: true });
    expect(tier(from('US'))).toEqual({ country: 'US', site: true, stocks: false });
    expect(tier(from('DE'))).toEqual({ country: 'DE', site: true, stocks: false });
    expect(tier(from('IR'))).toEqual({ country: 'IR', site: false, stocks: false });
  });

  it('fails closed for stocks and open for the site when the country is unknown', () => {
    const unknown = { country: null, site: true, stocks: false };
    expect(tier(NO_HEADER)).toEqual(unknown);
    for (const value of ['XX', 'T1', 'xx', 't1', '', ' ', 'USA', 'U', 'U1', 'S G', 'US, SG']) {
      expect([value, tier(from(value))]).toEqual([value, unknown]);
    }
  });

  it('trims and uppercases the header value', () => {
    expect(tier(from(' us '))).toEqual({ country: 'US', site: true, stocks: false });
    expect(tier(from('sg'))).toEqual({ country: 'SG', site: true, stocks: true });
    expect(tier(from('\tir'))).toEqual({ country: 'IR', site: false, stocks: false });
  });

  it('ignores the header unless TRUST_CF_HEADER is true', () => {
    const untrusted = parseGeoPolicy({});
    for (const country of ['SG', 'IR', 'US']) {
      expect(tier(from(country), untrusted)).toEqual({ country: null, site: true, stocks: false });
    }
  });
});

describe('GET /v1/geo', () => {
  it('answers the country and both tiers, from anywhere, without reading the database', async () => {
    // A closed database: the notice must show even when nothing else answers.
    const db = await createTestDb();
    await db.close();
    const app = appFor(db);
    for (const [headers, data] of [
      [from('SG'), { country: 'SG', site_allowed: true, stocks_allowed: true }],
      [from('US'), { country: 'US', site_allowed: true, stocks_allowed: false }],
      [from('DE'), { country: 'DE', site_allowed: true, stocks_allowed: false }],
      [from('IR'), { country: 'IR', site_allowed: false, stocks_allowed: false }],
      [from('XX'), { country: null, site_allowed: true, stocks_allowed: false }],
      [NO_HEADER, { country: null, site_allowed: true, stocks_allowed: false }],
    ] as const) {
      const { status, body } = await get(app, '/v1/geo', headers);
      expect({ headers, status, body }).toEqual({ headers, status: 200, body: { data } });
    }
  });
});

describe('site tier', () => {
  it('answers 451 to a sanctioned country on every route but GET /v1/geo', async () => {
    const app = appFor(await seeded());
    const paths = [
      ...documentedPaths(PAIRED),
      ...documentedPaths(CRYPTO),
      `/v1/tokens/${UNKNOWN_TOKEN}`,
      '/v1/nothing-here',
      '/v1/geo/',
      '/v1/markets?filter=hot',
      '/v1/tokens/not-an-address',
    ];
    expect(paths).toContain('/v1/health');
    for (const path of paths.filter((p) => p !== '/v1/geo')) {
      for (const country of ['IR', 'cu', ' KP', 'SY']) {
        const { status, body } = await get(app, path, from(country));
        expect({ path, country, status, body }).toEqual({
          path,
          country,
          status: 451,
          body: REGION_UNAVAILABLE,
        });
      }
    }
    const post = await app.request('/v1/geo', { method: 'POST', headers: from('IR') });
    expect(post.status).toBe(451);
    expect(await post.json()).toEqual(REGION_UNAVAILABLE);
    expect((await get(app, '/v1/geo', from('IR'))).status).toBe(200);
  });

  it('exempts only GET of the exact geo path, whatever the method or spelling', async () => {
    const app = appFor(await seeded());
    const cases: [string, string][] = [
      ['HEAD', '/v1/geo'],
      ['HEAD', '/v1/markets'],
      ['OPTIONS', '/v1/geo'],
      ['OPTIONS', '/v1/markets'],
      ['GET', '/v1//geo'],
      ['GET', '/V1/GEO'],
      ['GET', '/v1/geox'],
      ['GET', '/v1/geo/x'],
    ];
    for (const [method, path] of cases) {
      const res = await app.request(path, { method, headers: from('IR') });
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 451 });
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    // A percent-encoded spelling is the same path, to the edge and to the router alike.
    const encoded = await get(app, '/v1/%67eo', from('IR'));
    expect({ status: encoded.status, body: encoded.body }).toEqual({
      status: 200,
      body: { data: { country: 'IR', site_allowed: false, stocks_allowed: false } },
    });
    const encodedRoute = await get(app, '/v1/%6Darkets', from('IR'));
    expect({ status: encodedRoute.status, body: encodedRoute.body }).toEqual({
      status: 451,
      body: REGION_UNAVAILABLE,
    });
  });
});

describe('stock tier', () => {
  for (const [label, headers, policy] of [
    ['the US', from('US'), TRUSTED_GEO],
    ['Germany', from('DE'), TRUSTED_GEO],
    ['an unknown country (no header)', NO_HEADER, TRUSTED_GEO],
    ['a forged header the API does not trust', from('SG'), parseGeoPolicy({})],
  ] as const) {
    it(`closes stocks and stock-paired markets to ${label}, keeping crypto ones`, async () => {
      const app = appFor(await seeded(), { geo: policy });
      const markets = await get(app, '/v1/markets', headers);
      expect(markets.status).toBe(200);
      expect(tokensOf(markets.body)).toEqual([CRYPTO]);
      for (const path of [
        '/v1/markets?pair=stocks',
        '/v1/markets?filter=stock',
        '/v1/markets?filter=new&pair=stocks',
        '/v1/markets?filter=top&pair=stocks',
      ]) {
        const { status, body } = await get(app, path, headers);
        expect({ path, status, data: body.data, next: nextCursor(body) }).toEqual({
          path,
          status: 200,
          data: [],
          next: null,
        });
      }
      for (const path of [
        ...tokenPaths(PAIRED),
        '/v1/stocks',
        '/v1/stocks/AAPL/lp-leaderboard',
        '/v1/stocks/MSFT/lp-leaderboard',
        // The stock tier is decided once the route matches, before its parameters are checked.
        '/v1/stocks/not-a-ticker!/lp-leaderboard',
      ]) {
        const { status, body } = await get(app, path, headers);
        expect({ path, status, body }).toEqual({ path, status: 451, body: STOCKS_UNAVAILABLE });
      }
      // A token is looked up only once its request is valid: a malformed one stays a 400,
      // which says nothing of the token.
      const malformed = await get(app, `/v1/tokens/${PAIRED}/ohlc?interval=1y`, headers);
      expect(malformed.status).toBe(400);
      for (const path of [
        ...tokenPaths(CRYPTO),
        '/v1/health',
        '/v1/points/leaderboard',
        `/v1/points/${ME}`,
      ]) {
        expect([path, (await get(app, path, headers)).status]).toEqual([path, 200]);
      }
    });
  }

  it('closes a stock-paired token whatever the spelling of its address', async () => {
    const app = appFor(await seeded());
    const digits = PAIRED.slice(2);
    for (const spelling of [
      `0x${digits.toUpperCase()}`,
      `0x${BigInt(PAIRED).toString(16)}`,
      `0x${BigInt(PAIRED).toString(16).toUpperCase()}`,
      `0x${BigInt(PAIRED).toString(16).replace('ff', 'Ff')}`,
    ]) {
      expect(spelling).not.toBe(PAIRED);
      for (const path of tokenPaths(spelling)) {
        const { status, body } = await get(app, path, from('US'));
        expect({ path, status, body }).toEqual({ path, status: 451, body: STOCKS_UNAVAILABLE });
      }
    }
  });

  it('keeps 404 for an unknown token and an unknown route', async () => {
    const app = appFor(await seeded());
    const token = await get(app, `/v1/tokens/${UNKNOWN_TOKEN}`, from('US'));
    expect(token.status).toBe(404);
    expect((token.body.error as { code: string }).code).toBe('token_not_found');
    for (const path of ['/v1/stocksx', '/v1/stocks/AAPL']) {
      expect([path, (await get(app, path, from('US'))).status]).toEqual([path, 404]);
    }
  });

  it('answers 451, not the hidden view, for a hidden stock-paired token', async () => {
    const db = await seeded();
    await moderate(db, PAIRED, 'hidden');
    const app = appFor(db);
    const { status, body } = await get(app, `/v1/tokens/${PAIRED}`, from('US'));
    expect({ status, body }).toEqual({ status: 451, body: STOCKS_UNAVAILABLE });
    expect((await get(app, `/v1/tokens/${PAIRED}`, from('SG'))).body.data).toMatchObject({
      status: 'hidden',
    });
  });

  it('leaves stock-paired holdings, created tokens and claimable fees out of an account', async () => {
    const app = appFor(await seeded());
    const open = await get(app, `/v1/accounts/${ME}`, from('SG'));
    const closed = await get(app, `/v1/accounts/${ME}`, from('US'));
    type Account = {
      holdings: Item[];
      created: Item[];
      claimable: Item[];
      points: unknown;
    };
    const tokens = (a: Account) => ({
      holdings: a.holdings.map((h) => h.token),
      created: a.created.map((c) => c.token),
      claimable: a.claimable.map((c) => c.token),
    });
    expect(tokens(open.body.data as Account)).toEqual({
      holdings: [CRYPTO, PAIRED],
      created: [PAIRED, CRYPTO],
      claimable: [CRYPTO, PAIRED].sort(),
    });
    expect(closed.status).toBe(200);
    expect(tokens(closed.body.data as Account)).toEqual({
      holdings: [CRYPTO],
      created: [CRYPTO],
      claimable: [CRYPTO],
    });
    // Points are an aggregate that opens no market: shown in full everywhere.
    expect((closed.body.data as Account).points).toEqual((open.body.data as Account).points);
    expect((closed.body.data as Account).points).toMatchObject({ total: '0.000005' });
  });

  it('opens everything to an unlisted country', async () => {
    const app = appFor(await seeded());
    const sg = from('SG');
    expect(tokensOf((await get(app, '/v1/markets', sg)).body)).toEqual([PAIRED, CRYPTO]);
    expect(tokensOf((await get(app, '/v1/markets?filter=stock', sg)).body)).toEqual([PAIRED]);
    const token = await get(app, `/v1/tokens/${PAIRED}`, sg);
    expect(token.status).toBe(200);
    expect(token.body.data).toHaveProperty('stock.ticker', 'AAPL');
    for (const path of [...tokenPaths(PAIRED), '/v1/stocks', '/v1/stocks/AAPL/lp-leaderboard']) {
      expect([path, (await get(app, path, sg)).status]).toEqual([path, 200]);
    }
  });
});

describe('stock quotes the QuoteRegistry marked', () => {
  // As on Sepolia today: no stock is enrolled in the network config, so only the QuoteRegistry
  // events say which quotes are stocks.
  const bare = resolveNetwork(NETWORK_CONFIGS.sepolia, {});
  const LISTED = felt(0x5701);
  const DISABLED = felt(0x5702);
  const RECONFIGURED = felt(0x5703);
  const CRYPTO_QUOTE = felt(0x5704);
  const ON_LISTED = meme(11);
  const ON_DISABLED = meme(12);
  const ON_RECONFIGURED = meme(13);
  const ON_CRYPTO = meme(14);

  async function registry() {
    const db = await freshDb();
    await addQuoteConfig(db, LISTED, { event: 'executed', isStock: true, enabled: true, block: 1 });
    // Disabled later, by the switch: still a stock.
    await addQuoteConfig(db, DISABLED, {
      event: 'executed',
      isStock: true,
      enabled: true,
      block: 2,
    });
    await addQuoteConfig(db, DISABLED, { event: 'enabled', enabled: false, block: 3 });
    // Re-executed later as a crypto quote: once a stock, always a stock.
    await addQuoteConfig(db, RECONFIGURED, {
      event: 'executed',
      isStock: true,
      enabled: true,
      block: 4,
    });
    await addQuoteConfig(db, RECONFIGURED, {
      event: 'executed',
      isStock: false,
      enabled: true,
      block: 5,
    });
    await addQuoteConfig(db, CRYPTO_QUOTE, {
      event: 'executed',
      isStock: false,
      enabled: true,
      block: 6,
    });
    for (const [token, quote, at] of [
      [ON_LISTED, LISTED, NOW - 40],
      [ON_DISABLED, DISABLED, NOW - 30],
      [ON_RECONFIGURED, RECONFIGURED, NOW - 20],
      [ON_CRYPTO, CRYPTO_QUOTE, NOW - 10],
    ] as const) {
      await addToken(db, { address: token, quote, launchedAt: at, creator: ME, payoutWallet: ME });
      await addBalance(db, token, ME, 10n ** 18n);
    }
    return appFor(db, { network: bare });
  }

  const PAIRED_ONLY_ON_CHAIN = [ON_LISTED, ON_DISABLED, ON_RECONFIGURED];

  it('closes tokens on a quote any executed config marked as a stock', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await registry();
    expect(bare.stocks).toEqual([]);
    for (const headers of [from('US'), from('DE'), NO_HEADER]) {
      for (const token of PAIRED_ONLY_ON_CHAIN) {
        for (const path of tokenPaths(token)) {
          const { status, body } = await get(app, path, headers);
          expect({ path, status, body }).toEqual({ path, status: 451, body: STOCKS_UNAVAILABLE });
        }
      }
      // Open to every country. Its quote has no config, so its decimals are unknown and the
      // earnings, which scale quote amounts, answer internal_error rather than guess them.
      for (const path of tokenPaths(ON_CRYPTO)) {
        const status = path.endsWith('/earnings') ? 500 : 200;
        expect([path, (await get(app, path, headers)).status]).toEqual([path, status]);
      }
      for (const list of ['new', 'stock']) {
        const { body } = await get(app, `/v1/markets?filter=${list}`, headers);
        expect([list, tokensOf(body)]).toEqual([list, list === 'new' ? [ON_CRYPTO] : []]);
      }
      expect(tokensOf((await get(app, '/v1/markets?pair=stocks', headers)).body)).toEqual([]);
      const account = (await get(app, `/v1/accounts/${ME}`, headers)).body.data as {
        holdings: Item[];
        created: Item[];
      };
      expect(account.holdings.map((h) => h.token)).toEqual([ON_CRYPTO]);
      expect(account.created.map((c) => c.token)).toEqual([ON_CRYPTO]);
    }
    error.mockRestore();
  });

  it('lists them as stock-paired where stocks are open', async () => {
    const app = await registry();
    const sg = from('SG');
    const stock = await get(app, '/v1/markets?filter=stock', sg);
    expect(tokensOf(stock.body)).toEqual([ON_RECONFIGURED, ON_DISABLED, ON_LISTED]);
    expect(tokensOf((await get(app, '/v1/markets?pair=stocks', sg)).body)).toEqual([
      ON_RECONFIGURED,
      ON_DISABLED,
      ON_LISTED,
    ]);
    expect(tokensOf((await get(app, '/v1/markets', sg)).body)).toEqual([
      ON_CRYPTO,
      ...[ON_RECONFIGURED, ON_DISABLED, ON_LISTED],
    ]);
    for (const token of [...PAIRED_ONLY_ON_CHAIN, ON_CRYPTO]) {
      expect([token, (await get(app, `/v1/tokens/${token}`, sg)).status]).toEqual([token, 200]);
    }
  });
});

describe('stock tier pagination', () => {
  // Launches 0 to 11, newest first; 2 to 6 are stock-paired, a run longer than a page.
  const ORDER = Array.from({ length: 12 }, (_, i) => i);
  const isPaired = (i: number) => i >= 2 && i <= 6;
  const CRYPTO_ORDER = ORDER.filter((i) => !isPaired(i)).map(meme);

  async function launches() {
    const db = await freshDb();
    for (const i of ORDER) {
      await addToken(db, {
        address: meme(i),
        quote: isPaired(i) ? STOCK : USDC,
        launchedAt: NOW - 1000 + 10 * (12 - i),
      });
      // Volume falling with i, so `top` ranks in the same order as `new`.
      await addSwap(db, { token: meme(i), ts: NOW - 60, volumeUsdRay: usd(String(100 - i)) });
    }
    return appFor(db);
  }

  async function walk(app: Awaited<ReturnType<typeof launches>>, list: string, cursor?: string) {
    const pages: string[][] = [];
    let next: string | null = cursor ?? null;
    let first = cursor === undefined;
    while (first || next !== null) {
      first = false;
      const path: string = `/v1/markets?filter=${list}&limit=3${next === null ? '' : `&cursor=${next}`}`;
      const { status, body } = await get(app, path, from('US'));
      expect([path, status]).toEqual([path, 200]);
      pages.push(tokensOf(body));
      next = nextCursor(body);
    }
    return pages;
  }

  for (const list of ['new', 'top']) {
    it(`fills every ${list} page across a run of stock-paired markets`, async () => {
      const app = await launches();
      expect(await walk(app, list)).toEqual([
        CRYPTO_ORDER.slice(0, 3),
        CRYPTO_ORDER.slice(3, 6),
        CRYPTO_ORDER.slice(6),
      ]);
    });
  }

  it('continues a cursor from an open region in a restricted one, without failing', async () => {
    const app = await launches();
    // In Singapore the first page ends on launch 2, which is stock-paired.
    for (const list of ['new', 'top']) {
      const open = await get(app, `/v1/markets?filter=${list}&limit=3`, from('SG'));
      expect(tokensOf(open.body)).toEqual([0, 1, 2].map(meme));
      const cursor = nextCursor(open.body) ?? '';
      expect(await walk(app, list, cursor)).toEqual([[7, 8, 9].map(meme), [10, 11].map(meme)]);
    }
    // A cursor of the stock list, or of a stock pair, replayed: an empty last page.
    for (const query of ['filter=stock', 'filter=new&pair=stocks']) {
      const open = await get(app, `/v1/markets?${query}&limit=2`, from('SG'));
      expect(tokensOf(open.body)).toEqual([2, 3].map(meme));
      const cursor = nextCursor(open.body);
      const { status, body } = await get(
        app,
        `/v1/markets?${query}&limit=2&cursor=${cursor}`,
        from('US'),
      );
      expect({ status, data: body.data, next: nextCursor(body) }).toEqual({
        status: 200,
        data: [],
        next: null,
      });
    }
  });
});

describe('cache safety', () => {
  it('marks every answer private and varying by country, errors and 451s included', async () => {
    const app = appFor(await seeded());
    const untrusting = appFor(await seeded(), { geo: parseGeoPolicy({}) });
    const closedDb = await createTestDb();
    await closedDb.close();
    const unreachable = appFor(closedDb);
    const cases: [typeof app, string, Record<string, string>, number][] = [
      [app, '/v1/geo', from('SG'), 200],
      [app, '/v1/geo', from('IR'), 200],
      [app, '/v1/markets', from('SG'), 200],
      [app, '/v1/markets', from('US'), 200],
      [app, `/v1/accounts/${ME}`, from('US'), 200],
      [app, `/v1/tokens/${CRYPTO}`, from('US'), 200],
      [app, `/v1/tokens/${PAIRED}`, from('SG'), 200],
      [app, '/v1/stocks', from('SG'), 200],
      [app, '/v1/health', NO_HEADER, 200],
      [app, '/v1/points/leaderboard', from('SG'), 200],
      [app, '/v1/search?q=seed', from('SG'), 200],
      [app, '/v1/search?q=seed', from('US'), 200],
      [app, '/v1/search?q=seed', NO_HEADER, 200],
      [app, '/v1/search?q=seed', from('IR'), 451],
      [app, '/v1/search', from('SG'), 400],
      [app, '/v1/quotes', from('SG'), 200],
      [app, '/v1/quotes', from('DE'), 200],
      [app, '/v1/quotes', NO_HEADER, 200],
      [app, '/v1/quotes', from('IR'), 451],
      [unreachable, '/v1/search?q=seed', from('US'), 503],
      [unreachable, '/v1/quotes', from('US'), 503],
      [app, '/v1/markets', from('IR'), 451],
      [app, `/v1/tokens/${PAIRED}`, from('US'), 451],
      [app, '/v1/stocks', from('DE'), 451],
      [app, `/v1/tokens/${UNKNOWN_TOKEN}`, from('US'), 404],
      [app, '/v1/nothing-here', from('SG'), 404],
      [app, '/v1/markets?filter=hot', from('SG'), 400],
      [untrusting, '/v1/markets', from('SG'), 200],
      [unreachable, '/v1/markets', from('SG'), 503],
      [unreachable, `/v1/tokens/${PAIRED}`, from('US'), 503],
    ];
    for (const [target, path, headers, expected] of cases) {
      const { status, headers: got } = await get(target, path, headers);
      expect({
        path,
        headers,
        status,
        vary: got.get('vary'),
        cache: got.get('cache-control'),
      }).toEqual({
        path,
        headers,
        status: expected,
        // Origin too: whether the CORS header is there depends on it.
        vary: 'CF-IPCountry, Origin',
        cache: 'private, no-store',
      });
    }
  });
});
