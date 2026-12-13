import { feeCollections, pointsLedger } from '@starkets/db';
import { describe, expect, it, vi } from 'vitest';
import {
  addBalance,
  addToken,
  appFor,
  felt,
  freshDb,
  get,
  meme,
  moderate,
  NOW,
  Q128,
  USDC,
} from './support.ts';

const ME = felt(0x5e1f);
const OTHER = felt(0x0e0e);

describe('GET /v1/points', () => {
  async function ledger() {
    const db = await freshDb();
    await db.insert(pointsLedger).values([
      {
        account: ME,
        kind: 'trader',
        epochStart: NOW - 3600,
        ref: 'volume',
        amountMicro: 1_500_000n,
      },
      { account: ME, kind: 'lp', epochStart: NOW - 3600, ref: '1', amountMicro: 250_000n },
      {
        account: OTHER,
        kind: 'creator',
        epochStart: NOW - 3600,
        ref: meme(1),
        amountMicro: 9_000_000n,
      },
    ]);
    return appFor(db);
  }

  it('ranks the leaderboard, all kinds or one', async () => {
    const app = await ledger();
    expect((await get(app, '/v1/points/leaderboard')).body.data).toEqual([
      { rank: 1, account: OTHER, points: '9.000000' },
      { rank: 2, account: ME, points: '1.750000' },
    ]);
    expect((await get(app, '/v1/points/leaderboard?kind=lp&limit=1')).body.data).toEqual([
      { rank: 1, account: ME, points: '0.250000' },
    ]);
    expect((await get(app, '/v1/points/leaderboard?kind=bonus')).status).toBe(400);
  });

  it('totals one account by kind with its rank', async () => {
    const app = await ledger();
    expect((await get(app, `/v1/points/${ME}`)).body.data).toEqual({
      account: ME,
      total: '1.750000',
      by_kind: { trader: '1.500000', creator: '0.000000', lp: '0.250000' },
      rank: 2,
    });
    expect((await get(app, `/v1/points/${felt(0x999)}`)).body.data).toMatchObject({
      total: '0.000000',
      rank: null,
    });
  });
});

describe('GET /v1/accounts/:address', () => {
  it('fails with internal_error rather than scale fees in a quote it has no decimals for', async () => {
    const db = await freshDb();
    // A quote no network config lists: its decimals are unknown.
    const unknownQuote = felt(0x0bad);
    await addToken(db, { address: meme(1), creator: ME, payoutWallet: ME, quote: unknownQuote });
    await db.insert(feeCollections).values({
      txHash: felt(0xfee2),
      eventIndex: 0,
      txIndex: 0,
      blockNumber: 960,
      ts: NOW - 60,
      token: meme(1),
      creatorMeme: 0n,
      burnMeme: 0n,
      creatorQuote: 1_500_000n,
      creatorBuybackQuote: 0n,
      protocolQuote: 0n,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { status, body } = await get(appFor(db), `/v1/accounts/${ME}`);
      expect(status).toBe(500);
      expect(body).toMatchObject({ error: { code: 'internal_error' } });
      expect(String(error.mock.calls[0]?.[0])).toContain(
        `quote ${unknownQuote} has no config on sepolia`,
      );
    } finally {
      error.mockRestore();
    }
  });

  it('lists holdings with their value, created tokens, claimable fees and Points', async () => {
    const db = await freshDb();
    // $0.000001 per meme.
    await addToken(db, { address: meme(1), sqrtRatio: Q128 * 10n ** 9n, creator: ME });
    await addToken(db, { address: meme(2), creator: ME, payoutWallet: ME });
    await addToken(db, { address: meme(3), creator: ME });
    await moderate(db, meme(3), 'hidden');
    await addBalance(db, meme(1), ME, 3n * 10n ** 24n);
    await addBalance(db, meme(2), ME, 10n ** 18n);
    await addBalance(db, meme(3), ME, 0n);
    await db.insert(feeCollections).values({
      txHash: felt(0xfee1),
      eventIndex: 0,
      txIndex: 0,
      blockNumber: 960,
      ts: NOW - 60,
      token: meme(2),
      creatorMeme: 2n * 10n ** 18n,
      burnMeme: 0n,
      creatorQuote: 1_500_000n,
      creatorBuybackQuote: 0n,
      protocolQuote: 0n,
    });
    await db.insert(pointsLedger).values({
      account: ME,
      kind: 'creator',
      epochStart: NOW - 3600,
      ref: meme(1),
      amountMicro: 1n,
    });
    const { status, body } = await get(appFor(db), `/v1/accounts/${ME}`);
    expect(status).toBe(200);
    expect(body.data).toEqual({
      holdings: [
        { token: meme(1), amount: '3000000', value_usd: '3' },
        { token: meme(2), amount: '1', value_usd: null },
      ],
      created: [meme(2), meme(1)].map((token) => expect.objectContaining({ token })),
      claimable: [
        {
          token: meme(2),
          quote: { address: USDC, symbol: 'USDC', kind: 'crypto' },
          quote_amount: '1.5',
          meme_amount: '2',
        },
      ],
      points: {
        account: ME,
        total: '0.000001',
        by_kind: { trader: '0.000000', creator: '0.000001', lp: '0.000000' },
        rank: 1,
      },
    });
  });
});
