import {
  fromDecimalString,
  loadNetwork,
  NETWORK_CONFIGS,
  RAY,
  resolveNetwork,
} from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import { staticQuoteUsd, UnpricedQuoteError } from '../src/prices.ts';

const sepolia = loadNetwork('sepolia', {});
const quote = (symbol: string) => {
  const q = sepolia.quotes.find((a) => a.symbol === symbol);
  if (q === undefined) throw new Error(`no ${symbol} on sepolia`);
  return q.address;
};

describe('staticQuoteUsd', () => {
  it('prices USDC at exactly one dollar', () => {
    expect(staticQuoteUsd(sepolia)(quote('USDC'), 1)).toBe(RAY);
  });

  it('prices a fixed-source quote at its configured value, at any block', () => {
    const usd = staticQuoteUsd(sepolia);
    expect(usd(quote('STRK'), 1)).toBe(fromDecimalString('0.0595', RAY));
    expect(usd(quote('ETH'), 99_999_999)).toBe(fromDecimalString('1469.27', RAY));
  });

  it('takes the environment override of a fixed price', () => {
    const network = loadNetwork('sepolia', { STARKETS_STRK_USD: '0.000000000001' });
    expect(staticQuoteUsd(network)(quote('STRK'), 1)).toBe(10n ** 15n);
  });

  it('refuses an address that is not a quote asset', () => {
    expect(() => staticQuoteUsd(sepolia)(`0x${'1'.repeat(64)}`, 1)).toThrow(UnpricedQuoteError);
  });

  it('refuses a pool-priced quote, which needs the pool price source', () => {
    const mainnet = resolveNetwork(
      {
        ...NETWORK_CONFIGS.mainnet,
        deployment: {
          launcher: '0x1',
          quoteRegistry: '0x2',
          feeRouter: '0x3',
          tradeRouter: '0x4',
          block: 1,
        },
      },
      {},
    );
    const strk = mainnet.quotes.find((q) => q.symbol === 'STRK')?.address ?? '';
    expect(() => staticQuoteUsd(mainnet)(strk, 1)).toThrow(/pool/);
  });
});
