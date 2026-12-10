import { fromDecimalString, mulDiv, RAY, toDecimalString } from '@starkets/chain';
import { buybackBurns, feeCollections, protocolConfig, tradeRouterSwaps } from '@starkets/db';
import { replaySmoke, SMOKE_TOKEN } from '@starkets/indexer/testing';
import { describe, expect, it } from 'vitest';
import { appFor, felt, freshDb, get, NOW, own } from './support.ts';

const config = (platformToken: string | null) => ({
  network: 'sepolia' as const,
  treasury: felt(0x71),
  growth: felt(0x91),
  platformToken,
  stage: 1,
  treasuryInflowUsdc: 12_345_678_901n,
  stageThresholdUsdc: 50_000_000_000n,
  updatedBlock: 990,
});

describe('GET /v1/protocol', () => {
  it('reports the stage, the inflow toward the threshold and the fee totals', async () => {
    const replay = await replaySmoke(NOW - 1);
    const db = own(replay.db);
    await db.delete(protocolConfig);
    await db.insert(protocolConfig).values(config(SMOKE_TOKEN));
    await db.insert(buybackBurns).values({
      txHash: felt(0xb0b0),
      eventIndex: 0,
      txIndex: 0,
      blockNumber: replay.head,
      ts: NOW - 10,
      token: SMOKE_TOKEN,
      tokenIn: felt(0x5),
      amountIn: 1n,
      burned: 25n * 10n ** 17n,
    });
    const [fee] = await db.select().from(feeCollections);
    const instant = await db.select().from(tradeRouterSwaps);
    if (fee === undefined) throw new Error('no fee collection');
    const strkUsd = fromDecimalString('0.0595', RAY);

    const { status, body } = await get(appFor(db), '/v1/protocol');
    expect(status).toBe(200);
    expect(body.data).toEqual({
      stage: 1,
      treasury_inflow_usdc: '12345.678901',
      stage_threshold_usdc: '50000',
      platform_token: SMOKE_TOKEN,
      totals: {
        protocol_quote_usd: toDecimalString(mulDiv(fee.protocolQuote, strkUsd, 10n ** 18n), RAY),
        burned_platform_token: '2.5',
        instant_fees_usd: toDecimalString(
          instant.reduce((sum, s) => sum + s.feeUsdRay, 0n),
          RAY,
        ),
      },
    });
  });

  it('reports no platform token before one is set, and 503 before the state is indexed', async () => {
    const db = await freshDb();
    const app = appFor(db);
    const missing = await get(app, '/v1/protocol');
    expect(missing.status).toBe(503);
    expect(missing.body).toMatchObject({ error: { code: 'not_indexed' } });
    await db.insert(protocolConfig).values(config(null));
    expect((await get(app, '/v1/protocol')).body.data).toMatchObject({
      platform_token: null,
      totals: { protocol_quote_usd: '0', burned_platform_token: '0', instant_fees_usd: '0' },
    });
  });
});
