import { byteArray, hash } from 'starknet';
import { describe, expect, it } from 'vitest';
import {
  type DecodedEvent,
  DecodeError,
  decodeEvent,
  type EmittedEvent,
  FeltCursor,
  type RawEvent,
} from '../src/decode.ts';
import { loadNetwork, NETWORK_CONFIGS, normalizeAddress, resolveNetwork } from '../src/networks.ts';
import { SELECTORS, selectorOf } from '../src/selectors.ts';
import nftMainnetFx from './fixtures/mainnet/positions-nft-transfer.json' with { type: 'json' };
import buyFx from './fixtures/sepolia/buy.json' with { type: 'json' };
import claimFx from './fixtures/sepolia/claim.json' with { type: 'json' };
import collectFx from './fixtures/sepolia/collect.json' with { type: 'json' };
import launchFx from './fixtures/sepolia/launch.json' with { type: 'json' };
import sellFx from './fixtures/sepolia/sell.json' with { type: 'json' };

const network = loadNetwork('sepolia', {});

// Values read from the captured receipts (the fixtures are the authority).
const TOKEN = '0x074d3c3a5dee5d336313fdbaa055091fec5bd76374818d68187c551276d0f3d4';
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const DEPLOYER = normalizeAddress(launchFx.transaction.sender_address);
const ZERO = `0x${'0'.repeat(64)}`;
const POOL_KEY = {
  token0: STRK,
  token1: TOKEN,
  fee: 3402823669209384634633746074317682114n,
  tickSpacing: 1000n,
  extension: ZERO,
};

const ctx = { network, isLaunchToken: (a: string) => a === TOKEN };

type Fixture = { receipt: { events: RawEvent[] } };

function decodeAll(fx: Fixture): (EmittedEvent | null)[] {
  return fx.receipt.events.map((ev) => decodeEvent(ev, ctx));
}

function ofKind<K extends DecodedEvent['kind']>(
  events: (EmittedEvent | null)[],
  kind: K,
): (Extract<DecodedEvent, { kind: K }> & { emitter: string })[] {
  return events.filter((e) => e?.kind === kind) as (Extract<DecodedEvent, { kind: K }> & {
    emitter: string;
  })[];
}

function only<K extends DecodedEvent['kind']>(events: (EmittedEvent | null)[], kind: K) {
  const found = ofKind(events, kind);
  expect(found).toHaveLength(1);
  return found[0] as NonNullable<(typeof found)[0]>;
}

const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
const U128 = 2n ** 128n;
const u256 = (n: bigint) => [hex(n % U128), hex(n / U128)];
const i129 = (n: bigint) => (n < 0n ? [hex(-n), '0x1'] : [hex(n), '0x0']);

function counts(events: (EmittedEvent | null)[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of events) {
    const k = e?.kind ?? 'null';
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

describe('SELECTORS', () => {
  it('match the selectors in the captured receipts', () => {
    const ev = launchFx.receipt.events;
    expect(SELECTORS.Transfer).toBe(normalizeAddress(ev[0]?.keys[0] ?? ''));
    expect(SELECTORS.PoolInitialized).toBe(normalizeAddress(ev[1]?.keys[0] ?? ''));
    expect(SELECTORS.PositionUpdated).toBe(normalizeAddress(ev[4]?.keys[0] ?? ''));
    expect(SELECTORS.Swapped).toBe(normalizeAddress(ev[12]?.keys[0] ?? ''));
    expect(SELECTORS.TokenLaunched).toBe(normalizeAddress(ev[19]?.keys[0] ?? ''));
    expect(SELECTORS.Claimed).toBe(normalizeAddress(claimFx.receipt.events[2]?.keys[0] ?? ''));
    expect(SELECTORS.Notified).toBe(normalizeAddress(collectFx.receipt.events[6]?.keys[0] ?? ''));
    expect(SELECTORS.FeesCollected).toBe(
      normalizeAddress(collectFx.receipt.events[7]?.keys[0] ?? ''),
    );
  });

  it('are sn_keccak of the Cairo event names, as 0x plus 64 hex digits', () => {
    for (const [name, sel] of Object.entries(SELECTORS)) {
      expect(sel).toBe(normalizeAddress(hash.getSelectorFromName(name)));
    }
  });
});

describe('selectorOf', () => {
  it('gives the entry point selector a captured transaction calls', () => {
    // The launch multicall is [call count, contract, selector, ...]: one call to `launch`.
    expect(selectorOf('launch')).toBe(normalizeAddress(launchFx.transaction.calldata[2] ?? ''));
  });

  it('gives the same selector as SELECTORS for an event name', () => {
    expect(selectorOf('Transfer')).toBe(SELECTORS.Transfer);
  });
});

describe('launch receipt', () => {
  const events = decodeAll(launchFx);

  it('decodes one TokenLaunched, pool init, position update, swap and position NFT', () => {
    expect(counts(events)).toEqual({
      Transfer: 8,
      PoolInitialized: 1,
      NftTransfer: 1,
      PositionUpdated: 1,
      EkuboSwapped: 1,
      TokenLaunched: 1,
      // STRK transfers and approvals, LaunchToken approvals.
      null: 8,
    });
  });

  it('decodes TokenLaunched', () => {
    expect(only(events, 'TokenLaunched')).toEqual({
      kind: 'TokenLaunched',
      emitter: network.launcher,
      token: TOKEN,
      creator: DEPLOYER,
      quoteToken: STRK,
      taxBps: 100,
      creatorWalletBps: 5000,
      guardSeconds: 600n,
      positionId: 11418n,
      initialTick: 9490000n,
      memeIsToken0: false,
      devBuyOut: 13094293777256364258034n,
      viaAgent: false,
    });
  });

  it('decodes PoolInitialized', () => {
    expect(only(events, 'PoolInitialized')).toEqual({
      kind: 'PoolInitialized',
      emitter: network.ekubo.core,
      poolKey: POOL_KEY,
      initialTick: 9490000n,
      sqrtRatio: 2563227153285827930653032413266786751n + 115n * U128,
    });
  });

  it('decodes PositionUpdated with a negative lower bound', () => {
    expect(only(events, 'PositionUpdated')).toEqual({
      kind: 'PositionUpdated',
      emitter: network.ekubo.core,
      locker: network.ekubo.positions,
      poolKey: POOL_KEY,
      salt: 11418n,
      bounds: { lower: -88722000n, upper: 9490000n },
      liquidityDelta: 8695082634840783725258078n,
      delta: { amount0: 0n, amount1: 999999999999999999999999971n },
    });
  });

  it('decodes the dev buy as EkuboSwapped', () => {
    expect(only(events, 'EkuboSwapped')).toEqual({
      kind: 'EkuboSwapped',
      emitter: network.ekubo.core,
      locker: network.ekubo.router,
      poolKey: POOL_KEY,
      amount: 1000000000000000000n,
      isToken1: false,
      sqrtRatioLimit: 18446748437148339061n,
      skipAhead: 0n,
      delta: { amount0: 1000000000000000000n, amount1: -13094293777256364258034n },
      sqrtRatioAfter: 2050781502472930153382342658095495063n + 115n * U128,
      tickAfter: 9489973n,
      liquidityAfter: 8695082634840783725258078n,
    });
  });

  it('decodes the position NFT mint to the Launcher', () => {
    expect(only(events, 'NftTransfer')).toEqual({
      kind: 'NftTransfer',
      emitter: network.ekubo.positionsNft,
      from: ZERO,
      to: network.launcher,
      tokenId: 11418n,
    });
  });

  it('decodes the LaunchToken mint and the refund burn as ERC20 Transfer', () => {
    const transfers = ofKind(events, 'Transfer');
    expect(transfers.every((t) => t.emitter === TOKEN)).toBe(true);
    expect(transfers[0]).toEqual({
      kind: 'Transfer',
      emitter: TOKEN,
      from: ZERO,
      to: network.launcher,
      value: 1000000000000000000000000000n,
    });
    expect(transfers.find((t) => t.to === ZERO)).toEqual({
      kind: 'Transfer',
      emitter: TOKEN,
      from: network.launcher,
      to: ZERO,
      value: 29n,
    });
  });
});

describe('buy receipt', () => {
  const events = decodeAll(buyFx);

  it('decodes TradeRouterSwapped with STRK in', () => {
    expect(only(events, 'TradeRouterSwapped')).toEqual({
      kind: 'TradeRouterSwapped',
      emitter: network.tradeRouter,
      trader: DEPLOYER,
      tokenIn: STRK,
      amountIn: 500000000000000000n,
      tokenOut: TOKEN,
      amountOut: 6527377367397002726196n,
      fee: 1500000000000000n,
    });
  });

  it('decodes the Ekubo swap of the input net of the fee', () => {
    const swap = only(events, 'EkuboSwapped');
    expect(swap.amount).toBe(498500000000000000n);
    expect(swap.isToken1).toBe(false);
    expect(swap.delta).toEqual({ amount0: 498500000000000000n, amount1: -6527377367397002726196n });
    expect(swap.tickAfter).toBe(9489960n);
  });
});

describe('sell receipt', () => {
  const events = decodeAll(sellFx);

  it('decodes TradeRouterSwapped with the meme in', () => {
    expect(only(events, 'TradeRouterSwapped')).toEqual({
      kind: 'TradeRouterSwapped',
      emitter: network.tradeRouter,
      trader: DEPLOYER,
      tokenIn: TOKEN,
      amountIn: 1000000000000000000000n,
      tokenOut: STRK,
      amountOut: 74626727070312525n,
      fee: 3000000000000000000n,
    });
  });

  it('decodes a token1-in swap with a two-word sqrt ratio limit', () => {
    const swap = only(events, 'EkuboSwapped');
    expect(swap.amount).toBe(997000000000000000000n);
    expect(swap.isToken1).toBe(true);
    expect(swap.sqrtRatioLimit).toBe(
      147820330697885451836970967903133202728n + 18446739710271796309n * U128,
    );
    expect(swap.delta).toEqual({ amount0: -74626727070312525n, amount1: 997000000000000000000n });
    expect(swap.tickAfter).toBe(9489962n);
  });
});

describe('collect receipt', () => {
  const events = decodeAll(collectFx);

  it('decodes FeesCollected', () => {
    expect(only(events, 'FeesCollected')).toEqual({
      kind: 'FeesCollected',
      emitter: network.launcher,
      token: TOKEN,
      split: {
        creatorMeme: 1993999999999999999n,
        burnMeme: 5982000000000000000n,
        creatorQuote: 2996999999999999n,
        creatorBuybackQuote: 2997000000000000n,
        protocolQuote: 5994000000000000n,
      },
    });
  });

  it('decodes Notified', () => {
    expect(only(events, 'Notified')).toEqual({
      kind: 'Notified',
      emitter: network.feeRouter,
      meme: TOKEN,
      quote: STRK,
      creatorBuybackQuote: 2997000000000000n,
      protocolQuote: 5994000000000000n,
    });
  });

  it('decodes the burn of the burn share', () => {
    const burn = ofKind(events, 'Transfer').filter((t) => t.to === ZERO);
    expect(burn).toEqual([
      {
        kind: 'Transfer',
        emitter: TOKEN,
        from: network.launcher,
        to: ZERO,
        value: 5982000000000000000n,
      },
    ]);
  });
});

describe('claim receipt', () => {
  const events = decodeAll(claimFx);

  it('decodes Claimed to the deployer', () => {
    expect(only(events, 'Claimed')).toEqual({
      kind: 'Claimed',
      emitter: network.launcher,
      token: TOKEN,
      payoutWallet: normalizeAddress(claimFx.transaction.sender_address),
      quote: 2996999999999999n,
      meme: 1993999999999999999n,
    });
  });
});

describe('decodeEvent dispatch', () => {
  const swap = launchFx.receipt.events[12] as RawEvent;

  it('throws DecodeError on a truncated Ekubo Swapped (20 felts)', () => {
    const truncated = { ...swap, data: swap.data.slice(0, 20) };
    expect(() => decodeEvent(truncated, ctx)).toThrow(DecodeError);
    expect(() => decodeEvent(truncated, ctx)).toThrow(
      expect.objectContaining({ kind: 'EkuboSwapped', section: 'data', expected: 21, actual: 20 }),
    );
  });

  it('throws DecodeError on leftover felts and on extra keys', () => {
    expect(() => decodeEvent({ ...swap, data: [...swap.data, '0x0'] }, ctx)).toThrow(
      expect.objectContaining({ kind: 'EkuboSwapped', section: 'data', expected: 21, actual: 22 }),
    );
    expect(() => decodeEvent({ ...swap, keys: [...swap.keys, '0x0'] }, ctx)).toThrow(
      expect.objectContaining({ kind: 'EkuboSwapped', section: 'keys', expected: 0, actual: 1 }),
    );
  });

  it('returns null for an unrelated selector', () => {
    const sel = hash.getSelectorFromName('SomethingElse');
    expect(decodeEvent({ from_address: network.launcher, keys: [sel], data: [] }, ctx)).toBeNull();
    expect(
      decodeEvent({ from_address: network.ekubo.core, keys: [sel], data: [] }, ctx),
    ).toBeNull();
    expect(decodeEvent({ from_address: TOKEN, keys: [sel], data: [] }, ctx)).toBeNull();
  });

  it('returns null for an event with no keys', () => {
    expect(decodeEvent({ from_address: network.launcher, keys: [], data: [] }, ctx)).toBeNull();
  });

  it('dispatches on the emitter, not on the selector alone', () => {
    // The same `Swapped` selector takes the TradeRouter layout when the TradeRouter emits it,
    // so Ekubo's 21-felt layout is rejected there; other contracts' `Swapped` is not tracked.
    expect(() => decodeEvent({ ...swap, from_address: network.tradeRouter }, ctx)).toThrow(
      expect.objectContaining({ kind: 'TradeRouterSwapped', section: 'keys' }),
    );
    expect(decodeEvent({ ...swap, from_address: TOKEN }, ctx)).toBeNull();
    expect(decodeEvent({ ...swap, from_address: network.launcher }, ctx)).toBeNull();
    // ERC20 Transfer is decoded only for launch tokens: STRK transfers are not tracked.
    const strkTransfer = launchFx.receipt.events[11] as RawEvent;
    expect(normalizeAddress(strkTransfer.from_address)).toBe(STRK);
    expect(decodeEvent(strkTransfer, ctx)).toBeNull();
    // The position NFT Transfer layout is decoded only from the Positions NFT.
    const nft = launchFx.receipt.events[3] as RawEvent;
    expect(decodeEvent({ ...nft, from_address: network.launcher }, ctx)).toBeNull();
    // Starkets events are decoded only from the network's own contracts.
    const launched = launchFx.receipt.events[19] as RawEvent;
    expect(decodeEvent({ ...launched, from_address: network.feeRouter }, ctx)).toBeNull();
    expect(decodeEvent({ ...launched, from_address: TOKEN }, ctx)).toBeNull();
  });

  it('accepts unpadded and padded addresses alike', () => {
    const launched = launchFx.receipt.events[19] as RawEvent;
    expect(decodeEvent({ ...launched, from_address: network.launcher }, ctx)?.kind).toBe(
      'TokenLaunched',
    );
  });

  it('throws DecodeError on a Transfer of the wrong length from a launch token', () => {
    const t = launchFx.receipt.events[0] as RawEvent;
    expect(() => decodeEvent({ ...t, data: ['0x1'] }, ctx)).toThrow(DecodeError);
  });
});

describe('Positions NFT Transfer layouts', () => {
  const nft = launchFx.receipt.events[3] as RawEvent;
  const OWNER = '0x0109f122762538d8f190337265d7598abf755a3547b4ffa805f862b30f1c0bf5';
  const BIG_ID = 2n ** 130n + 11418n;

  it('decodes the unkeyed shape captured on mainnet', () => {
    // Mainnet has no Starkets deployment yet; the decoder only needs the Ekubo addresses.
    const placeholder = '0x1';
    const mainnet = resolveNetwork(
      {
        ...NETWORK_CONFIGS.mainnet,
        deployment: {
          launcher: placeholder,
          quoteRegistry: placeholder,
          feeRouter: placeholder,
          tradeRouter: placeholder,
          block: 0,
        },
      },
      {},
    );
    const ev = nftMainnetFx.event as RawEvent;
    expect(ev.keys).toHaveLength(1);
    expect(ev.data).toHaveLength(4);
    expect(decodeEvent(ev, { network: mainnet, isLaunchToken: () => false })).toEqual({
      kind: 'NftTransfer',
      emitter: mainnet.ekubo.positionsNft,
      from: ZERO,
      to: OWNER,
      tokenId: 0x22f8den,
    });
  });

  it('decodes the keyed OpenZeppelin ERC721 shape', () => {
    const keyed = {
      from_address: network.ekubo.positionsNft,
      keys: [SELECTORS.Transfer, network.launcher, OWNER, ...u256(BIG_ID)],
      data: [],
    };
    expect(decodeEvent(keyed, ctx)).toEqual({
      kind: 'NftTransfer',
      emitter: network.ekubo.positionsNft,
      from: network.launcher,
      to: OWNER,
      tokenId: BIG_ID,
    });
  });

  it('rejects every other shape', () => {
    const felts = [network.launcher, OWNER, '0x2c9a', '0x0'];
    const shapes: [string[], string[]][] = [
      [felts.slice(0, 2), felts.slice(2)], // ERC20-like: 2 keys, 2 data
      [[], felts.slice(0, 3)], // unkeyed, one data felt short
      [[], [...felts, '0x0']], // unkeyed, one data felt extra
      [felts.slice(0, 3), []], // keyed, one key short
      [felts, ['0x0']], // keyed, with data
      [felts, felts], // both
    ];
    for (const [keys, data] of shapes) {
      const ev = { ...nft, keys: [SELECTORS.Transfer, ...keys], data };
      expect(() => decodeEvent(ev, ctx)).toThrow(DecodeError);
      expect(() => decodeEvent(ev, ctx)).toThrow(expect.objectContaining({ kind: 'NftTransfer' }));
    }
  });

  it('range-checks the keyed shape', () => {
    const keyed = {
      from_address: network.ekubo.positionsNft,
      keys: [SELECTORS.Transfer, network.launcher, OWNER, hex(U128), '0x0'],
      data: [],
    };
    expect(() => decodeEvent(keyed, ctx)).toThrow(
      expect.objectContaining({ kind: 'NftTransfer', section: 'keys' }),
    );
  });
});

// Events the smoke launch did not emit, built from the Cairo field order with distinct values.
const A = '0x0000000000000000000000000000000000000000000000000000000000000a01';
const B = '0x0000000000000000000000000000000000000000000000000000000000000b02';
const C = '0x0000000000000000000000000000000000000000000000000000000000000c03';
const BIG = 2n ** 200n + 12345n;

const synthetic: { from: string; keys: string[]; data: string[]; expected: DecodedEvent }[] = [
  {
    from: network.launcher,
    keys: [SELECTORS.GradArmed, A],
    data: ['0x65f0a1b2'],
    expected: { kind: 'GradArmed', token: A, at: 0x65f0a1b2n },
  },
  {
    from: network.launcher,
    keys: [SELECTORS.GradReset, A],
    data: [],
    expected: { kind: 'GradReset', token: A },
  },
  {
    from: network.launcher,
    keys: [SELECTORS.Graduated, A],
    data: ['0x65f0a1b3'],
    expected: { kind: 'Graduated', token: A, at: 0x65f0a1b3n },
  },
  {
    from: network.feeRouter,
    keys: [SELECTORS.Split],
    data: ['0x2', ...u256(11n), ...u256(BIG), ...u256(13n)],
    expected: { kind: 'Split', stage: 2, buyback: 11n, treasury: BIG, growth: 13n },
  },
  {
    from: network.feeRouter,
    keys: [SELECTORS.StageAdvanced],
    data: u256(50000000001n),
    expected: { kind: 'StageAdvanced', atInflow: 50000000001n },
  },
  {
    from: network.feeRouter,
    keys: [SELECTORS.ProtocolConverted, A],
    data: [...u256(BIG), ...u256(7n)],
    expected: { kind: 'ProtocolConverted', quote: A, amountIn: BIG, usdcOut: 7n },
  },
  {
    from: network.feeRouter,
    keys: [SELECTORS.BuybackBurned, A],
    data: [B, ...u256(5n), ...u256(BIG)],
    expected: { kind: 'BuybackBurned', token: A, tokenIn: B, amountIn: 5n, burned: BIG },
  },
  {
    from: network.feeRouter,
    keys: [SELECTORS.FeeWalletsUpdated],
    data: [A, B],
    expected: { kind: 'FeeWalletsUpdated', treasury: A, growth: B },
  },
  {
    from: network.feeRouter,
    keys: [SELECTORS.PlatformTokenSet],
    data: [C],
    expected: { kind: 'PlatformTokenSet', token: C },
  },
  {
    from: network.quoteRegistry,
    keys: [SELECTORS.QuoteProposed, A],
    data: [...i129(-7000n), '0x1', '0x0', '0x6600aa00'],
    expected: {
      kind: 'QuoteProposed',
      token: A,
      config: { startTick: -7000n, isStock: true, enabled: false },
      eta: 0x6600aa00n,
    },
  },
  {
    from: network.quoteRegistry,
    keys: [SELECTORS.QuoteExecuted, A],
    data: [...i129(9490000n), '0x0', '0x1'],
    expected: {
      kind: 'QuoteExecuted',
      token: A,
      config: { startTick: 9490000n, isStock: false, enabled: true },
    },
  },
  {
    from: network.quoteRegistry,
    keys: [SELECTORS.QuoteCancelled, A],
    data: [],
    expected: { kind: 'QuoteCancelled', token: A },
  },
  {
    from: network.quoteRegistry,
    keys: [SELECTORS.QuoteEnabled, A],
    data: ['0x1'],
    expected: { kind: 'QuoteEnabled', token: A, enabled: true },
  },
];

describe('events outside the smoke launch', () => {
  for (const s of synthetic) {
    const ev = { from_address: s.from, keys: s.keys, data: s.data };

    it(`decodes ${s.expected.kind} in Cairo field order`, () => {
      expect(decodeEvent(ev, ctx)).toEqual({ ...s.expected, emitter: s.from });
    });

    it(`rejects ${s.expected.kind} with a felt missing or extra`, () => {
      expect(() => decodeEvent({ ...ev, data: [...s.data, '0x0'] }, ctx)).toThrow(DecodeError);
      if (s.data.length > 0) {
        expect(() => decodeEvent({ ...ev, data: s.data.slice(1) }, ctx)).toThrow(DecodeError);
      }
      expect(() => decodeEvent({ ...ev, keys: [...s.keys, A] }, ctx)).toThrow(DecodeError);
    });
  }
});

describe('FeltCursor', () => {
  const cursor = (felts: string[]) => new FeltCursor('Test', 'data', felts);

  it('reads felts in order and fails on leftover felts', () => {
    const c = cursor(['0x1', '0x2']);
    expect(c.readFelt()).toBe(1n);
    expect(() => c.end()).toThrow(DecodeError);
    expect(c.readFelt()).toBe(2n);
    expect(() => c.end()).not.toThrow();
  });

  it('fails when reading past the end, with the counts', () => {
    const c = cursor(['0x1']);
    expect(() => c.readU256()).toThrow(DecodeError);
    expect(() => cursor([]).readFelt()).toThrow(/Test data: expected at least 1 felts, got 0/);
  });

  it('rejects malformed and out-of-field felts', () => {
    expect(() => cursor(['12']).readFelt()).toThrow(DecodeError);
    expect(() => cursor(['0x']).readFelt()).toThrow(DecodeError);
    expect(() => cursor([`0x${'f'.repeat(64)}`]).readFelt()).toThrow(DecodeError);
    expect(() => cursor([`0x${'0'.repeat(65)}`]).readFelt()).toThrow(DecodeError);
  });

  it('reads bool only from 0 or 1', () => {
    expect(cursor(['0x0']).readBool()).toBe(false);
    expect(cursor(['0x1']).readBool()).toBe(true);
    expect(() => cursor(['0x2']).readBool()).toThrow(DecodeError);
  });

  it('reads u256 as low then high, each below 2^128', () => {
    expect(cursor(['0x5', '0x1']).readU256()).toBe(U128 + 5n);
    const max = hex(U128 - 1n);
    expect(cursor([max, max]).readU256()).toBe(2n ** 256n - 1n);
    expect(() => cursor([hex(U128), '0x0']).readU256()).toThrow(DecodeError);
    expect(() => cursor(['0x0', hex(U128)]).readU256()).toThrow(DecodeError);
  });

  it('reads i129 as magnitude then sign', () => {
    expect(cursor(['0x7', '0x0']).readI129()).toBe(7n);
    expect(cursor(['0x7', '0x1']).readI129()).toBe(-7n);
    expect(cursor(['0x0', '0x1']).readI129()).toBe(0n);
    expect(Object.is(cursor(['0x0', '0x1']).readI129(), 0n)).toBe(true);
    expect(() => cursor(['0x7', '0x2']).readI129()).toThrow(DecodeError);
    expect(() => cursor([hex(U128), '0x0']).readI129()).toThrow(DecodeError);
  });

  it('range-checks small unsigned integers', () => {
    expect(cursor(['0xff']).readU8()).toBe(255);
    expect(() => cursor(['0x100']).readU8()).toThrow(DecodeError);
    expect(cursor(['0xffff']).readU16()).toBe(65535);
    expect(() => cursor(['0x10000']).readU16()).toThrow(DecodeError);
    expect(cursor(['0xffffffffffffffff']).readU64()).toBe(2n ** 64n - 1n);
    expect(() => cursor(['0x10000000000000000']).readU64()).toThrow(DecodeError);
    expect(() => cursor([hex(U128)]).readU128()).toThrow(DecodeError);
  });

  it('reads addresses in canonical form', () => {
    expect(cursor(['0xA01']).readAddress()).toBe(A);
  });

  it('reads a ByteArray as its bytes', () => {
    const text = 'Starkets: a stock-paired launchpad on Starknet';
    const ba = byteArray.byteArrayFromString(text);
    const felts = [
      hex(ba.data.length),
      ...ba.data.map((w) => hex(BigInt(w))),
      hex(BigInt(ba.pending_word)),
      hex(BigInt(ba.pending_word_len)),
    ];
    const c = cursor(felts);
    expect(c.readByteArray()).toEqual(Uint8Array.from(text, (ch) => ch.charCodeAt(0)));
    expect(() => c.end()).not.toThrow();
  });

  it('rejects a ByteArray with a bad pending length or an oversized word', () => {
    expect(() => cursor(['0x0', '0x0', '0x1f']).readByteArray()).toThrow(DecodeError);
    expect(() => cursor(['0x0', '0x100', '0x1']).readByteArray()).toThrow(DecodeError);
    expect(() => cursor(['0x1', hex(2n ** 248n), '0x0', '0x0']).readByteArray()).toThrow(
      DecodeError,
    );
    expect(() => cursor(['0x5', '0x0', '0x0']).readByteArray()).toThrow(DecodeError);
  });
});
