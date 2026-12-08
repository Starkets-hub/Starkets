/**
 * Captures the Sepolia smoke-launch transactions as decoder fixtures.
 *
 * For each transaction it stores `starknet_getTransactionByHash` and
 * `starknet_getTransactionReceipt` under `test/fixtures/sepolia/<name>.json`, with object keys
 * sorted so that a re-capture of the same data is byte-identical. Read-only: it never sends a
 * transaction. The RPC is `STARKNET_RPC_URL` or the Sepolia default from `networks.ts`.
 *
 * Usage: pnpm --filter @starkets/chain capture
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadNetwork } from '../src/networks.ts';

/** The smoke launch recorded with the Sepolia deployment. */
const SMOKE_TXS = {
  launch: '0x0781b209e00cca8b10f7ac02665a90b6b3644f0890997b459318ddc192ca5564',
  buy: '0x019d6c0c91924b3c18e98e6f2270ba08253e57c21dde16f6b463b46cf9e0b1d6',
  sell: '0x01ffb129caa0950eee71642d6becb8301237c8f8360369b6d3f002d49d80052c',
  collect: '0x02dece9692a5fd9e5a9c18a2827fabedc15bd5540b8ff4e00d4982f82d55e9db',
  claim: '0x03f42e6f581d190468638ccf97e815700d0863c00be69fd0369f893359770661',
} as const;

const OUT_DIR = join(import.meta.dirname, '..', 'test', 'fixtures', 'sepolia');

let nextId = 1;

async function rpc(url: string, method: string, params: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { result?: unknown; error?: unknown };
  if (body.error !== undefined) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  if (body.result === undefined) throw new Error(`${method}: response has no result`);
  return body.result;
}

/** A copy of `value` with every object's keys in sorted order. Arrays keep their order. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

async function main(): Promise<void> {
  const network = loadNetwork('sepolia', process.env);
  await mkdir(OUT_DIR, { recursive: true });
  for (const [name, txHash] of Object.entries(SMOKE_TXS)) {
    const params = { transaction_hash: txHash };
    const transaction = await rpc(network.rpcUrl, 'starknet_getTransactionByHash', params);
    const receipt = await rpc(network.rpcUrl, 'starknet_getTransactionReceipt', params);
    const status = (receipt as { execution_status?: unknown }).execution_status;
    if (status !== 'SUCCEEDED') {
      throw new Error(`${name} ${txHash}: execution_status is ${JSON.stringify(status)}`);
    }
    const fixture = sortKeys({ name, network: network.name, receipt, transaction, txHash });
    const file = join(OUT_DIR, `${name}.json`);
    await writeFile(file, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
    const events = (receipt as { events: unknown[] }).events.length;
    console.log(`${name}: ${txHash} (${events} events)`);
  }
}

await main();
