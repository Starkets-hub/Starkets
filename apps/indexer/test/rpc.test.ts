import { describe, expect, it } from 'vitest';
import { createRpc, RpcError, RpcHttpError, type RpcOptions } from '../src/rpc.ts';
import { FakeChain, felt, transferEvent } from './fake-rpc.ts';

const URL = 'http://rpc.test';

function recordingRpc(chain: FakeChain, opts: RpcOptions = {}) {
  const delays: number[] = [];
  const rpc = createRpc(URL, {
    fetch: chain.fetch,
    random: () => 0.5,
    sleep: async (ms) => {
      delays.push(ms);
    },
    ...opts,
  });
  return { rpc, delays };
}

describe('createRpc', () => {
  it('retries HTTP 429, 5xx and network errors with growing, jittered delays', async () => {
    const chain = new FakeChain(100);
    chain.fail({ status: 429 });
    chain.fail({ status: 503 });
    chain.fail({ network: true });
    chain.fail({ status: 500 });
    const { rpc, delays } = recordingRpc(chain);

    expect(await rpc.blockNumber()).toBe(100);
    expect(delays).toHaveLength(4);
    for (let i = 1; i < delays.length; i++) {
      expect(delays[i]).toBeGreaterThan(delays[i - 1] as number);
    }
  });

  it('retries HTTP 408 and 425 too', async () => {
    const chain = new FakeChain(100);
    chain.fail({ status: 408 });
    chain.fail({ status: 425 });
    const { rpc, delays } = recordingRpc(chain);

    expect(await rpc.blockNumber()).toBe(100);
    expect(delays).toHaveLength(2);
  });

  it('waits at least Retry-After, within the same cap', async () => {
    const chain = new FakeChain(100);
    chain.fail({ status: 429, retryAfter: '2' });
    chain.fail({ status: 503, retryAfter: '120' });
    chain.fail({ status: 429, retryAfter: 'soon' });
    const { rpc, delays } = recordingRpc(chain);

    expect(await rpc.blockNumber()).toBe(100);
    // The third header is unparsable, so the jittered backoff (0.75 x 1000 ms) applies.
    expect(delays).toEqual([2_000, 30_000, 750]);
  });

  it('retries JSON-RPC errors that report provider load, and only those', async () => {
    const chain = new FakeChain(100);
    chain.fail({ rpcError: { code: -32005, message: 'limit exceeded' } });
    chain.fail({ rpcError: { code: -32603, message: 'Internal error: upstream timed out' } });
    const { rpc, delays } = recordingRpc(chain);
    expect(await rpc.blockNumber()).toBe(100);
    expect(delays).toHaveLength(2);

    chain.fail({ rpcError: { code: -32603, message: 'Internal error: invalid state diff' } });
    await expect(rpc.blockNumber()).rejects.toMatchObject({ name: 'RpcError', code: -32603 });
    expect(delays).toHaveLength(2);
  });

  it('caps every delay at maxBackoffMs', async () => {
    const chain = new FakeChain(100);
    chain.fail({ status: 429 }, 20);
    const { rpc, delays } = recordingRpc(chain, { random: () => 1 });

    expect(await rpc.blockNumber()).toBe(100);
    expect(delays).toHaveLength(20);
    expect(Math.max(...delays)).toBe(30_000);

    const capped = new FakeChain(100);
    capped.fail({ status: 502 }, 20);
    const small = recordingRpc(capped, { random: () => 1, maxBackoffMs: 1_000 });
    await small.rpc.blockNumber();
    expect(Math.max(...small.delays)).toBe(1_000);
  });

  it('never retries a JSON-RPC error such as invalid params', async () => {
    const chain = new FakeChain(100);
    const { rpc, delays } = recordingRpc(chain);

    const err = await rpc
      .getEvents({ fromBlock: 100, toBlock: 100, addresses: [felt(1)], chunkSize: 0 })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RpcError);
    expect(err).toMatchObject({ code: -32602, method: 'starknet_getEvents' });
    expect(chain.calls.get('starknet_getEvents')).toBe(1);
    expect(delays).toEqual([]);
  });

  it('does not retry an HTTP client error other than 429', async () => {
    const chain = new FakeChain(100);
    chain.fail({ status: 401 });
    const { rpc, delays } = recordingRpc(chain);

    await expect(rpc.blockNumber()).rejects.toMatchObject({
      name: 'RpcHttpError',
      status: 401,
    });
    await expect(rpc.blockNumber()).resolves.toBe(100);
    expect(delays).toEqual([]);
    expect(RpcHttpError).toBeDefined();
  });

  it('stops retrying once its signal aborts', async () => {
    const chain = new FakeChain(100);
    chain.fail({ status: 503 }, 5);
    const controller = new AbortController();
    const rpc = createRpc(URL, {
      fetch: chain.fetch,
      signal: controller.signal,
      sleep: async () => controller.abort(),
    });

    await expect(rpc.blockNumber()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('parses headers, event pages and transaction origins into normalised form', async () => {
    const chain = new FakeChain(100);
    const token = '0x7a';
    const block = chain.addBlock(
      {
        sender: '0xabc',
        calldata: ['0x1', '0xAbC'],
        events: [transferEvent(token, felt(1), felt(2), 3n)],
      },
      { sender: null, events: [transferEvent(token, felt(2), felt(1), 1n)] },
    );
    const { rpc } = recordingRpc(chain);

    expect(await rpc.getBlockHeader(101)).toEqual({
      number: 101,
      hash: block.hash,
      parentHash: chain.block(100).hash,
      timestamp: block.timestamp,
    });
    const page = await rpc.getEvents({
      fromBlock: 101,
      toBlock: 101,
      addresses: [token],
      chunkSize: 1,
    });
    expect(page.events).toEqual([
      {
        fromAddress: felt(0x7a),
        keys: block.txs[0]?.events[0]?.keys,
        data: block.txs[0]?.events[0]?.data,
        blockNumber: 101,
        blockHash: block.hash,
        txHash: block.txs[0]?.hash,
        txIndex: 0,
        eventIndex: 0,
      },
    ]);
    expect(page.continuationToken).toBe('1');
    // The sender is normalised; the calldata is kept as served.
    expect(await rpc.getTransactionOrigin(block.txs[0]?.hash as string)).toEqual({
      sender: felt(0xabc),
      calldata: ['0x1', '0xAbC'],
    });
    expect(await rpc.getTransactionOrigin(block.txs[1]?.hash as string)).toEqual({
      sender: null,
      calldata: null,
    });
  });

  it('serves calldata that is not a list of strings as null, without throwing', async () => {
    for (const calldata of [[1, 2], '0x1', { 0: '0x1' }, null, ['0x1', null]]) {
      const rpc = createRpc(URL, {
        fetch: async () =>
          new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { type: 'INVOKE', sender_address: '0xabc', calldata },
            }),
          ),
      });
      expect(await rpc.getTransactionOrigin(felt(1))).toEqual({
        sender: felt(0xabc),
        calldata: null,
      });
    }
  });
});

describe('createRpc call', () => {
  it('calls the entry point by selector at the given block and returns the result felts', async () => {
    const chain = new FakeChain(100);
    const seen: { calldata: readonly string[]; blockNumber: number }[] = [];
    chain.onCall(felt(0xc0), 'balance_of', (calldata, blockNumber) => {
      seen.push({ calldata, blockNumber });
      return ['0x5', '0x0'];
    });
    const { rpc } = recordingRpc(chain);

    const result = await rpc.call({
      contract: '0xc0',
      entrypoint: 'balance_of',
      calldata: [felt(7)],
      blockNumber: 100,
    });

    expect(result).toEqual(['0x5', '0x0']);
    expect(seen).toEqual([{ calldata: [felt(7)], blockNumber: 100 }]);
  });

  it('throws a contract error at once as RpcError, without retrying', async () => {
    const chain = new FakeChain(100);
    const { rpc, delays } = recordingRpc(chain);

    const call = rpc.call({ contract: felt(0xc0), entrypoint: 'missing', blockNumber: 100 });

    await expect(call).rejects.toMatchObject({ name: 'RpcError', code: 40 });
    expect(delays).toEqual([]);
  });
});
