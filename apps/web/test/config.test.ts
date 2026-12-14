import { describe, expect, it } from 'vitest';
import { parsePublicConfig, parseWebConfig } from '../lib/config.ts';

describe('parseWebConfig', () => {
  it('falls back to the keyless defaults of .env.example', () => {
    expect(parseWebConfig({})).toEqual({
      apiUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/v1/stream',
      network: 'sepolia',
      rpcUrl: 'https://starknet-sepolia.drpc.org',
      paymasterUrl: 'https://sepolia.paymaster.avnu.fi',
      ipfsGateway: new URL('https://ipfs.io/ipfs/'),
    });
  });

  it('treats an empty value as unset', () => {
    expect(parseWebConfig({ NEXT_PUBLIC_API_URL: '', IPFS_GATEWAY: ' ' }).apiUrl).toBe(
      'http://localhost:3000',
    );
  });

  it('defaults the RPC and the paymaster to the chosen network', () => {
    const config = parseWebConfig({ NEXT_PUBLIC_NETWORK: 'mainnet' });
    expect(config.rpcUrl).toBe('https://starknet-rpc.publicnode.com');
    expect(config.paymasterUrl).toBe('https://starknet.paymaster.avnu.fi');
  });

  it('takes the configured values', () => {
    const config = parseWebConfig({
      NEXT_PUBLIC_API_URL: 'https://api.example',
      NEXT_PUBLIC_WS_URL: 'wss://api.example/v1/stream',
      NEXT_PUBLIC_RPC_URL: 'https://rpc.example/v0_9',
      NEXT_PUBLIC_PAYMASTER_URL: 'https://paymaster.example',
      IPFS_GATEWAY: 'https://gw.example/ipfs/',
    });
    expect(config).toMatchObject({
      apiUrl: 'https://api.example',
      wsUrl: 'wss://api.example/v1/stream',
      rpcUrl: 'https://rpc.example/v0_9',
      paymasterUrl: 'https://paymaster.example',
    });
    expect(config.ipfsGateway.href).toBe('https://gw.example/ipfs/');
  });

  it('rejects a bad value with one sentence naming the variable', () => {
    const cases: [Record<string, string>, string][] = [
      [{ NEXT_PUBLIC_API_URL: 'localhost:3000' }, 'NEXT_PUBLIC_API_URL'],
      [{ NEXT_PUBLIC_API_URL: 'ftp://api.example' }, 'NEXT_PUBLIC_API_URL'],
      [{ NEXT_PUBLIC_WS_URL: 'https://api.example/v1/stream' }, 'NEXT_PUBLIC_WS_URL'],
      [{ NEXT_PUBLIC_RPC_URL: 'nope' }, 'NEXT_PUBLIC_RPC_URL'],
      [
        { NEXT_PUBLIC_PAYMASTER_URL: 'https://user:secret@paymaster.example' },
        'NEXT_PUBLIC_PAYMASTER_URL',
      ],
      [{ NEXT_PUBLIC_NETWORK: 'goerli' }, 'NEXT_PUBLIC_NETWORK'],
      [{ IPFS_GATEWAY: 'http://gw.example/ipfs/' }, 'IPFS_GATEWAY'],
      [{ IPFS_GATEWAY: 'https://gw.example/ipfs' }, 'IPFS_GATEWAY'],
      [{ IPFS_GATEWAY: 'gw.example' }, 'IPFS_GATEWAY'],
    ];
    for (const [env, name] of cases) {
      expect(() => parseWebConfig(env), JSON.stringify(env)).toThrow(
        new RegExp(`^${name} must [^\\n]+\\.$`),
      );
    }
  });
});

describe('parsePublicConfig', () => {
  it('reads only the public settings and ignores the server-only gateway', () => {
    const config = parsePublicConfig({ IPFS_GATEWAY: 'not a url' });
    expect(config).not.toHaveProperty('ipfsGateway');
    expect(config.apiUrl).toBe('http://localhost:3000');
  });
});
