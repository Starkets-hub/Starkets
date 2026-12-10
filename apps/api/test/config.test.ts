import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONNECT_TIMEOUT_SECONDS,
  DEFAULT_GEO_SITE_BLOCKED,
  DEFAULT_GEO_STOCKS_BLOCKED,
  DEFAULT_IPFS_GATEWAY,
  DEFAULT_PORT,
  parseApiConfig,
  parseGeoPolicy,
} from '../src/config.ts';

const DB = 'postgres://starkets:starkets@localhost:5432/starkets';

describe('parseApiConfig', () => {
  it('needs only DATABASE_URL, defaulting the network, port and gateway', () => {
    expect(parseApiConfig({ DATABASE_URL: DB })).toEqual({
      databaseUrl: DB,
      network: 'sepolia',
      port: DEFAULT_PORT,
      ipfsGateway: DEFAULT_IPFS_GATEWAY,
      connectTimeoutSeconds: DEFAULT_CONNECT_TIMEOUT_SECONDS,
      geo: {
        trustCfHeader: false,
        siteBlocked: new Set(DEFAULT_GEO_SITE_BLOCKED),
        stocksBlocked: new Set(DEFAULT_GEO_STOCKS_BLOCKED),
      },
    });
    expect(
      parseApiConfig({
        DATABASE_URL: DB,
        STARKETS_NETWORK: 'mainnet',
        PORT: '8080',
        IPFS_GATEWAY: 'https://gw.example/ipfs/',
        DATABASE_CONNECT_TIMEOUT_SECONDS: '2',
      }),
    ).toMatchObject({
      network: 'mainnet',
      port: 8080,
      ipfsGateway: 'https://gw.example/ipfs/',
      connectTimeoutSeconds: 2,
    });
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
});
