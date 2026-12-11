/**
 * Fetches launched tokens' metadata outside the poller. The poller's transactions never wait on
 * the network: a launch only adds the row (`metadata` NULL), and this worker later picks up
 * every row still NULL and not flagged `metadata_unavailable`, fetches it through the guarded
 * fetcher and stores the sanitised result.
 *
 * A failed fetch is retried three times, 1, 4 and 10 minutes after the first attempt; when the
 * last retry fails, or the URI can never be fetched, the token is flagged `metadata_unavailable`
 * and never tried again. The retry schedule lives in memory: a restart starts a token's schedule
 * over, which costs at most a few extra attempts.
 *
 * Every write is conditional on the row still being the one that was fetched (same address and
 * URI, metadata still NULL), so a reorg that removes or replaces the launch mid-fetch turns the
 * write into a no-op instead of an error or a stale value.
 *
 * Every write that changed a row is announced on `MODERATION_CHANNEL` with the action
 * `metadata`, sent inside the write's transaction, so the API's live stream hears of it once it
 * commits and pushes the token's market item again. Never on the chain channel: this worker is
 * not the poller, and its notices carry no block.
 */
import { setTimeout as sleepFor } from 'node:timers/promises';
import {
  type Db,
  type DbTx,
  MODERATION_CHANNEL,
  moderationPayload,
  reasonOf,
  type TokenMetadata,
  tokens,
} from '@starkets/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { sanitizeMetadata } from './metadata-sanitize.ts';
import {
  fetchMetadataJson,
  MetadataFetchError,
  type PinnedFetch,
  type ResolveHost,
} from './safe-fetch.ts';
import { addTokenFlag } from './token-flags.ts';

/** Delay before each retry, counted from the failure before it: retries at +1, +4 and +10 min. */
export const METADATA_RETRY_DELAYS_MS = [60_000, 180_000, 360_000] as const;

export interface MetadataWorkerOptions {
  db: Db;
  /** Production: `pinnedHttpsFetch`. */
  fetchPinned: PinnedFetch;
  /** Production: `dnsResolveHost`. */
  resolveHost: ResolveHost;
  /** From `parseIpfsGateway(process.env.IPFS_GATEWAY)`. */
  gateway: URL;
  /** Milliseconds since the epoch. Default `Date.now`. */
  clock?: () => number;
  /** Waits between passes; must return early when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Per-fetch time limit. Default `METADATA_LIMITS.timeoutMs`. */
  timeoutMs?: number;
  /** Tokens per pass. Default 20. */
  batchSize?: number;
  /** Fetches in flight at once. Default 4. */
  concurrency?: number;
  /** Pause after a pass that found less than a full batch. Default 5 s. */
  pollIntervalMs?: number;
  /** Called with the error of a pass that failed (a database error). Default `console.error`. */
  onError?: (error: unknown) => void;
}

/** What one pass did, by token address, in launch order. */
export interface MetadataPass {
  stored: string[];
  retrying: string[];
  unavailable: string[];
}

export interface MetadataWorker {
  /** One pass over the tokens that are due. Not reentrant: run one pass at a time. */
  runOnce(): Promise<MetadataPass>;
  /**
   * Runs passes until `signal` aborts, which also cancels the fetches in flight. A failed pass
   * is reported and the loop goes on.
   */
  run(signal: AbortSignal): Promise<void>;
}

type Outcome = keyof MetadataPass | 'gone';

interface Candidate {
  address: string;
  metadataUri: string;
}

interface RetryState {
  failures: number;
  dueAt: number;
}

export function createMetadataWorker(options: MetadataWorkerOptions): MetadataWorker {
  const { db, fetchPinned, resolveHost, gateway } = options;
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? abortableSleep;
  const batchSize = options.batchSize ?? 20;
  const concurrency = options.concurrency ?? 4;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const onError =
    options.onError ??
    ((err: unknown) => console.error(`Metadata pass failed (${reasonOf(err)}); trying again.`));
  const fetchOptions = {
    fetchPinned,
    resolveHost,
    gateway,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
  const retries = new Map<string, RetryState>();
  /** The signal of the running `run`, which also cancels the fetches in flight. */
  let stopping: AbortSignal | undefined;

  // Guards every write: the row is still the launch that was fetched, and still unfetched.
  const unchanged = (c: Candidate) => [
    eq(tokens.metadataUri, c.metadataUri),
    isNull(tokens.metadata),
  ];

  /**
   * Unfetched tokens that are due: never-tried ones first, then retries, each oldest first. A
   * backlog of failing URIs (an outage, or a creator launching many bad ones) therefore cannot
   * hold up a fresh launch for longer than one pass.
   */
  async function candidates(): Promise<Candidate[]> {
    const now = clock();
    const waiting: string[] = [];
    const due: string[] = [];
    for (const [address, r] of retries) (r.dueAt > now ? waiting : due).push(address);
    return db
      .select({ address: tokens.address, metadataUri: tokens.metadataUri })
      .from(tokens)
      .where(
        and(
          isNull(tokens.metadata),
          sql`not ('metadata_unavailable'::text = any(${tokens.flags}))`,
          waiting.length === 0
            ? undefined
            : sql`not (${tokens.address} = any(${textArray(waiting)}::text[]))`,
        ),
      )
      .orderBy(
        ...(due.length === 0 ? [] : [sql`${tokens.address} = any(${textArray(due)}::text[])`]),
        tokens.launchedAt,
        tokens.address,
      )
      .limit(batchSize);
  }

  async function attempt(c: Candidate): Promise<Outcome> {
    if (c.metadataUri === '') return store(c, {});
    const options = stopping === undefined ? fetchOptions : { ...fetchOptions, signal: stopping };
    try {
      return await store(c, sanitizeMetadata(await fetchMetadataJson(c.metadataUri, options)));
    } catch (err) {
      // Cut short by shutdown: neither a success nor a failure of the URI, so nothing is kept.
      if (stopping?.aborted === true) return 'gone';
      if (err instanceof MetadataFetchError) return failed(c, err);
      throw err;
    }
  }

  async function store(c: Candidate, metadata: TokenMetadata): Promise<Outcome> {
    retries.delete(c.address);
    const written = await db.transaction(async (tx) => {
      const rows = await tx
        .update(tokens)
        .set({ metadata })
        .where(and(eq(tokens.address, c.address), ...unchanged(c)))
        .returning({ address: tokens.address });
      if (rows.length > 0) await announce(tx, c.address);
      return rows.length > 0;
    });
    return written ? 'stored' : 'gone';
  }

  async function failed(c: Candidate, err: MetadataFetchError): Promise<Outcome> {
    const failures = (retries.get(c.address)?.failures ?? 0) + 1;
    const delay = METADATA_RETRY_DELAYS_MS[failures - 1];
    if (!err.permanent && delay !== undefined) {
      retries.set(c.address, { failures, dueAt: clock() + delay });
      return 'retrying';
    }
    retries.delete(c.address);
    const flagged = await db.transaction(async (tx) => {
      const changed = await addTokenFlag(tx, c.address, 'metadata_unavailable', ...unchanged(c));
      if (changed) await announce(tx, c.address);
      return changed;
    });
    return flagged ? 'unavailable' : 'gone';
  }

  async function pass(): Promise<{ summary: MetadataPass; full: boolean }> {
    const due = await candidates();
    const outcomes = await mapConcurrent(due, concurrency, attempt);
    const summary: MetadataPass = { stored: [], retrying: [], unavailable: [] };
    due.forEach((c, i) => {
      const outcome = outcomes[i];
      if (outcome !== undefined && outcome !== 'gone') summary[outcome].push(c.address);
    });
    return { summary, full: due.length === batchSize };
  }

  return {
    runOnce: async () => (await pass()).summary,

    async run(signal) {
      stopping = signal;
      try {
        while (!signal.aborted) {
          let full = false;
          try {
            full = (await pass()).full;
          } catch (err) {
            if (!signal.aborted) onError(err);
          }
          // A full batch means a backlog: go straight on to the next one.
          if (!full && !signal.aborted) await sleep(pollIntervalMs, signal);
        }
      } finally {
        stopping = undefined;
      }
    },
  };
}

/** Tells listeners the token's metadata changed; delivered when `tx` commits, and only then. */
async function announce(tx: DbTx, token: string): Promise<void> {
  const payload = moderationPayload({ token, action: 'metadata' });
  await tx.execute(sql`select pg_notify(${MODERATION_CHANNEL}, ${payload})`);
}

/**
 * A Postgres array literal, bound as one parameter however many addresses there are. Safe
 * unquoted: the addresses come from `tokens.address`, CHECK-constrained to `0x` + hex.
 */
const textArray = (addresses: readonly string[]): string => `{${addresses.join(',')}}`;

/** Maps `items` through `f` with at most `limit` calls in flight; stops taking work on error. */
async function mapConcurrent<T, U>(
  items: readonly T[],
  limit: number,
  f: (item: T) => Promise<U>,
): Promise<(U | undefined)[]> {
  const results: (U | undefined)[] = items.map(() => undefined);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const lane = async () => {
    while (failure === undefined && next < items.length) {
      const i = next++;
      try {
        results[i] = await f(items[i] as T);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure !== undefined) throw failure.error;
  return results;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await sleepFor(ms, undefined, { signal });
  } catch (err) {
    if (!signal.aborted) throw err;
  }
}
