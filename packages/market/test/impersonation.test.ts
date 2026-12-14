import { describe, expect, it } from 'vitest';
import { companyWord, nameMatchesListedStock } from '../src/impersonation.ts';

// Listings shaped like the mainnet config; Sepolia lists no stocks.
const STOCKS = [
  { ticker: 'NVDA', fullName: 'NVIDIA (Ondo Tokenized)' },
  { ticker: 'AAPL', fullName: 'Apple (Ondo Tokenized)' },
  { ticker: 'SPY', fullName: 'SPDR S&P 500 ETF (Ondo Tokenized)' },
  { ticker: 'COIN', fullName: 'Coinbase (Ondo Tokenized)' },
];

describe('companyWord', () => {
  it.each([
    ['NVIDIA (Ondo Tokenized)', 'nvidia'],
    ['SPDR S&P 500 ETF (Ondo Tokenized)', 'spdr'],
    ['3M Company (Ondo Tokenized)', 'company'],
    ['Coca-Cola (Ondo Tokenized)', 'cocacola'],
    ['A B', undefined],
  ])('of %s is %s', (fullName, word) => {
    expect(companyWord(fullName)).toBe(word);
  });
});

describe('nameMatchesListedStock', () => {
  it.each([
    ['NVIDIA Moon', 'NVDAON', 'the brief case: company name and ticker + on'],
    ['Moon', 'NVDA', 'the bare ticker as symbol'],
    ['Moon', 'nvdaon', 'ticker + on, any case'],
    ['NVDA to the moon', 'MOON', 'the ticker as a word of the name'],
    ['N.V.D.A', 'MOON', 'the ticker spelled with separators'],
    ['NvidiaMoon', 'MOON', 'the company name opening a word'],
    ['N V I D I A', 'MOON', 'the company name spelled out'],
    ['\uFF2E\uFF36\uFF29\uFF24\uFF29\uFF21 Inu', 'INU', 'the company name in fullwidth letters'],
    ['Apple Pie', 'PIE', 'another listing'],
    ['Pump', 'SPY', 'a three-letter ticker'],
    ['Pump', 'SPYon', 'a three-letter ticker + on'],
    ['Coinbase Cat', 'CAT', 'a company name that contains a ticker'],
  ])('flags %s / %s (%s)', (name, symbol) => {
    expect(nameMatchesListedStock(name, symbol, STOCKS)).toBe(true);
  });

  it.each([
    ['On Chain Cat', 'ON', '"on" alone'],
    ['Moon Dog', 'MOON', 'common words'],
    ['Bitcoin Cash', 'BCH', 'a ticker inside a longer word'],
    ['Pineapple', 'PINE', 'a company name inside a longer word'],
    ['Ondo Frog', 'ONDO', 'the issuer, not a listed company'],
    ['Tokenized Toad', 'TOAD', 'a later word of the full name'],
    ['Spyder', 'SPYDER', 'a ticker opening a word'],
    ['', '', 'empty strings'],
  ])('does not flag %s / %s (%s)', (name, symbol) => {
    expect(nameMatchesListedStock(name, symbol, STOCKS)).toBe(false);
  });

  it('flags nothing when no stocks are listed', () => {
    expect(nameMatchesListedStock('NVIDIA Moon', 'NVDAON', [])).toBe(false);
  });
});

describe('shared impersonation check', () => {
  it('impersonation check flags "Nvidia Coin" against a listed NVDA stock', () => {
    const nvda = [{ ticker: 'NVDA', fullName: 'NVIDIA (Ondo Tokenized)' }];
    expect(nameMatchesListedStock('Nvidia Coin', 'NVC', nvda)).toBe(true);
  });
});
