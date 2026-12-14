import { loadNetwork, normalizeAddress } from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import { buildClaimCalls } from '../src/claim.ts';

const sepolia = loadNetwork('sepolia', {});
const SMOKE = '0x74d3c3a5dee5d336313fdbaa055091fec5bd76374818d68187c551276d0f3d4';

describe('buildClaimCalls', () => {
  it('collects the fees of the token, then claims them to its payout wallet', () => {
    expect(buildClaimCalls(sepolia, SMOKE)).toEqual([
      { contractAddress: sepolia.launcher, entrypoint: 'collect', calldata: [SMOKE] },
      { contractAddress: sepolia.launcher, entrypoint: 'claim', calldata: [SMOKE] },
    ]);
  });

  it('accepts any address form and refuses a non-address', () => {
    const padded = normalizeAddress(SMOKE).toUpperCase().replace('0X', '0x');
    expect(buildClaimCalls(sepolia, padded)).toEqual(buildClaimCalls(sepolia, SMOKE));
    expect(() => buildClaimCalls(sepolia, 'SMOKE')).toThrow(/not a Starknet address/);
  });
});
