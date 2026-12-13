import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONNECT_TIMEOUT_SECONDS,
  DEFAULT_GEO_SITE_BLOCKED,
  DEFAULT_GEO_STOCKS_BLOCKED,
  DEFAULT_IPFS_GATEWAY,
  DEFAULT_IPFS_PIN_TIMEOUT_MS,
  DEFAULT_LISTEN_WATCHDOG_SECONDS,
  DEFAULT_MAX_UPLOADS_IN_FLIGHT,
  DEFAULT_PORT,
  DEFAULT_STREAM_MAX_CONNECTIONS,
  DEFAULT_STREAM_SEED_CONCURRENCY,
  DEFAULT_WEB_ORIGINS,
  geoStartupWarning,
  ISO_COUNTRIES,
  parseApiConfig,
  parseGeoPolicy,
} from '../src/config.ts';

const DB = 'postgres://starkets:starkets@localhost:5432/starkets';

describe('parseApiConfig', () => {
  it('needs only DATABASE_URL, defaulting the network, port and gateway', () => {
    expect(parseApiConfig({ DATABASE_URL: DB })).toEqual({
      databaseUrl: DB,
      listenUrl: DB,
      network: 'sepolia',
      port: DEFAULT_PORT,
      ipfsGateway: DEFAULT_IPFS_GATEWAY,
      connectTimeoutSeconds: DEFAULT_CONNECT_TIMEOUT_SECONDS,
      stream: {
        maxConnections: DEFAULT_STREAM_MAX_CONNECTIONS,
        seedConcurrency: DEFAULT_STREAM_SEED_CONCURRENCY,
        listenWatchdogSeconds: DEFAULT_LISTEN_WATCHDOG_SECONDS,
      },
      geo: {
        trustCfHeader: false,
        siteBlocked: new Set(DEFAULT_GEO_SITE_BLOCKED),
        stocksBlocked: new Set(DEFAULT_GEO_STOCKS_BLOCKED),
      },
      webOrigins: DEFAULT_WEB_ORIGINS,
      pinning: null,
      maxUploadsInFlight: DEFAULT_MAX_UPLOADS_IN_FLIGHT,
    });
    expect(
      parseApiConfig({
        DATABASE_URL: DB,
        STARKETS_NETWORK: 'mainnet',
        PORT: '8080',
        IPFS_GATEWAY: 'https://gw.example/ipfs/',
        DATABASE_CONNECT_TIMEOUT_SECONDS: '2',
        STREAM_MAX_CONNECTIONS: '500',
        STREAM_SEED_CONCURRENCY: '2',
        STREAM_LISTEN_WATCHDOG_SECONDS: '10',
      }),
    ).toMatchObject({
      network: 'mainnet',
      port: 8080,
      ipfsGateway: 'https://gw.example/ipfs/',
      connectTimeoutSeconds: 2,
      stream: { maxConnections: 500, seedConcurrency: 2, listenWatchdogSeconds: 10 },
    });
    expect(DEFAULT_STREAM_MAX_CONNECTIONS).toBe(10_000);
    expect(DEFAULT_STREAM_SEED_CONCURRENCY).toBe(4);
    expect(DEFAULT_LISTEN_WATCHDOG_SECONDS).toBe(60);
  });

  it('listens on DATABASE_LISTEN_URL when set, else on DATABASE_URL', () => {
    const direct = 'postgresql://starkets:starkets@db.internal:5432/starkets';
    expect(parseApiConfig({ DATABASE_URL: DB, DATABASE_LISTEN_URL: direct })).toMatchObject({
      databaseUrl: DB,
      listenUrl: direct,
    });
    expect(parseApiConfig({ DATABASE_URL: DB, DATABASE_LISTEN_URL: '' }).listenUrl).toBe(DB);
  });

  it('refuses a DATABASE_LISTEN_URL that is not a postgres URL, never echoing its secrets', () => {
    const cases: [string, string][] = [
      ['mysql://starkets:hunter2@db.internal/starkets', 'mysql://db.internal/***'],
      ['https://db.internal/?password=hunter2', 'https://db.internal/***'],
      ['hunter2 is not a URL', '(not a URL)'],
    ];
    for (const [DATABASE_LISTEN_URL, shown] of cases) {
      let message = '';
      try {
        parseApiConfig({ DATABASE_URL: DB, DATABASE_LISTEN_URL });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toBe(
        `DATABASE_LISTEN_URL must be a postgres:// or postgresql:// URL; got ${shown}.`,
      );
      expect(message).not.toContain('hunter2');
    }
  });

  it('refuses a DATABASE_URL that is not a postgres URL, never echoing its secrets', () => {
    const cases: [string, string][] = [
      ['mysql://starkets:hunter2@db.internal/starkets', 'mysql://db.internal/***'],
      ['https://db.internal/?password=hunter2', 'https://db.internal/***'],
      ['hunter2 is not a URL', '(not a URL)'],
    ];
    for (const [DATABASE_URL, shown] of cases) {
      let message = '';
      try {
        parseApiConfig({ DATABASE_URL });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toBe(
        `DATABASE_URL must be a postgres:// or postgresql:// URL; got ${shown}.`,
      );
      expect(message).not.toContain('hunter2');
    }
    expect(parseApiConfig({ DATABASE_URL: 'postgresql://api@db.internal/x' }).databaseUrl).toBe(
      'postgresql://api@db.internal/x',
    );
  });

  it('reads WEB_ORIGINS as comma-separated origins, trimmed, replacing the default', () => {
    expect(DEFAULT_WEB_ORIGINS).toEqual(['http://localhost:3001']);
    expect(
      parseApiConfig({
        DATABASE_URL: DB,
        WEB_ORIGINS: ' https://starkets.fun , http://localhost:3001,https://app.example:8443',
      }).webOrigins,
    ).toEqual(['https://starkets.fun', 'http://localhost:3001', 'https://app.example:8443']);
    expect(parseApiConfig({ DATABASE_URL: DB, WEB_ORIGINS: '' }).webOrigins).toEqual(
      DEFAULT_WEB_ORIGINS,
    );
  });

  it('refuses a WEB_ORIGINS entry that is not a bare http or https origin', () => {
    for (const WEB_ORIGINS of [
      '*',
      'starkets.fun',
      'https://starkets.fun/',
      'https://starkets.fun/app',
      'https://starkets.fun?x=1',
      'ftp://starkets.fun',
      'https://STARKETS.fun',
      'https://starkets.fun:443',
      'https://starkets.fun,,http://localhost:3001',
      'https://user@starkets.fun',
      'null',
    ]) {
      expect(() => parseApiConfig({ DATABASE_URL: DB, WEB_ORIGINS }), WEB_ORIGINS).toThrow(
        /^WEB_ORIGINS must list origins .+; got .+\.$/,
      );
    }
  });

  it('turns pinning on with IPFS_PIN_URL, with an optional authorization and timeout', () => {
    expect(DEFAULT_IPFS_PIN_TIMEOUT_MS).toBe(20_000);
    expect(
      parseApiConfig({ DATABASE_URL: DB, IPFS_PIN_URL: 'http://127.0.0.1:5001' }).pinning,
    ).toEqual({ url: 'http://127.0.0.1:5001', timeoutMs: DEFAULT_IPFS_PIN_TIMEOUT_MS });
    expect(
      parseApiConfig({
        DATABASE_URL: DB,
        IPFS_PIN_URL: 'https://pin.example/rpc/',
        IPFS_PIN_AUTHORIZATION: 'Bearer abc.def',
        IPFS_PIN_TIMEOUT_MS: '5000',
      }).pinning,
    ).toEqual({
      url: 'https://pin.example/rpc/',
      authHeader: 'Bearer abc.def',
      timeoutMs: 5000,
    });
    expect(parseApiConfig({ DATABASE_URL: DB, IPFS_PIN_URL: '' }).pinning).toBeNull();
  });

  it('refuses node credentials over plain http unless the node is on loopback', () => {
    const CLEARTEXT =
      'IPFS_PIN_URL is plain http to another machine, so its credentials would cross the network in cleartext; use https, or a node on 127.0.0.1.';
    const pinningOf = (env: Record<string, string>) => {
      try {
        return parseApiConfig({ DATABASE_URL: DB, ...env }).pinning;
      } catch (err) {
        return (err as Error).message;
      }
    };
    for (const env of [
      { IPFS_PIN_URL: 'http://user:hunter2@pin.example:5001' },
      { IPFS_PIN_URL: 'http://user@pin.example' },
      { IPFS_PIN_URL: 'http://10.0.0.5:5001', IPFS_PIN_AUTHORIZATION: 'Bearer hunter2' },
      { IPFS_PIN_URL: 'http://127.0.0.1.pin.example', IPFS_PIN_AUTHORIZATION: 'Bearer hunter2' },
    ]) {
      expect(pinningOf(env)).toBe(CLEARTEXT);
    }
    for (const env of [
      { IPFS_PIN_URL: 'http://user:pass@127.0.0.1:5001' },
      { IPFS_PIN_URL: 'http://user:pass@127.8.9.10:5001' },
      { IPFS_PIN_URL: 'http://user:pass@localhost:5001' },
      { IPFS_PIN_URL: 'http://[::1]:5001', IPFS_PIN_AUTHORIZATION: 'Bearer token' },
      { IPFS_PIN_URL: 'https://user:pass@pin.example' },
      { IPFS_PIN_URL: 'https://pin.example', IPFS_PIN_AUTHORIZATION: 'Bearer token' },
      { IPFS_PIN_URL: 'http://pin.example:5001' },
    ]) {
      expect(pinningOf(env)).toMatchObject({ url: env.IPFS_PIN_URL });
    }
  });

  it('refuses a bad IPFS_PIN_* setting at startup, never echoing a secret', () => {
    const refused = (env: Record<string, string>): string => {
      try {
        parseApiConfig({ DATABASE_URL: DB, ...env });
      } catch (err) {
        return (err as Error).message;
      }
      return '';
    };
    for (const [IPFS_PIN_URL, shown] of [
      ['ftp://user:hunter2@pin.example/', 'ftp://pin.example/***'],
      ['https://pin.example/?key=hunter2', 'https://pin.example/***'],
      ['hunter2', '(not a URL)'],
    ]) {
      expect(refused({ IPFS_PIN_URL: IPFS_PIN_URL as string })).toBe(
        `IPFS_PIN_URL must be the http or https RPC URL of an IPFS node, like http://127.0.0.1:5001, with no query; got ${shown}.`,
      );
    }
    for (const message of [
      refused({ IPFS_PIN_AUTHORIZATION: 'Bearer hunter2' }),
      refused({
        IPFS_PIN_URL: 'https://u:hunter2@pin.example',
        IPFS_PIN_AUTHORIZATION: 'Bearer hunter2',
      }),
      refused({
        IPFS_PIN_URL: 'https://pin.example',
        IPFS_PIN_AUTHORIZATION: 'Bearer hunter2\r\nX: 1',
      }),
    ]) {
      expect(message).toMatch(/^IPFS_PIN_[A-Z_]+ .+; .+\.$/);
      expect(message).not.toContain('hunter2');
    }
    for (const IPFS_PIN_URL of ['http://us%zz:p@127.0.0.1:5001', 'http://u:hunter2%@127.0.0.1']) {
      const message = refused({ IPFS_PIN_URL });
      expect(message).toBe(
        'IPFS_PIN_URL has a malformed percent escape in its user name or password; write a literal % as %25.',
      );
    }
    for (const IPFS_PIN_TIMEOUT_MS of ['999', '120001', '1.5', 'soon']) {
      expect(refused({ IPFS_PIN_TIMEOUT_MS })).toMatch(
        /^IPFS_PIN_TIMEOUT_MS must be a whole number from 1000 to 120000; .+\.$/,
      );
    }
  });

  it('caps uploads in flight at METADATA_MAX_UPLOADS_IN_FLIGHT, from 1 to 64', () => {
    expect(DEFAULT_MAX_UPLOADS_IN_FLIGHT).toBe(4);
    expect(
      parseApiConfig({ DATABASE_URL: DB, METADATA_MAX_UPLOADS_IN_FLIGHT: '16' }).maxUploadsInFlight,
    ).toBe(16);
    for (const METADATA_MAX_UPLOADS_IN_FLIGHT of ['0', '65', '2.5', 'many']) {
      expect(() => parseApiConfig({ DATABASE_URL: DB, METADATA_MAX_UPLOADS_IN_FLIGHT })).toThrow(
        /^METADATA_MAX_UPLOADS_IN_FLIGHT must be a whole number from 1 to 64; .+\.$/,
      );
    }
  });

  it('refuses a listen watchdog outside 10 to 3600 seconds', () => {
    for (const STREAM_LISTEN_WATCHDOG_SECONDS of ['0', '9', '3601', '1.5', 'never']) {
      expect(() => parseApiConfig({ DATABASE_URL: DB, STREAM_LISTEN_WATCHDOG_SECONDS })).toThrow(
        /^STREAM_LISTEN_WATCHDOG_SECONDS must be a whole number from 10 to 3600; .+\.$/,
      );
    }
  });

  it('refuses a missing database, an unknown network, a bad port or gateway at startup', () => {
    expect(() => parseApiConfig({})).toThrow(/DATABASE_URL/);
    expect(() => parseApiConfig({ DATABASE_URL: DB, STARKETS_NETWORK: 'goerli' })).toThrow(
      /STARKETS_NETWORK/,
    );
    for (const PORT of ['0', '70000', '80a', '-1']) {
      expect(() => parseApiConfig({ DATABASE_URL: DB, PORT })).toThrow(/PORT/);
    }
    for (const IPFS_GATEWAY of ['http://gw.example/ipfs/', 'https://gw.example/ipfs', 'nope']) {
      expect(() => parseApiConfig({ DATABASE_URL: DB, IPFS_GATEWAY })).toThrow(/IPFS_GATEWAY/);
    }
    for (const DATABASE_CONNECT_TIMEOUT_SECONDS of ['0', '61', '1.5', 'soon']) {
      expect(() => parseApiConfig({ DATABASE_URL: DB, DATABASE_CONNECT_TIMEOUT_SECONDS })).toThrow(
        /DATABASE_CONNECT_TIMEOUT_SECONDS/,
      );
    }
    for (const STREAM_MAX_CONNECTIONS of ['0', '1000001', '1e3', 'many']) {
      expect(() => parseApiConfig({ DATABASE_URL: DB, STREAM_MAX_CONNECTIONS })).toThrow(
        /^STREAM_MAX_CONNECTIONS must be a whole number from 1 to 1000000; .+\.$/,
      );
    }
    for (const STREAM_SEED_CONCURRENCY of ['0', '65', '2.5', 'all']) {
      expect(() => parseApiConfig({ DATABASE_URL: DB, STREAM_SEED_CONCURRENCY })).toThrow(
        /^STREAM_SEED_CONCURRENCY must be a whole number from 1 to 64; .+\.$/,
      );
    }
  });
});

describe('parseGeoPolicy', () => {
  // Spec 7: sanctioned countries; the US, Canada, the UK and every EU member, each listed.
  const EU_27 = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE';

  it('defaults to the spec lists, with every EU member spelled out, and trusts no header', () => {
    expect(DEFAULT_GEO_SITE_BLOCKED).toEqual(['CU', 'IR', 'KP', 'SY']);
    expect(DEFAULT_GEO_STOCKS_BLOCKED).toEqual(['US', 'CA', 'GB', ...EU_27.split(' ')]);
    expect(EU_27.split(' ')).toHaveLength(27);
    expect(parseGeoPolicy({})).toEqual({
      trustCfHeader: false,
      siteBlocked: new Set(['CU', 'IR', 'KP', 'SY']),
      stocksBlocked: new Set(['US', 'CA', 'GB', ...EU_27.split(' ')]),
    });
  });

  it('trusts CF-IPCountry only when TRUST_CF_HEADER is exactly true', () => {
    expect(parseGeoPolicy({ TRUST_CF_HEADER: 'true' }).trustCfHeader).toBe(true);
    expect(parseGeoPolicy({ TRUST_CF_HEADER: 'false' }).trustCfHeader).toBe(false);
    expect(parseGeoPolicy({ TRUST_CF_HEADER: '' }).trustCfHeader).toBe(false);
    for (const TRUST_CF_HEADER of ['TRUE', 'True', '1', 'yes', ' true']) {
      expect(() => parseGeoPolicy({ TRUST_CF_HEADER })).toThrow(/^TRUST_CF_HEADER [^.]+\.$/);
    }
  });

  it('reads comma-separated lists, trimmed and uppercased, each replacing its default', () => {
    const policy = parseGeoPolicy({ GEO_SITE_BLOCKED: ' kp , ir', GEO_STOCKS_BLOCKED: 'us,Ca' });
    expect(policy.siteBlocked).toEqual(new Set(['KP', 'IR']));
    expect(policy.stocksBlocked).toEqual(new Set(['US', 'CA']));
  });

  it('refuses an invalid country code at startup, in one sentence naming the variable', () => {
    for (const bad of ['USA', 'U1', 'U', 'US,,CA', 'US,', 'XX', 'T1', 'U$', 'us;ca']) {
      for (const key of ['GEO_SITE_BLOCKED', 'GEO_STOCKS_BLOCKED']) {
        expect(() => parseGeoPolicy({ [key]: bad })).toThrow(new RegExp(`^${key} [^.]+\\.$`));
        expect(() => parseApiConfig({ DATABASE_URL: DB, [key]: bad })).toThrow(key);
      }
    }
  });

  it('refuses a well-formed code that is no assigned ISO 3166-1 alpha-2 code, naming the fix', () => {
    const cases: [string, RegExp][] = [
      ['UK', /lists UK, [^.]*; use GB\.$/],
      ['EL', /lists EL, [^.]*; use GR\.$/],
      ['EU', /lists EU, [^.]*; list each member state instead\.$/],
    ];
    for (const key of ['GEO_SITE_BLOCKED', 'GEO_STOCKS_BLOCKED']) {
      for (const [code, message] of cases) {
        expect(() => parseGeoPolicy({ [key]: `US,${code.toLowerCase()}` })).toThrow(message);
        expect(() => parseGeoPolicy({ [key]: code })).toThrow(new RegExp(`^${key} [^.]+\\.$`));
      }
      // User-assigned codes (ISO 3166-1 section 8.1.3) and unassigned ones name no country.
      const reserved = ['AA', 'ZZ', 'XA', 'XJ', 'XL', 'XZ', 'QM', 'QZ', 'QO', 'OO'];
      for (const code of reserved) {
        expect(() => parseGeoPolicy({ [key]: code })).toThrow(
          new RegExp(`^${key} lists ${code}, [^.]+\\.$`),
        );
      }
    }
  });

  it('knows the 249 assigned codes and none of the user-assigned ranges', () => {
    expect(ISO_COUNTRIES.size).toBe(249);
    for (const code of [...DEFAULT_GEO_SITE_BLOCKED, ...DEFAULT_GEO_STOCKS_BLOCKED, 'SG', 'XX']) {
      expect([code, ISO_COUNTRIES.has(code)]).toEqual([code, code !== 'XX']);
    }
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const userAssigned = [
      'AA',
      'ZZ',
      ...[...'MNOPQRSTUVWXYZ'].map((c) => `Q${c}`),
      ...[...letters].map((c) => `X${c}`),
    ];
    for (const code of userAssigned) expect([code, ISO_COUNTRIES.has(code)]).toEqual([code, false]);
    for (const code of ['UK', 'EL', 'EU']) expect(ISO_COUNTRIES.has(code)).toBe(false);
  });

  it('warns once at startup when the country header is not trusted', () => {
    const warning = geoStartupWarning(parseGeoPolicy({}));
    expect(warning).toMatch(/^TRUST_CF_HEADER is not true[^.]+sanctioned[^.]+\.$/);
    expect(geoStartupWarning(parseGeoPolicy({ TRUST_CF_HEADER: 'false' }))).toBe(warning);
    expect(geoStartupWarning(parseGeoPolicy({ TRUST_CF_HEADER: 'true' }))).toBeNull();
  });

  it('accepts XK, the user-assigned code Cloudflare sends for Kosovo, in both lists', () => {
    expect(parseGeoPolicy({ GEO_SITE_BLOCKED: 'XK' }).siteBlocked).toEqual(new Set(['XK']));
    expect(parseGeoPolicy({ GEO_STOCKS_BLOCKED: 'xk' }).stocksBlocked).toEqual(new Set(['XK']));
    expect(parseGeoPolicy({ GEO_STOCKS_BLOCKED: 'US, XK' }).stocksBlocked).toEqual(
      new Set(['US', 'XK']),
    );
  });
});
