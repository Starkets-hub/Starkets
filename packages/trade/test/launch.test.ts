import {
  loadNetwork,
  MIN_SQRT_RATIO,
  NETWORK_CONFIGS,
  type Network,
  normalizeAddress,
  type PoolKey,
  resolveNetwork,
  selectorOf,
} from '@starkets/chain';
import { byteArray, CairoByteArray } from 'starknet';
import { describe, expect, it, vi } from 'vitest';
import {
  buildLaunchCalls,
  byteArrayCalldata,
  type LaunchInput,
  LaunchReceiptError,
  launchedTokenFromReceipt,
  randomSalt,
  validateLaunch,
} from '../src/launch.ts';
import { estimateDevBuy, maxDevBuyQuote } from '../src/preview.ts';
import { DEV_BUY_MAX_OUT, WAD } from '../src/protocol.ts';
import type { Route } from '../src/routes.ts';
import launchFx from './fixtures/sepolia/launch.json' with { type: 'json' };

const N = normalizeAddress;
// Non-ASCII test text is built from code points so the source stays ASCII.
const cp = (...points: number[]): string => String.fromCodePoint(...points);
const EURO = cp(0x20ac); // three UTF-8 bytes: e2 82 ac
const felt = (v: bigint | string): string => `0x${BigInt(v).toString(16)}`;
const u256 = (v: bigint): string[] => [felt(v & ((1n << 128n) - 1n)), felt(v >> 128n)];

const sepolia = loadNetwork('sepolia', {});
const STRK = N('0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d');
const PAYOUT = N(launchFx.transaction.sender_address);
const SMOKE = N('0x074d3c3a5dee5d336313fdbaa055091fec5bd76374818d68187c551276d0f3d4');

/** The parameters of the Sepolia smoke launch, as its transaction sent them. */
const SMOKE_INPUT: LaunchInput = {
  name: 'Starkets Smoke',
  symbol: 'SMOKE',
  metadataUri: '',
  quote: STRK,
  taxBps: 100,
  creatorWalletBps: 5000,
  payoutWallet: PAYOUT,
  guardSeconds: 600,
  devBuyQuoteAmount: 10n ** 18n,
  devBuyMinOut: 1n,
  salt: 0x736d6f6b6531n,
  viaAgent: false,
  // The launch tick Ekubo reported for SMOKE (negated there: the meme sorts as token1).
  startTick: -9_490_000,
};

const valid = (patch: Partial<LaunchInput> = {}): LaunchInput => ({ ...SMOKE_INPUT, ...patch });

// A synthetic network with NVDAon enrolled; Sepolia lists no stocks.
const USDC = N('0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb');
const NVDAON = N('0x05a0b1c2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbccddee');
const ENTRY: PoolKey = {
  token0: USDC,
  token1: NVDAON,
  fee: 170141183460469235273462165868118016n,
  tickSpacing: 1000n,
  extension: N('0x0'),
};

function stockNetwork(): Network {
  const mainnet = NETWORK_CONFIGS.mainnet;
  return resolveNetwork(
    {
      ...mainnet,
      deployment: {
        launcher: '0x111',
        quoteRegistry: '0x2',
        feeRouter: '0x3',
        tradeRouter: '0x4',
        block: 1,
      },
      stocks: mainnet.stocks.map((s) =>
        s.ticker === 'NVDA' ? { ...s, address: NVDAON, entryPool: ENTRY } : s,
      ),
    },
    {},
  );
}

describe('byteArrayCalldata', () => {
  it('encodes a short string as pending word only', () => {
    expect(byteArrayCalldata('hello')).toEqual(['0x0', '0x68656c6c6f', '0x5']);
    expect(byteArrayCalldata('')).toEqual(['0x0', '0x0', '0x0']);
  });

  it('puts exactly 31 bytes in one full word with an empty pending word', () => {
    const s = 'A'.repeat(31);
    expect(byteArrayCalldata(s)).toEqual(['0x1', `0x${'41'.repeat(31)}`, '0x0', '0x0']);
  });

  it('carries the 32nd byte of a 32-byte name into the pending word', () => {
    const s = `${'A'.repeat(31)}B`;
    expect(byteArrayCalldata(s)).toEqual(['0x1', `0x${'41'.repeat(31)}`, '0x42', '0x1']);
  });

  it('encodes UTF-8 bytes, not UTF-16 code units', () => {
    // U+20AC is three UTF-8 bytes: e2 82 ac.
    expect(byteArrayCalldata(EURO)).toEqual(['0x0', '0xe282ac', '0x3']);
    // A three-byte character straddling the 31-byte boundary is split across the words.
    const s = `${'A'.repeat(30)}${EURO}`;
    expect(byteArrayCalldata(s)).toEqual(['0x1', `0x${'41'.repeat(30)}e2`, '0x82ac', '0x2']);
  });

  it('encodes digits and hex-looking text as text', () => {
    expect(byteArrayCalldata('420')).toEqual(['0x0', '0x343230', '0x3']);
    expect(byteArrayCalldata('0x1')).toEqual(['0x0', '0x307831', '0x3']);
  });

  it('matches starknet.js for ASCII and for UTF-8 bytes', () => {
    const asFelts = (xs: readonly (string | number | bigint)[]) => xs.map((x) => felt(BigInt(x)));
    for (const s of ['', 'hello', 'A'.repeat(31), `${'A'.repeat(31)}B`, 'x'.repeat(70)]) {
      const ba = byteArray.byteArrayFromString(s);
      const expected = asFelts([ba.data.length, ...ba.data, ba.pending_word, ba.pending_word_len]);
      expect(byteArrayCalldata(s)).toEqual(expected);
    }
    for (const s of [EURO.repeat(11), `${'A'.repeat(30)}${EURO}`, `caf${cp(0xe9)}`]) {
      const ba = new CairoByteArray(new TextEncoder().encode(s));
      expect(byteArrayCalldata(s)).toEqual(asFelts(ba.toApiRequest()));
    }
  });
});

describe('validateLaunch', () => {
  it('accepts the smoke launch and the edges of every range', () => {
    expect(validateLaunch(valid())).toBeNull();
    expect(validateLaunch(valid({ name: 'A' }))).toBeNull();
    expect(validateLaunch(valid({ name: `${EURO.repeat(10)}AB` }))).toBeNull();
    expect(validateLaunch(valid({ symbol: 'A' }))).toBeNull();
    expect(validateLaunch(valid({ symbol: 'ABCDE12345' }))).toBeNull();
    for (const taxBps of [30, 40, 100, 490, 500]) {
      expect(validateLaunch(valid({ taxBps }))).toBeNull();
    }
    for (const creatorWalletBps of [0, 1, 9999, 10000]) {
      expect(validateLaunch(valid({ creatorWalletBps }))).toBeNull();
    }
    for (const guardSeconds of [0, 300, 600, 1800] as const) {
      expect(validateLaunch(valid({ guardSeconds }))).toBeNull();
    }
    expect(validateLaunch(valid({ devBuyQuoteAmount: 0n, devBuyMinOut: 0n }))).toBeNull();
  });

  it('validateLaunch rejects a 33-byte name made of 11 three-byte characters', () => {
    const name = EURO.repeat(11);
    expect(name.length).toBe(11);
    expect(new TextEncoder().encode(name).length).toBe(33);
    expect(validateLaunch(valid({ name }))).toMatch(/longer than 32 bytes/);
  });

  it('rejects an empty name and a name with a broken character', () => {
    expect(validateLaunch(valid({ name: '' }))).toMatch(/name is empty/);
    expect(validateLaunch(valid({ name: 'Bad\ud800' }))).toMatch(/broken character/);
  });

  it('validateLaunch rejects tax 35 bps', () => {
    expect(validateLaunch(valid({ taxBps: 35 }))).toMatch(/steps of 0\.1%/);
    for (const taxBps of [0, 20, 29, 510, 1000, 100.5, Number.NaN]) {
      expect(validateLaunch(valid({ taxBps }))).toMatch(/steps of 0\.1%/);
    }
  });

  it('validateLaunch rejects lowercase-free unicode tickers', () => {
    // Greek capital Nu, Cyrillic capitals, fullwidth letters: no lowercase anywhere.
    for (const symbol of [
      `${cp(0x39d)}VDA`,
      cp(0x410, 0x412, 0x421),
      cp(0xff2e, 0xff36, 0xff24, 0xff21),
      `NVD${cp(0xc4)}`,
    ]) {
      expect(validateLaunch(valid({ symbol }))).toMatch(/only the letters A to Z/);
    }
    expect(validateLaunch(valid({ symbol: 'smoke' }))).toMatch(/only the letters A to Z/);
    expect(validateLaunch(valid({ symbol: 'NV DA' }))).toMatch(/only the letters A to Z/);
    expect(validateLaunch(valid({ symbol: '' }))).toMatch(/ticker is empty/);
    expect(validateLaunch(valid({ symbol: 'ABCDEFGHIJK' }))).toMatch(/longer than 10/);
  });

  it('rejects out-of-range splits, guards, wallets and amounts', () => {
    expect(validateLaunch(valid({ creatorWalletBps: 10001 }))).toMatch(/earnings split/);
    expect(validateLaunch(valid({ creatorWalletBps: -1 }))).toMatch(/earnings split/);
    expect(validateLaunch(valid({ creatorWalletBps: 0.5 }))).toMatch(/earnings split/);
    expect(validateLaunch(valid({ guardSeconds: 60 as 0 }))).toMatch(/launch guard/);
    expect(validateLaunch(valid({ payoutWallet: '0x0' }))).toMatch(/zero address/);
    expect(validateLaunch(valid({ payoutWallet: 'nope' }))).toMatch(/payout wallet/);
    expect(validateLaunch(valid({ quote: '0xzz' }))).toMatch(/pair token/);
    expect(validateLaunch(valid({ metadataUri: '\udc00' }))).toMatch(/metadata link/);
    expect(validateLaunch(valid({ devBuyQuoteAmount: -1n }))).toMatch(/dev buy amount/);
    expect(validateLaunch(valid({ devBuyQuoteAmount: 1n << 128n }))).toMatch(/dev buy amount/);
    expect(validateLaunch(valid({ devBuyMinOut: 0n }))).toMatch(/minimum/);
    expect(validateLaunch(valid({ devBuyMinOut: 1n << 128n }))).toMatch(/minimum/);
    expect(validateLaunch(valid({ devBuyMinOut: DEV_BUY_MAX_OUT }))).toMatch(/5% of supply/);
    expect(validateLaunch(valid({ devBuyMinOut: DEV_BUY_MAX_OUT + 1n }))).toMatch(/5% of supply/);
    for (const startTick of [Number.NaN, 1.5, -88_723_000, 88_723_000]) {
      expect(validateLaunch(valid({ startTick }))).toMatch(/opening price of this pair/);
    }
    expect(validateLaunch(valid({ salt: -1n }))).toMatch(/salt/);
    expect(validateLaunch(valid({ salt: (1n << 251n) - 1n }))).toBeNull();
    const prime = 2n ** 251n + 17n * 2n ** 192n + 1n;
    expect(validateLaunch(valid({ salt: prime - 1n }))).toBeNull();
    expect(validateLaunch(valid({ salt: prime }))).toMatch(/salt/);
    expect(validateLaunch(valid({ viaAgent: true as false }))).toMatch(/agent/i);
  });

  it('reports the first problem only, as one sentence without exclamation marks', () => {
    const msg = validateLaunch(valid({ name: '', symbol: '', taxBps: 35 }));
    expect(msg).toMatch(/name is empty/);
    const all = [
      valid({ name: '' }),
      valid({ name: 'x'.repeat(33) }),
      valid({ symbol: 'a' }),
      valid({ taxBps: 35 }),
      valid({ creatorWalletBps: 10001 }),
      valid({ guardSeconds: 1 as 0 }),
      valid({ payoutWallet: '0x0' }),
      valid({ devBuyMinOut: 0n }),
    ].map((i) => validateLaunch(i) ?? '');
    for (const m of all) {
      expect(m).toMatch(/^[A-Z][^.!]*(?:\.\d[^.!]*)*\.$/);
      expect(m).not.toMatch(/!/);
    }
  });
});

describe('the dev buy cap', () => {
  const START = SMOKE_INPUT.startTick;
  const withBuy = (quoteIn: bigint, taxBps = 100): LaunchInput => {
    const est = estimateDevBuy({ startTick: START, taxBps, quoteIn });
    return valid({ taxBps, devBuyQuoteAmount: quoteIn, devBuyMinOut: est.devBuyMinOut });
  };

  it('accepts the largest dev buy maxDevBuyQuote allows and refuses one raw unit more', () => {
    for (const taxBps of [30, 100, 500]) {
      const max = maxDevBuyQuote({ startTick: START, taxBps });
      expect(validateLaunch(withBuy(max, taxBps))).toBeNull();
      expect(validateLaunch(withBuy(max + 1n, taxBps))).toMatch(/5% of supply/);
      expect(() => buildLaunchCalls(sepolia, withBuy(max + 1n, taxBps))).toThrow(/5% of supply/);
      // One unit more is still under the cap itself: the refusal is the one-token margin.
      const over = estimateDevBuy({ startTick: START, taxBps, quoteIn: max + 1n }).memeOutRaw;
      expect(over > DEV_BUY_MAX_OUT - WAD && over <= DEV_BUY_MAX_OUT).toBe(true);
    }
  });

  it('refuses an output over the cap even when its 98% minimum is under it', () => {
    const max = maxDevBuyQuote({ startTick: START, taxBps: 100 });
    const input = withBuy((max * 102n) / 100n);
    const est = estimateDevBuy({ startTick: START, taxBps: 100, quoteIn: input.devBuyQuoteAmount });
    // About 1% over the cap, with a minimum the old minimum-only check let through.
    expect(est.memeOutRaw > DEV_BUY_MAX_OUT).toBe(true);
    expect(est.memeOutRaw < (DEV_BUY_MAX_OUT * 102n) / 100n).toBe(true);
    expect(input.devBuyMinOut <= DEV_BUY_MAX_OUT).toBe(true);
    expect(validateLaunch(input)).toMatch(/5% of supply/);
    // A lower minimum does not help: the Launcher compares the realised output.
    expect(validateLaunch({ ...input, devBuyMinOut: 1n })).toMatch(/5% of supply/);
  });

  it('refuses a minimum above the expected output, which must revert at the Router', () => {
    const input = withBuy(WAD);
    const expected = estimateDevBuy({ startTick: START, taxBps: 100, quoteIn: WAD }).memeOutRaw;
    expect(validateLaunch({ ...input, devBuyMinOut: expected })).toBeNull();
    expect(validateLaunch({ ...input, devBuyMinOut: expected + 1n })).toMatch(
      /minimum is above the expected output/,
    );
  });
});

describe('buildLaunchCalls', () => {
  const smokeCalldata = launchFx.transaction.calldata;

  it('buildLaunchCalls serialises LaunchParams in contract field order (snapshot of felts)', () => {
    const calls = buildLaunchCalls(sepolia, SMOKE_INPUT);
    const launch = calls[calls.length - 1];
    expect(launch?.contractAddress).toBe(sepolia.launcher);
    expect(launch?.entrypoint).toBe('launch');
    expect(launch?.calldata).toEqual([
      // name: ByteArray "Starkets Smoke"
      '0x0',
      '0x537461726b65747320536d6f6b65',
      '0xe',
      // symbol: ByteArray "SMOKE"
      '0x0',
      '0x534d4f4b45',
      '0x5',
      // metadata_uri: ByteArray ""
      '0x0',
      '0x0',
      '0x0',
      // quote_token
      '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
      // tax_bps, creator_wallet_bps
      '0x64',
      '0x1388',
      // payout_wallet
      '0x258407ea3ad71b20f4c0d41b187d405ad31ea66b68541e5b3960b7b85add981',
      // guard_seconds, dev_buy_quote_amount, dev_buy_min_out
      '0x258',
      '0xde0b6b3a7640000',
      '0x1',
      // salt, via_agent
      '0x736d6f6b6531',
      '0x0',
    ]);
    // The same felts the Sepolia smoke launch sent: [calls, to, selector, len, ...calldata].
    expect(smokeCalldata.slice(0, 4)).toEqual([
      '0x1',
      felt(sepolia.launcher),
      felt(selectorOf('launch')),
      felt(BigInt(launch?.calldata.length ?? 0)),
    ]);
    expect(launch?.calldata).toEqual(smokeCalldata.slice(4));
  });

  it('approves the Launcher for exactly the dev buy, then launches, when paid in the quote', () => {
    const calls = buildLaunchCalls(sepolia, SMOKE_INPUT);
    expect(calls.map((c) => c.entrypoint)).toEqual(['approve', 'launch']);
    expect(calls[0]).toEqual({
      contractAddress: STRK,
      entrypoint: 'approve',
      calldata: [felt(sepolia.launcher), ...u256(10n ** 18n)],
    });
    const same = buildLaunchCalls(sepolia, SMOKE_INPUT, {
      payToken: STRK,
      route: [],
      maxIn: 10n ** 18n,
    });
    expect(same).toEqual(calls);
  });

  it('checks maxIn on a dev buy paid in the quote: it must cover the exact amount spent', () => {
    const pay = (maxIn: bigint) => ({ payToken: STRK, route: [], maxIn });
    expect(buildLaunchCalls(sepolia, SMOKE_INPUT, pay(2n * WAD))).toEqual(
      buildLaunchCalls(sepolia, SMOKE_INPUT),
    );
    expect(() => buildLaunchCalls(sepolia, SMOKE_INPUT, pay(WAD - 1n))).toThrow(
      /maxIn .* below the dev buy amount/,
    );
    for (const maxIn of [0n, -1n, 1n << 128n]) {
      expect(() => buildLaunchCalls(sepolia, SMOKE_INPUT, pay(maxIn))).toThrow(/maxIn/);
    }
  });

  it('launches alone when there is no dev buy', () => {
    const input = valid({ devBuyQuoteAmount: 0n, devBuyMinOut: 0n });
    const calls = buildLaunchCalls(sepolia, input);
    expect(calls.map((c) => c.entrypoint)).toEqual(['launch']);
    const payment = { payToken: USDC, route: [], maxIn: 1n };
    expect(() => buildLaunchCalls(sepolia, input, payment)).toThrow(/no dev buy/);
  });

  it('a dev buy paid in another token prepends an exact-output swap along its route to exactly devBuyQuoteAmount', () => {
    const net = stockNetwork();
    const amount = 10n ** 17n; // 0.1 NVDAon
    const maxIn = 25_000_000n; // 25 USDC
    const input = valid({ quote: NVDAON, devBuyQuoteAmount: amount, devBuyMinOut: 7n });
    const route: Route = [{ pool: ENTRY, tokenIn: USDC, tokenOut: NVDAON }];
    const router = net.ekubo.router;
    const calls = buildLaunchCalls(net, input, { payToken: USDC, route, maxIn });
    expect(calls).toEqual([
      {
        contractAddress: USDC,
        entrypoint: 'transfer',
        calldata: [felt(router), ...u256(maxIn)],
      },
      {
        contractAddress: router,
        entrypoint: 'multihop_swap',
        calldata: [
          '0x1',
          felt(ENTRY.token0),
          felt(ENTRY.token1),
          felt(ENTRY.fee),
          felt(ENTRY.tickSpacing),
          '0x0',
          // Buying NVDAon, token1 of the entry pool, lowers the price.
          ...u256(MIN_SQRT_RATIO),
          '0x0',
          // An exact output: a negative amount of the quote.
          felt(NVDAON),
          felt(amount),
          '0x1',
        ],
      },
      {
        contractAddress: router,
        entrypoint: 'clear_minimum',
        calldata: [felt(NVDAON), ...u256(amount)],
      },
      {
        contractAddress: router,
        entrypoint: 'clear',
        calldata: [felt(USDC)],
      },
      {
        contractAddress: NVDAON,
        entrypoint: 'approve',
        calldata: [felt(net.launcher), ...u256(amount)],
      },
      {
        contractAddress: net.launcher,
        entrypoint: 'launch',
        calldata: buildLaunchCalls(net, input).at(-1)?.calldata,
      },
    ]);
  });

  it('refuses invalid input, unknown quotes and routes that do not pay the quote', () => {
    expect(() => buildLaunchCalls(sepolia, valid({ taxBps: 35 }))).toThrow(/steps of 0\.1%/);
    expect(() => buildLaunchCalls(sepolia, valid({ quote: NVDAON }))).toThrow(/not a launch quote/);
    const net = stockNetwork();
    const input = valid({ quote: NVDAON });
    const route: Route = [{ pool: ENTRY, tokenIn: USDC, tokenOut: NVDAON }];
    const backwards: Route = [{ pool: ENTRY, tokenIn: NVDAON, tokenOut: USDC }];
    expect(() => buildLaunchCalls(net, input, { payToken: STRK, route, maxIn: 1n })).toThrow(
      /does not start/,
    );
    expect(() => buildLaunchCalls(net, input, { payToken: NVDAON, route, maxIn: 1n })).toThrow(
      /needs no route/,
    );
    expect(() =>
      buildLaunchCalls(net, valid({ quote: STRK }), { payToken: USDC, route, maxIn: 1n }),
    ).toThrow(/does not end/);
    expect(() =>
      buildLaunchCalls(net, input, { payToken: NVDAON, route: backwards, maxIn: 1n }),
    ).toThrow(/needs no route/);
    expect(() => buildLaunchCalls(net, input, { payToken: USDC, route, maxIn: 0n })).toThrow(
      /maxIn/,
    );
    expect(() => buildLaunchCalls(net, input, { payToken: USDC, route: [], maxIn: 1n })).toThrow(
      /empty/,
    );
  });
});

describe('randomSalt', () => {
  it('draws a 251-bit value from crypto.getRandomValues', () => {
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues');
    const a = randomSalt();
    const b = randomSalt();
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    for (const s of [a, b]) {
      expect(s >= 0n && s < 1n << 251n).toBe(true);
    }
    expect(a).not.toBe(b);
  });

  it('keeps the low 251 bits of 32 random bytes', () => {
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((arr) => {
      (arr as Uint8Array).fill(0xff);
      return arr;
    });
    expect(randomSalt()).toBe((1n << 251n) - 1n);
    spy.mockRestore();
  });
});

describe('launchedTokenFromReceipt', () => {
  it('finds the token address in the Launcher TokenLaunched event', () => {
    expect(launchedTokenFromReceipt(launchFx.receipt, sepolia)).toBe(SMOKE);
  });

  it('returns null for a reverted receipt or one without a launch', () => {
    expect(
      launchedTokenFromReceipt({ ...launchFx.receipt, execution_status: 'REVERTED' }, sepolia),
    ).toBeNull();
    const withoutLaunch = launchFx.receipt.events.filter(
      (e) => N(e.from_address) !== sepolia.launcher,
    );
    expect(launchedTokenFromReceipt({ events: withoutLaunch }, sepolia)).toBeNull();
  });

  it('ignores a TokenLaunched lookalike from another contract and refuses two launches', () => {
    const launched = launchFx.receipt.events.find((e) => N(e.from_address) === sepolia.launcher);
    if (launched === undefined) throw new Error('fixture has no launch');
    const fake = { ...launched, from_address: '0x123' };
    expect(launchedTokenFromReceipt({ events: [fake] }, sepolia)).toBeNull();
    expect(() => launchedTokenFromReceipt({ events: [launched, launched] }, sepolia)).toThrow(
      /more than one/,
    );
    try {
      launchedTokenFromReceipt({ events: [launched, launched] }, sepolia);
    } catch (e) {
      expect(e).toBeInstanceOf(LaunchReceiptError);
      expect((e as LaunchReceiptError).code).toBe('multiple_launches');
    }
  });

  const launched = launchFx.receipt.events.find((e) => N(e.from_address) === sepolia.launcher);
  if (launched === undefined) throw new Error('fixture has no launch');

  it('throws a typed malformed_launch error for a Launcher TokenLaunched of the wrong shape', () => {
    for (const bad of [
      { ...launched, data: launched.data.slice(0, 10) },
      { ...launched, keys: launched.keys.slice(0, 2) },
      { ...launched, data: launched.data.map((d, i) => (i === 1 ? '0x10000' : d)) },
    ]) {
      let caught: unknown;
      try {
        launchedTokenFromReceipt({ events: [bad] }, sepolia);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(LaunchReceiptError);
      expect((caught as LaunchReceiptError).code).toBe('malformed_launch');
    }
  });

  it('skips events with a non-address emitter or selector and other Launcher events', () => {
    const noise = [
      { from_address: 'hello', keys: launched.keys, data: launched.data },
      { from_address: `0x${'f'.repeat(64)}`, keys: launched.keys, data: launched.data },
      { from_address: launched.from_address, keys: ['not-a-felt'], data: [] },
      { from_address: launched.from_address, keys: [], data: [] },
      // A FeesCollected-selector event of the wrong shape: not a launch, so not read.
      {
        from_address: launched.from_address,
        keys: [selectorOf('FeesCollected')],
        data: ['0x1'],
      },
    ];
    expect(launchedTokenFromReceipt({ events: noise }, sepolia)).toBeNull();
    expect(launchedTokenFromReceipt({ events: [...noise, launched] }, sepolia)).toBe(SMOKE);
  });
});
