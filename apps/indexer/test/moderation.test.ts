import { type ClosableDb, createTestDb, moderation, tokens } from '@starkets/db';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { type ModerationIo, parseModerationArgs, runModerationCli } from '../src/moderation.ts';
import { felt } from './fake-rpc.ts';

const TOKEN = felt(0xabc);

const dbs: ClosableDb[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

describe('parseModerationArgs', () => {
  it('normalises the token and trims the reason', () => {
    expect(parseModerationArgs(['0xABC', 'hidden', '  spam  '])).toEqual({
      token: TOKEN,
      action: 'hidden',
      reason: 'spam',
    });
  });

  it.each([
    [[], /three arguments/],
    [['0xabc', 'hidden'], /three arguments/],
    [['0xabc', 'hidden', 'a', 'b'], /three arguments/],
    [['abc', 'hidden', 'spam'], /token/],
    [['0xnothex', 'hidden', 'spam'], /token/],
    [[`0x${'f'.repeat(64)}`, 'hidden', 'spam'], /token/],
    [['0xabc', 'delete', 'spam'], /action/],
    [['0xabc', 'HIDDEN', 'spam'], /action/],
    [['0xabc', 'hidden', '   '], /reason/],
    [['0xabc', 'hidden', 'two\nlines'], /reason/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseModerationArgs(argv)).toThrow(message);
  });
});

describe('runModerationCli', () => {
  async function harness(env: Record<string, string | undefined> = { DATABASE_URL: 'pg://x' }) {
    const db = await createTestDb();
    dbs.push(db);
    const out: string[] = [];
    const err: string[] = [];
    let opened = 0;
    const io: ModerationIo = {
      env,
      withDb: (_url, work) => {
        opened += 1;
        return work(db);
      },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      now: () => 1_800_000_000,
    };
    return { db, io, out, err, opened: () => opened };
  }

  it('exits 2 on bad input without opening the database', async () => {
    const h = await harness();
    expect(await runModerationCli(['0xabc', 'banned', 'spam'], h.io)).toBe(2);
    expect(h.opened()).toBe(0);
    expect(h.out).toEqual([]);
    expect(h.err.join('\n')).toMatch(/usage: pnpm --filter indexer moderate <token>/);
  });

  it('exits 2 without DATABASE_URL', async () => {
    const h = await harness({});
    expect(await runModerationCli(['0xabc', 'hidden', 'spam'], h.io)).toBe(2);
    expect(h.err).toEqual(['DATABASE_URL is not set']);
  });

  it('exits 1 when the database fails', async () => {
    const h = await harness();
    const io: ModerationIo = {
      ...h.io,
      withDb: async () => {
        throw new Error('connection refused');
      },
    };
    expect(await runModerationCli(['0xabc', 'hidden', 'spam'], io)).toBe(1);
    expect(h.err).toEqual(['moderation failed: connection refused']);
  });

  it('says when the token is not indexed, and still records the decision', async () => {
    const h = await harness();
    expect(await runModerationCli(['0xabc', 'flagged', 'pre-emptive'], h.io)).toBe(0);
    expect(h.out).toEqual([`flagged ${TOKEN} (not indexed yet): pre-emptive`]);
    expect(await h.db.select().from(moderation)).toHaveLength(1);
  });

  it('says when there is nothing to clear', async () => {
    const h = await harness();
    expect(await runModerationCli(['0xabc', 'clear', 'cleanup'], h.io)).toBe(0);
    expect(h.out).toEqual([`nothing to clear for ${TOKEN} (not indexed yet): cleanup`]);
  });

  it('refetch removes only metadata_unavailable, and says when there was nothing to remove', async () => {
    const h = await harness();
    await h.db.insert(tokens).values({
      address: TOKEN,
      creator: felt(0xc0),
      quote: felt(0x51),
      name: 'NVIDIA Moon',
      symbol: 'NVDAON',
      metadataUri: 'https://meta.example.com/token.json',
      taxBps: 100,
      creatorWalletBps: 5000,
      payoutWallet: felt(0xc0),
      guardSeconds: 600,
      launchedAt: 1_700_000_000,
      launchBlock: 100,
      positionId: 1n,
      poolId: felt(0x9001),
      memeIsToken0: false,
      initialTick: 0n,
      devBuyOut: 0n,
      viaAgent: false,
      flags: ['impersonation_risk', 'metadata_unavailable'],
    });

    expect(await runModerationCli([TOKEN, 'refetch', 'host is back'], h.io)).toBe(0);
    const [row] = await h.db.select().from(tokens).where(eq(tokens.address, TOKEN));
    expect(row?.flags).toEqual(['impersonation_risk']);
    expect(await h.db.select().from(moderation)).toEqual([]);

    expect(await runModerationCli([TOKEN, 'refetch', 'again'], h.io)).toBe(0);
    expect(h.out).toEqual([
      `metadata refetch queued for ${TOKEN}: host is back`,
      `nothing to refetch for ${TOKEN} (metadata not marked unavailable): again`,
    ]);
  });
});
