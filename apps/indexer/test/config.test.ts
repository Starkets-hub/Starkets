import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCK_TIMEOUT_SECONDS,
  DEFAULT_POINTS_INTERVAL_SECONDS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_QUERY_TIMEOUT_SECONDS,
  maskUrl,
  parseIndexerConfig,
  reasonOf,
} from '../src/config.ts';

const DB = 'postgres://starkets:s3cret@db.internal:5432/starkets';
const base = { DATABASE_URL: DB };

describe('parseIndexerConfig', () => {
  it('applies the defaults', () => {
    const c = parseIndexerConfig(base);
    expect(c.databaseUrl).toBe(DB);
    expect(c.network.name).toBe('sepolia');
    expect(c.network.rpcUrl).toBe('https://starknet-sepolia.drpc.org');
    expect(c.pollIntervalMs).toBe(DEFAULT_POLL_INTERVAL_MS);
    expect(c.pointsIntervalMs).toBe(DEFAULT_POINTS_INTERVAL_SECONDS * 1000);
    expect(c.ipfsGateway.href).toBe('https://ipfs.io/ipfs/');
    expect(c.queryTimeoutSeconds).toBe(DEFAULT_QUERY_TIMEOUT_SECONDS);
    expect(c.lockTimeoutSeconds).toBe(DEFAULT_LOCK_TIMEOUT_SECONDS);
    expect([DEFAULT_QUERY_TIMEOUT_SECONDS, DEFAULT_LOCK_TIMEOUT_SECONDS]).toEqual([120, 5]);
  });

  it('reads every variable', () => {
    const c = parseIndexerConfig({
      ...base,
      STARKETS_NETWORK: 'sepolia',
      STARKNET_RPC_URL: 'https://rpc.example.com/v1/key123',
      INDEXER_POLL_INTERVAL_MS: '2500',
      POINTS_EPOCH_INTERVAL_SECONDS: '60',
      IPFS_GATEWAY: 'https://gateway.example.com/ipfs/',
      STARKETS_STRK_USD: '0.5',
      INDEXER_QUERY_TIMEOUT_SECONDS: '300',
      INDEXER_LOCK_TIMEOUT_SECONDS: '3',
    });
    expect(c.queryTimeoutSeconds).toBe(300);
    expect(c.lockTimeoutSeconds).toBe(3);
    expect(c.network.rpcUrl).toBe('https://rpc.example.com/v1/key123');
    expect(c.pollIntervalMs).toBe(2500);
    expect(c.pointsIntervalMs).toBe(60_000);
    expect(c.ipfsGateway.href).toBe('https://gateway.example.com/ipfs/');
  });

  it('treats empty values as unset', () => {
    const c = parseIndexerConfig({ ...base, STARKNET_RPC_URL: '', INDEXER_POLL_INTERVAL_MS: '' });
    expect(c.network.rpcUrl).toBe('https://starknet-sepolia.drpc.org');
    expect(c.pollIntervalMs).toBe(DEFAULT_POLL_INTERVAL_MS);
  });

  it.each([
    [{}, /^DATABASE_URL is not set/],
    [{ DATABASE_URL: 'mysql://u:p@h/db' }, /^DATABASE_URL must be a postgres/],
    [{ DATABASE_URL: 'not a url' }, /^DATABASE_URL must be a postgres/],
    [{ ...base, STARKETS_NETWORK: 'goerli' }, /^STARKETS_NETWORK must be sepolia or mainnet/],
    [{ ...base, STARKETS_NETWORK: 'mainnet' }, /^STARKETS_NETWORK is mainnet, which has no/],
    [{ ...base, STARKNET_RPC_URL: 'ftp://rpc.example.com' }, /^STARKNET_RPC_URL must be/],
    [{ ...base, STARKNET_RPC_URL: 'rpc.example.com' }, /^STARKNET_RPC_URL must be/],
    [{ ...base, INDEXER_POLL_INTERVAL_MS: '50' }, /^INDEXER_POLL_INTERVAL_MS must be/],
    [{ ...base, INDEXER_POLL_INTERVAL_MS: '1.5' }, /^INDEXER_POLL_INTERVAL_MS must be/],
    [{ ...base, POINTS_EPOCH_INTERVAL_SECONDS: '0' }, /^POINTS_EPOCH_INTERVAL_SECONDS must be/],
    [{ ...base, POINTS_EPOCH_INTERVAL_SECONDS: 'hourly' }, /^POINTS_EPOCH_INTERVAL_SECONDS/],
    [{ ...base, IPFS_GATEWAY: 'http://ipfs.io/ipfs/' }, /^IPFS_GATEWAY must be/],
    [{ ...base, INDEXER_QUERY_TIMEOUT_SECONDS: '5' }, /^INDEXER_QUERY_TIMEOUT_SECONDS must be/],
    [{ ...base, INDEXER_LOCK_TIMEOUT_SECONDS: '0' }, /^INDEXER_LOCK_TIMEOUT_SECONDS must be/],
    [{ ...base, INDEXER_LOCK_TIMEOUT_SECONDS: '61' }, /^INDEXER_LOCK_TIMEOUT_SECONDS must be/],
    [{ ...base, STARKETS_STRK_USD: '-1' }, /^STARKETS_STRK_USD/],
  ])('refuses %j with one sentence naming the variable', (env, message) => {
    let error: unknown;
    try {
      parseIndexerConfig(env);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    const text = (error as Error).message;
    expect(text).toMatch(message);
    expect(text.trim().split(/(?<=[.;])\s+(?=[A-Z])/)).toHaveLength(1);
  });

  it('never repeats a secret in an error', () => {
    const secrets = [
      { DATABASE_URL: 'mysql://admin:hunter2@db.internal/x?password=hunter2' },
      { ...base, STARKNET_RPC_URL: 'ftp://rpc.example.com/v2/hunter2?key=hunter2' },
      { ...base, STARKNET_RPC_URL: 'hunter2' },
      { ...base, IPFS_GATEWAY: 'https://user:hunter2@gw.example.com/ipfs/' },
      { ...base, STARKETS_NETWORK: 'goerli', STARKNET_RPC_URL: 'https://x.example.com/hunter2' },
    ];
    for (const env of secrets) {
      expect(() => parseIndexerConfig(env)).toThrow();
      try {
        parseIndexerConfig(env);
      } catch (e) {
        expect((e as Error).message).not.toContain('hunter2');
      }
    }
  });
});

describe('maskUrl', () => {
  it('keeps the scheme and host, and hides credentials, path and query', () => {
    expect(maskUrl('https://user:pw@rpc.example.com:8443/v2/key?x=1')).toBe(
      'https://rpc.example.com:8443/***',
    );
    expect(maskUrl('postgres://u:p@db/starkets')).toBe('postgres://db/***');
    expect(maskUrl('https://rpc.example.com/')).toBe('https://rpc.example.com/');
    expect(maskUrl('not a url with a key')).toBe('(not a URL)');
  });
});

describe('reasonOf', () => {
  it('gives one line with every URL masked', () => {
    const err = new Error(
      'connect failed for postgres://u:hunter2@db.internal/x\n    at https://rpc.example.com/v2/hunter2',
    );
    expect(reasonOf(err)).toBe(
      'connect failed for postgres://db.internal/*** at https://rpc.example.com/***',
    );
    expect(reasonOf('plain')).toBe('plain');
    expect(reasonOf(42)).toBe('42');
  });
});
