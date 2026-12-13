import { readFileSync } from 'node:fs';
import { normalizeAddress, selectorOf } from '@starkets/chain';
import { describe, expect, it } from 'vitest';
import { outsideExecutionTargets, swapOrigin, traderOf } from '../src/trader.ts';
import { felt } from './fake-rpc.ts';

const RELAYER = felt(0x7e1a);
const ALICE = felt(0xa11ce);
const BOB = felt(0xb0b);
const ROUTER_TRADER = felt(0x7247);
const V2 = selectorOf('execute_from_outside_v2');
const V1 = selectorOf('execute_from_outside');
const TRANSFER = selectorOf('transfer');

/** One call of a Cairo 1 multicall: `to, selector, data_len, data...`. */
const call = (to: string, selector: string, data: string[] = []): string[] => [
  to,
  selector,
  `0x${data.length.toString(16)}`,
  ...data,
];

/** Cairo 1 multicall calldata from its calls. */
const multicall = (...calls: string[][]): string[] => [
  `0x${calls.length.toString(16)}`,
  ...calls.flat(),
];

/** An outside execution payload: its own content is never read. */
const payload = ['0x1', '0x2', '0x3', '0x4'];

const FORWARDER = felt(0xf0e);
const GAS_TOKEN = felt(0x57e);

/**
 * The AVNU paymaster's Forwarder call, as its relayer sends it: `execute` (or
 * `execute_sponsored`) on the forwarder with `[account, entrypoint, calldata_len, ...calldata,
 * gas_token, gas_amount_low, gas_amount_high]`, which runs `entrypoint` on `account`.
 */
const forwarded = (
  entry: 'execute' | 'execute_sponsored',
  account: string,
  entrypoint = V2,
  calldata: string[] = payload,
): string[] =>
  call(FORWARDER, selectorOf(entry), [
    account,
    entrypoint,
    `0x${calldata.length.toString(16)}`,
    ...calldata,
    GAS_TOKEN,
    '0x2a',
    '0x0',
  ]);

function fixtureCalldata(name: string): { sender: string; calldata: string[] } {
  const url = new URL(
    `../../../packages/chain/test/fixtures/sepolia/${name}.json`,
    import.meta.url,
  );
  const fx = JSON.parse(readFileSync(url, 'utf8')) as {
    transaction: { sender_address: string; calldata: string[] };
  };
  return {
    sender: normalizeAddress(fx.transaction.sender_address),
    calldata: fx.transaction.calldata,
  };
}

describe('outsideExecutionTargets', () => {
  it('finds no outside execution in the direct Sepolia smoke trades', () => {
    for (const name of ['buy', 'sell'] as const) {
      expect(outsideExecutionTargets(fixtureCalldata(name).calldata)).toEqual([]);
    }
  });

  it('finds the target of a v2 and a v1 outside execution among other calls', () => {
    const calldata = multicall(
      call(felt(0xfee), TRANSFER, ['0x5', '0x6', '0x0']),
      call(ALICE, V2, payload),
      call(BOB, V1, payload),
    );
    expect(outsideExecutionTargets(calldata)).toEqual([ALICE, BOB]);
  });

  it('finds the account of an outside execution relayed through the AVNU Forwarder', () => {
    for (const entry of ['execute', 'execute_sponsored'] as const) {
      expect(outsideExecutionTargets(multicall(forwarded(entry, ALICE)))).toEqual([ALICE]);
      expect(outsideExecutionTargets(multicall(forwarded(entry, BOB, V1)))).toEqual([BOB]);
      // Among other calls, such as a gas fee transfer.
      const calldata = multicall(
        call(felt(0xfee), TRANSFER, ['0x5', '0x6', '0x0']),
        forwarded(entry, ALICE),
      );
      expect(outsideExecutionTargets(calldata)).toEqual([ALICE]);
    }
  });

  it('reads no forwarded outside execution from data that only looks like one', () => {
    const lookalikes: string[][] = [
      // Another entry point.
      [ALICE, TRANSFER, '0x0'],
      // A calldata length past the data.
      [ALICE, V2, '0x99', ...payload],
      [ALICE, V2, `0x${'f'.repeat(60)}`],
      // Too short to hold the length.
      [ALICE, V2],
      // An account or an entry point that is not a felt.
      ['alice', V2, '0x0'],
      [ALICE, '0xzz', '0x0'],
      [`0x${'f'.repeat(64)}`, V2, '0x0'],
    ];
    for (const data of lookalikes) {
      // The multicall itself is well formed: no target, not null.
      expect(
        outsideExecutionTargets(multicall(call(FORWARDER, selectorOf('execute'), data))),
      ).toEqual([]);
    }
  });

  it('reads an empty multicall as one with no outside execution', () => {
    expect(outsideExecutionTargets(['0x0'])).toEqual([]);
  });

  it('rejects calldata that is not exactly the Cairo 1 multicall layout', () => {
    const good = multicall(call(ALICE, V2, payload));
    const malformed: (readonly string[] | null)[] = [
      null,
      [],
      // Truncated: the last data felt is missing.
      good.slice(0, -1),
      // Padded: a felt follows the last call.
      [...good, '0x0'],
      // More calls than the calldata holds.
      ['0x2', ...good.slice(1)],
      // A data length past the end.
      ['0x1', ALICE, V2, '0x99', ...payload],
      // A huge count and a huge length.
      [`0x${'f'.repeat(60)}`, ...good.slice(1)],
      ['0x1', ALICE, V2, `0x${'f'.repeat(60)}`, ...payload],
      // Values that are not felts.
      ['one', ...good.slice(1)],
      ['0x1', 'alice', V2, '0x0'],
      ['0x1', ALICE, '0xzz', '0x0'],
      ['0x1', ALICE, V2, '-1'],
      ['0x1', ALICE, `0x${'f'.repeat(64)}`, '0x0'],
      // A Cairo 0 account's layout: call array, then one calldata list.
      ['0x1', ALICE, V2, '0x0', '0x4', ...payload, '0x4', ...payload],
    ];
    for (const calldata of malformed) {
      expect(outsideExecutionTargets(calldata)).toBeNull();
    }
  });
});

describe('traderOf', () => {
  it('names the sender of a direct transaction', () => {
    for (const name of ['buy', 'sell'] as const) {
      const tx = fixtureCalldata(name);
      expect(traderOf(swapOrigin(tx), null)).toBe(tx.sender);
    }
  });

  it('names the TradeRouter trader of a routed swap, whatever relays or wraps it', () => {
    const origins = [
      fixtureCalldata('buy'),
      { sender: RELAYER, calldata: multicall(call(ALICE, V2, payload)) },
      { sender: RELAYER, calldata: multicall(forwarded('execute', ALICE)) },
      { sender: RELAYER, calldata: multicall(forwarded('execute_sponsored', ALICE)) },
      { sender: RELAYER, calldata: multicall(call(ALICE, V2, payload), call(BOB, V2, payload)) },
      { sender: RELAYER, calldata: ['not a felt'] },
      { sender: null, calldata: null },
    ];
    for (const tx of origins) expect(traderOf(swapOrigin(tx), ROUTER_TRADER)).toBe(ROUTER_TRADER);
  });

  it('names the user of an unrouted swap relayed through the AVNU Forwarder', () => {
    for (const entry of ['execute', 'execute_sponsored'] as const) {
      const origin = swapOrigin({ sender: RELAYER, calldata: multicall(forwarded(entry, ALICE)) });
      expect(origin).toEqual({ sender: RELAYER, outsideTargets: [ALICE] });
      expect(traderOf(origin, null)).toBe(ALICE);
    }
  });

  it('names the target of a single outside execution, not the relayer', () => {
    const origin = swapOrigin({
      sender: RELAYER,
      calldata: multicall(call(ALICE, V2, payload), call(felt(0xfee), TRANSFER, ['0x1'])),
    });
    expect(origin).toEqual({ sender: RELAYER, outsideTargets: [ALICE] });
    expect(traderOf(origin, null)).toBe(ALICE);
  });

  it('names the one target of several outside executions on the same account', () => {
    const origin = swapOrigin({
      sender: RELAYER,
      calldata: multicall(call(ALICE, V2, payload), call(ALICE, V1, payload)),
    });
    expect(traderOf(origin, null)).toBe(ALICE);
  });

  it('names the sender of an unrouted swap in a batch for several users', () => {
    for (const calldata of [
      multicall(call(ALICE, V2, payload), call(BOB, V2, payload)),
      multicall(forwarded('execute', ALICE), forwarded('execute_sponsored', BOB)),
      multicall(call(ALICE, V2, payload), forwarded('execute', BOB)),
    ]) {
      const origin = swapOrigin({ sender: RELAYER, calldata });
      expect(origin.outsideTargets).toEqual([ALICE, BOB]);
      expect(traderOf(origin, null)).toBe(RELAYER);
    }
  });

  it('falls back to the sender on calldata it cannot read, forwarder data included', () => {
    const forwarder = (data: string[]) => call(FORWARDER, selectorOf('execute'), data);
    for (const calldata of [
      null,
      ['0x1', ALICE, V2, '0x9'],
      ['not a felt'],
      // A forwarder call whose own length runs past the calldata.
      ['0x1', FORWARDER, selectorOf('execute'), '0x9', ALICE, V2, '0x4'],
      // Well-formed multicalls whose forwarder data is not an outside execution.
      multicall(forwarder([ALICE, V2, '0x99', ...payload])),
      multicall(forwarder(['alice', V2, '0x0'])),
      multicall(forwarder([ALICE])),
      multicall(forwarder([])),
    ]) {
      const origin = swapOrigin({ sender: RELAYER, calldata });
      expect(origin.outsideTargets).toEqual([]);
      expect(traderOf(origin, null)).toBe(RELAYER);
    }
  });

  it('names no trader for an unrouted swap in a transaction without a sender', () => {
    const origin = swapOrigin({ sender: null, calldata: multicall(call(ALICE, V2, payload)) });
    expect(traderOf(origin, null)).toBeNull();
  });
});
