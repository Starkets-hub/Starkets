/**
 * Captures Ekubo Router quotes on Sepolia against the SMOKE launch pool as test fixtures.
 *
 * Each case sends one `quote_multihop_swap` view call through this package's own encoder and
 * stores the exact `starknet_call` request, the Router's result and the block it ran at under
 * `test/fixtures/sepolia/quote-<name>.json`. Read-only: it never sends a transaction and uses
 * no key. The RPC is `STARKNET_RPC_URL` or the Sepolia default from `@starkets/chain`.
 *
 * Usage: pnpm --filter @starkets/trade capture
 *
 * The script is TypeScript run by Node directly. The `capture` command passes
 * `--experimental-strip-types`, which Node 22.12 to 22.17 need (later versions strip types by
 * default), so it runs on every Node the repository supports.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadNetwork, normalizeAddress } from '@starkets/chain';
import {
  type FetchLike,
  jsonRpcQuoteRpc,
  QuoteError,
  quoteExactIn,
  quoteExactOut,
} from '../src/quote.ts';
import { poolKeyFromApi, type Route } from '../src/routes.ts';

const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
/** SMOKE, launched on Sepolia in transaction 0x0781b209...5564 (block 19315996). */
const SMOKE = '0x074d3c3a5dee5d336313fdbaa055091fec5bd76374818d68187c551276d0f3d4';
/** The SMOKE launch pool as Ekubo Core's PoolInitialized event reports it: 1% fee. */
const SMOKE_POOL = {
  token0: STRK,
  token1: SMOKE,
  fee: 0x28f5c28f5c28f5c28f5c28f5c28f5c2n.toString(),
  tick_spacing: '1000',
  extension: '0x0',
};

interface Case {
  name: string;
  mode: 'exact_in' | 'exact_out';
  tokenIn: string;
  tokenOut: string;
  amount: bigint;
}

const CASES: Case[] = [
  // Buy SMOKE with exactly 1 STRK.
  { name: 'exact-in', mode: 'exact_in', tokenIn: STRK, tokenOut: SMOKE, amount: 10n ** 18n },
  // Buy exactly 1,000 SMOKE.
  { name: 'exact-out', mode: 'exact_out', tokenIn: STRK, tokenOut: SMOKE, amount: 10n ** 21n },
  // Sell 1,000,000,000 SMOKE: far more than the STRK the pool holds in range.
  {
    name: 'exact-in-partial',
    mode: 'exact_in',
    tokenIn: SMOKE,
    tokenOut: STRK,
    amount: 10n ** 27n,
  },
];

const OUT_DIR = join(import.meta.dirname, '..', 'test', 'fixtures', 'sepolia');

async function latestBlock(url: string): Promise<number> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'starknet_blockNumber', params: [] }),
  });
  const body = (await res.json()) as { result?: unknown };
  if (typeof body.result !== 'number') throw new Error('starknet_blockNumber: no block number');
  return body.result;
}

async function main(): Promise<void> {
  const network = loadNetwork('sepolia', process.env);
  const block = await latestBlock(network.rpcUrl);
  await mkdir(OUT_DIR, { recursive: true });
  const route = (c: Case): Route => [
    {
      pool: poolKeyFromApi(SMOKE_POOL),
      tokenIn: normalizeAddress(c.tokenIn),
      tokenOut: normalizeAddress(c.tokenOut),
    },
  ];
  for (const c of CASES) {
    let request: unknown;
    let result: unknown;
    const recorder: FetchLike = async (url, init) => {
      request = (JSON.parse(init.body) as { params: { request: unknown } }).params.request;
      const res = await fetch(url, init);
      const json = (await res.json()) as { result?: unknown };
      result = json.result;
      return { ok: res.ok, status: res.status, json: async () => json };
    };
    const rpc = jsonRpcQuoteRpc(network.rpcUrl, {
      fetch: recorder,
      blockId: { block_number: block },
    });
    let outcome: string;
    try {
      outcome =
        c.mode === 'exact_in'
          ? `amount_out ${(await quoteExactIn(rpc, network.ekubo.router, route(c), c.amount)).amountOut}`
          : `amount_in ${(await quoteExactOut(rpc, network.ekubo.router, route(c), c.amount)).amountIn}`;
    } catch (e) {
      if (!(e instanceof QuoteError) || e.code !== 'insufficient_liquidity') throw e;
      outcome = 'insufficient_liquidity';
    }
    const fixture = {
      name: c.name,
      network: network.name,
      block,
      router: network.ekubo.router,
      pool: SMOKE_POOL,
      mode: c.mode,
      tokenIn: c.tokenIn,
      tokenOut: c.tokenOut,
      amount: c.amount.toString(),
      request,
      result,
      outcome,
    };
    await writeFile(join(OUT_DIR, `quote-${c.name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`${c.name} at block ${block}: ${outcome}`);
  }
}

await main();
