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
 */
import { normalizeAddress } from '@starkets/chain';
import {
  type Db,
  MODERATION_STATUSES,
  type ModerationStatus,
  moderation,
  tokens,
} from '@starkets/db';
import { eq } from 'drizzle-orm';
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

/** Applies `command`; `nowSeconds` is the decision's `updated_at`. */
export async function applyModeration(
  db: Db,
  command: ModerationCommand,
  nowSeconds: number,
): Promise<ModerationResult> {
  const { token, action, reason } = command;
  const known = await db
    .select({ address: tokens.address })
    .from(tokens)
    .where(eq(tokens.address, token));
  const indexed = known.length > 0;
  if (action === 'clear') {
    const deleted = await db
      .delete(moderation)
      .where(eq(moderation.token, token))
      .returning({ token: moderation.token });
    return { ...command, changed: deleted.length > 0, indexed };
  }
  if (action === 'refetch') {
    const changed = await removeTokenFlag(db, token, 'metadata_unavailable');
    return { ...command, changed, indexed };
  }
  const status: ModerationStatus = action;
  await db
    .insert(moderation)
    .values({ token, status, reason, updatedAt: nowSeconds })
    .onConflictDoUpdate({
      target: moderation.token,
      set: { status, reason, updatedAt: nowSeconds },
    });
  return { ...command, changed: true, indexed };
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
