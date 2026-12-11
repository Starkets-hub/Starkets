/**
 * The moderation channel, shared by its senders (the indexer's moderation CLI and metadata
 * worker) and its listener (the API's live stream), so both sides build and read one schema.
 *
 * It is separate from the indexer's chain channel (`starkets_events`) on purpose: that channel
 * carries rising blocks from a single sender, the poller, and the stream reads a block at or
 * below the last one it heard as a rollback. A notice here carries no block, may come from
 * either sender in any order, and only ever asks a listener to read a token again.
 */

/** Postgres channel that announces a change to how a token is shown. */
export const MODERATION_CHANNEL = 'starkets_moderation';

/**
 * What changed: `hidden`, `flagged` and `clear` are moderation decisions, `refetch` queues the
 * token's metadata for another fetch, and `metadata` says the metadata worker stored the
 * token's metadata or marked it unavailable.
 */
export const MODERATION_NOTICE_ACTIONS = [
  'hidden',
  'flagged',
  'clear',
  'refetch',
  'metadata',
] as const;
export type ModerationNoticeAction = (typeof MODERATION_NOTICE_ACTIONS)[number];

/**
 * The `MODERATION_CHANNEL` payload, as JSON `{token, action}`. Listeners re-read the token
 * rather than trust the action. Sent inside the transaction of the write, so it is heard only
 * once the write commits, and only when the write changed something.
 */
export interface ModerationNotice {
  /** 0x and 64 lowercase hex digits. */
  token: string;
  action: ModerationNoticeAction;
}

/** The payload for `notice`; well under the 8000-byte NOTIFY limit. */
export function moderationPayload(notice: ModerationNotice): string {
  return JSON.stringify({ token: notice.token, action: notice.action });
}

const TOKEN = /^0x[0-9a-f]{64}$/;

/**
 * The notice in `payload`, or null when it is not exactly `{token, action}` with a token in
 * canonical form and a known action.
 */
export function parseModerationNotice(payload: string): ModerationNotice | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2) return null;
  const { token, action } = value as { token?: unknown; action?: unknown };
  if (typeof token !== 'string' || !TOKEN.test(token)) return null;
  if (!(MODERATION_NOTICE_ACTIONS as readonly unknown[]).includes(action)) return null;
  return { token, action: action as ModerationNoticeAction };
}
