import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONNECT_TIMEOUT_SECONDS,
  DEFAULT_IPFS_GATEWAY,
  DEFAULT_PORT,
  parseApiConfig,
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
