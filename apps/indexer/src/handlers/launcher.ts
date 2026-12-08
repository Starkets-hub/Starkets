/**
 * Launcher events. Each TokenLaunched adds the token and its launch pool, which also makes the
 * poller follow the token's transfers from then on. Fee collections, claims and graduation
 * milestones are stored as raw rows.
 */
import { type DecodedEvent, type PoolKey, poolId } from '@starkets/chain';
import { claims, type DbTx, feeCollections, tokens, transfers, ZERO_FELT } from '@starkets/db';
import { and, eq, sql } from 'drizzle-orm';
import type { EventMeta, Handler, RangeEvent } from '../poller.ts';
import type { Rpc } from '../rpc.ts';
import type { HandlerDeps } from './deps.ts';
import { rebuildGraduation, recordGraduationEvent } from './graduation.ts';
import { type LaunchViews, readLaunchViews } from './launch-views.ts';
import { ensurePool, launchPoolKey } from './pools.ts';
import { rawColumns } from './raw.ts';

type TokenLaunched = Extract<DecodedEvent, { kind: 'TokenLaunched' }>;

const samePoolKey = (a: PoolKey, b: PoolKey) =>
  a.token0 === b.token0 &&
  a.token1 === b.token1 &&
  a.fee === b.fee &&
  a.tickSpacing === b.tickSpacing &&
  a.extension === b.extension;

export function createLauncherHandler(deps: HandlerDeps): Handler {
  const { network } = deps;
  // Views of the range's launches, read in `prepare` and consumed by `handle`.
  let views = new Map<string, LaunchViews>();

  async function launched(tx: DbTx, ev: TokenLaunched, meta: EventMeta): Promise<void> {
    const v = views.get(ev.token);
    if (v === undefined) throw new Error(`TokenLaunched ${ev.token} was not prepared`);
    const key = launchPoolKey(ev);
    const id = poolId(key);
    const inserted = await tx
      .insert(tokens)
      .values({
        address: ev.token,
        creator: ev.creator,
        quote: ev.quoteToken,
        name: v.name,
        symbol: v.symbol,
        metadataUri: v.metadataUri,
        taxBps: ev.taxBps,
        creatorWalletBps: ev.creatorWalletBps,
        payoutWallet: v.payoutWallet,
        // One of the Launcher's guard options, at most 1800.
        guardSeconds: Number(ev.guardSeconds),
        launchedAt: meta.blockTimestamp,
        launchBlock: meta.blockNumber,
        positionId: ev.positionId,
        poolId: id,
        memeIsToken0: ev.memeIsToken0,
        initialTick: ev.initialTick,
        devBuyOut: ev.devBuyOut,
        viaAgent: ev.viaAgent,
        // The launch transaction burns before it emits TokenLaunched (deposit dust).
        burned: sql`(select coalesce(sum(${transfers.amount}), 0) from ${transfers}
          where ${and(eq(transfers.token, ev.token), eq(transfers.to, ZERO_FELT))})`,
      })
      .onConflictDoNothing()
      .returning({ address: tokens.address });
    if (inserted.length === 0) return;
    await ensurePool(tx, { poolId: id, key, kind: 'launch' });
    await deps.onTokenLaunched?.(tx, ev.token);
  }

  return {
    addresses: () => [network.launcher],

    async prepare(events: readonly RangeEvent[], rpc: Rpc) {
      views = new Map();
      for (const { ev, meta } of events) {
        if (ev.kind !== 'TokenLaunched') continue;
        const v = await readLaunchViews(rpc, network, ev.token, meta.blockNumber);
        // The indexer derives launch pools from TokenLaunched alone (the dev buy precedes it);
        // a Launcher that built the pool differently must stop indexing, not mislabel swaps.
        if (!samePoolKey(v.poolKey, launchPoolKey(ev))) {
          throw new Error(
            `launch of ${ev.token}: the Launcher's pool key differs from the derived one`,
          );
        }
        views.set(ev.token, v);
      }
    },

    async handle(tx, ev, meta) {
      switch (ev.kind) {
        case 'TokenLaunched':
          await launched(tx, ev, meta);
          return;
        case 'FeesCollected':
          await tx
            .insert(feeCollections)
            .values({ ...rawColumns(meta), token: ev.token, ...ev.split })
            .onConflictDoNothing();
          return;
        case 'Claimed':
          await tx
            .insert(claims)
            .values({
              ...rawColumns(meta),
              token: ev.token,
              payoutWallet: ev.payoutWallet,
              quoteAmount: ev.quote,
              memeAmount: ev.meme,
            })
            .onConflictDoNothing();
          return;
        case 'GradArmed':
        case 'GradReset':
        case 'Graduated':
          await recordGraduationEvent(tx, ev, meta);
          return;
        default:
          return;
      }
    },

    async rebuild(tx) {
      views = new Map();
      await rebuildGraduation(tx);
    },
  };
}
