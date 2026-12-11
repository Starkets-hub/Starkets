/**
 * Manual moderation, run by an operator:
 *
 *   pnpm --filter indexer moderate <token> hidden|flagged|clear|refetch "<reason>"
 *
 * `hidden` and `flagged` upsert the token's `moderation` row; `clear` deletes it, which makes the
 * token visible again (no row means visible). A decision may be recorded for a token the indexer
 * has not seen yet, so it applies the moment the launch is indexed; the output says so.
 *
 * `refetch` removes `metadata_unavailable` from the token's flags, so the metadata worker starts a
 * fresh schedule of attempts on its next pass (for a creator who fixed their URI's host). It
 * touches nothing else; the reason is printed, not stored.
 *
 * Every change is announced with `NOTIFY` on `MODERATION_CHANNEL`, sent inside the transaction
 * of the write, so listeners hear of it only once it commits (see `ModerationNotice`).
 */
import { normalizeAddress } from '@starkets/chain';
import {
  type Db,
  MODERATION_STATUSES,
  type ModerationStatus,
  moderation,
  tokens,
} from '@starkets/db';
import { eq, sql } from 'drizzle-orm';
import { removeTokenFlag } from './token-flags.ts';

export const MODERATION_USAGE =
  'usage: pnpm --filter indexer moderate <token> hidden|flagged|clear|refetch "<reason>"';

const ACTIONS = [...MODERATION_STATUSES, 'clear', 'refetch'] as const;
export type ModerationAction = (typeof ACTIONS)[number];

export interface ModerationCommand {
  /** Normalised address. */
  token: string;
  action: ModerationAction;
  /** Trimmed, non-empty, one line. */
  reason: string;
}

export interface ModerationResult extends ModerationCommand {
  /** For `clear`, whether a row existed; for `refetch`, whether the flag was set; else true. */
  changed: boolean;
  /** Whether `tokens` has the token. */
  indexed: boolean;
}

/**
 * Postgres channel that announces moderation changes, for the API's live stream. It is separate
 * from the poller's chain channel (`NOTIFY_CHANNEL` in `poller.ts`) on purpose: that channel
 * carries rising blocks from a single sender, and a notice without a block, sent by another
 * process, must not be read as a rollback there.
 */
export const MODERATION_CHANNEL = 'starkets_moderation';

/**
 * The `MODERATION_CHANNEL` payload, as JSON: the token whose moderation changed and the action
 * applied. Listeners re-read the token's state rather than trust the action: `hidden` takes it
 * out of public lists, `flagged` and `clear` change how it is shown, and `refetch` means its
 * metadata will be fetched again. Sent only when the command changed something.
 */
export interface ModerationNotice {
  /** Normalised address. */
  token: string;
  action: ModerationAction;
}

/** The `MODERATION_CHANNEL` payload for `notice`; well under the 8000-byte NOTIFY limit. */
export function moderationPayload(notice: ModerationNotice): string {
  return JSON.stringify({ token: notice.token, action: notice.action });
}

/** Bad input; the message says what to fix. */
export class ModerationUsageError extends Error {
  override name = 'ModerationUsageError';
}

const isAction = (value: string): value is ModerationAction =>
  (ACTIONS as readonly string[]).includes(value);

export function parseModerationArgs(argv: readonly string[]): ModerationCommand {
  if (argv.length !== 3) {
    throw new ModerationUsageError('expected exactly three arguments: token, action and reason');
  }
  const [rawToken = '', action = '', rawReason = ''] = argv;
  let token: string;
  try {
    token = normalizeAddress(rawToken);
  } catch {
    throw new ModerationUsageError(`not a token address: ${JSON.stringify(rawToken)}`);
  }
  if (!isAction(action)) {
    throw new ModerationUsageError(
      `unknown action ${JSON.stringify(action)}; use ${ACTIONS.join(', ')}`,
    );
  }
  const reason = rawReason.trim();
  if (reason === '') throw new ModerationUsageError('the reason must not be empty');
  if (/\p{Cc}/u.test(reason)) {
    throw new ModerationUsageError('the reason must be one line without control characters');
  }
  return { token, action, reason };
}

/**
 * Applies `command` in one transaction, which also sends its `MODERATION_CHANNEL` notice when it
 * changed something; `nowSeconds` is the decision's `updated_at`.
 */
export async function applyModeration(
  db: Db,
  command: ModerationCommand,
  nowSeconds: number,
): Promise<ModerationResult> {
  const { token, action, reason } = command;
  return db.transaction(async (tx) => {
    const known = await tx
      .select({ address: tokens.address })
      .from(tokens)
      .where(eq(tokens.address, token));
    const indexed = known.length > 0;
    let changed: boolean;
    if (action === 'clear') {
      const deleted = await tx
        .delete(moderation)
        .where(eq(moderation.token, token))
        .returning({ token: moderation.token });
      changed = deleted.length > 0;
    } else if (action === 'refetch') {
      changed = await removeTokenFlag(tx, token, 'metadata_unavailable');
    } else {
      const status: ModerationStatus = action;
      await tx
        .insert(moderation)
        .values({ token, status, reason, updatedAt: nowSeconds })
        .onConflictDoUpdate({
          target: moderation.token,
          set: { status, reason, updatedAt: nowSeconds },
        });
      changed = true;
    }
    if (changed) {
      // Delivered on commit only, so a listener never hears of a change that rolled back.
      const payload = moderationPayload({ token, action });
      await tx.execute(sql`select pg_notify(${MODERATION_CHANNEL}, ${payload})`);
    }
    return { ...command, changed, indexed };
  });
}

/** The one line the CLI prints. */
export function describeModeration(result: ModerationResult): string {
  const subject = result.indexed ? result.token : `${result.token} (not indexed yet)`;
  switch (result.action) {
    case 'clear':
      return `${result.changed ? 'cleared' : 'nothing to clear for'} ${subject}: ${result.reason}`;
    case 'refetch':
      return result.changed
        ? `metadata refetch queued for ${subject}: ${result.reason}`
        : `nothing to refetch for ${subject} (metadata not marked unavailable): ${result.reason}`;
    default:
      return `${result.action} ${subject}: ${result.reason}`;
  }
}

export interface ModerationIo {
  env: Readonly<Record<string, string | undefined>>;
  /** Opens the database at `url`, runs `work` and closes it. */
  withDb: (url: string, work: (db: Db) => Promise<void>) => Promise<void>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Unix seconds. */
  now: () => number;
}

/** The CLI: returns the exit code, 0 done, 1 failed, 2 bad input or configuration. */
export async function runModerationCli(argv: readonly string[], io: ModerationIo): Promise<number> {
  let command: ModerationCommand;
  try {
    command = parseModerationArgs(argv);
  } catch (err) {
    if (!(err instanceof ModerationUsageError)) throw err;
    io.err(err.message);
    io.err(MODERATION_USAGE);
    return 2;
  }
  const url = io.env.DATABASE_URL;
  if (url === undefined || url === '') {
    io.err('DATABASE_URL is not set');
    return 2;
  }
  try {
    await io.withDb(url, async (db) => {
      io.out(describeModeration(await applyModeration(db, command, io.now())));
    });
    return 0;
  } catch (err) {
    io.err(`moderation failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
