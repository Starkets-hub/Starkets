/**
 * Graduation milestones: GradArmed (the tick first seen past the threshold), GradReset (it fell
 * back) and Graduated (held long enough, for good). Each is a raw `graduation_events` row; the
 * token's `grad_armed_at` and `graduated_at` follow the latest one of their kind.
 */
import type { DecodedEvent } from '@starkets/chain';
import { type DbTx, graduationEvents, tokens } from '@starkets/db';
import { desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { EventMeta } from '../poller.ts';
import { rawColumns } from './raw.ts';

type GraduationEvent = Extract<DecodedEvent, { kind: 'GradArmed' | 'GradReset' | 'Graduated' }>;

export async function recordGraduationEvent(
  tx: DbTx,
  ev: GraduationEvent,
  meta: EventMeta,
): Promise<void> {
  // A block timestamp the Launcher recorded: far below 2^53.
  const at = ev.kind === 'GradReset' ? null : Number(ev.at);
  const kind = ev.kind === 'GradArmed' ? 'armed' : ev.kind === 'GradReset' ? 'reset' : 'graduated';
  const inserted = await tx
    .insert(graduationEvents)
    .values({ ...rawColumns(meta), token: ev.token, kind, at })
    .onConflictDoNothing()
    .returning({ txHash: graduationEvents.txHash });
  if (inserted.length === 0) return;
  const fields = kind === 'graduated' ? { graduatedAt: at } : { gradArmedAt: at };
  await tx.update(tokens).set(fields).where(eq(tokens.address, ev.token));
}

/** The `at` of the token's latest graduation event of `kinds`, in chain order; NULL if none. */
function latestAt(kinds: SQL): SQL {
  return sql`(select ${graduationEvents.at} from ${graduationEvents}
    where ${graduationEvents.token} = ${tokens.address} and ${kinds}
    order by ${desc(graduationEvents.blockNumber)}, ${desc(graduationEvents.txIndex)},
      ${desc(graduationEvents.eventIndex)}
    limit 1)`;
}

/**
 * Recomputes every token's milestones from the stored events: an armed or reset event sets
 * `grad_armed_at` (a reset to NULL), a graduation sets `graduated_at`.
 */
export async function rebuildGraduation(tx: DbTx): Promise<void> {
  await tx.update(tokens).set({
    gradArmedAt: latestAt(inArray(graduationEvents.kind, ['armed', 'reset'])),
    graduatedAt: latestAt(eq(graduationEvents.kind, 'graduated')),
  });
}
