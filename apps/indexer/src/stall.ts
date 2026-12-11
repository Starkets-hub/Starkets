/**
 * Stall visibility. A poll that finds the node behind (a load-balanced node under the reported
 * head, or blocks changing while read) writes nothing and is retried, which is right, but a
 * node that stays behind would leave the indexer silent while the API's lag grows. The watch
 * logs one line once the poller has been behind for `polls` polls in a row, repeats it at most
 * once per `repeatMs` while the stall lasts, and logs one more line when progress resumes.
 */
import type { StepResult } from './poller.ts';

/** Behind polls in a row before the stall is logged: half a minute at the default interval. */
export const STALL_POLLS = 30;
/** Least time between two lines about the same stall. */
export const STALL_REPEAT_MS = 600_000;

export interface StallWatchOptions {
  polls?: number;
  repeatMs?: number;
  /** Milliseconds. Default `Date.now`. */
  clock?: () => number;
  /** Default `console.warn`. */
  log?: (line: string) => void;
}

/** A `runPoller` `onStep` callback that logs stalls. */
export function createStallWatch(options: StallWatchOptions = {}): (result: StepResult) => void {
  const polls = options.polls ?? STALL_POLLS;
  const repeatMs = options.repeatMs ?? STALL_REPEAT_MS;
  const clock = options.clock ?? Date.now;
  const log = options.log ?? ((line: string) => console.warn(line));
  let behind = 0;
  let loggedAt: number | null = null;

  return (result) => {
    if (result.kind !== 'behind') {
      if (loggedAt !== null && result.kind !== 'idle') {
        log(`Indexer progressing again after ${behind} polls behind.`);
      } else if (loggedAt !== null) {
        log(`Indexer caught up again after ${behind} polls behind.`);
      }
      behind = 0;
      loggedAt = null;
      return;
    }
    behind += 1;
    if (behind < polls) return;
    const now = clock();
    if (loggedAt !== null && now - loggedAt < repeatMs) return;
    loggedAt = now;
    log(
      `Indexer stalled: the RPC node has answered behind for ${behind} polls in a row (head ${result.head}); no block is skipped, indexing resumes when it catches up.`,
    );
  };
}
