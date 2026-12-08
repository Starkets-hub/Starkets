/**
 * Graduation milestones: GradArmed (the tick first seen past the threshold), GradReset (it fell
 * back) and Graduated (held long enough, for good). Each is a raw `graduation_events` row; the
 * token's `grad_armed_at` and `graduated_at` follow the latest one of their kind.
 */
import type { DecodedEvent } from '@starkets/chain';
import { type DbTx, graduationEvents, tokens } from '@starkets/db';
import { eq } from 'drizzle-orm';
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
