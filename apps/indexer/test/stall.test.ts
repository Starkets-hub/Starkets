import { describe, expect, it } from 'vitest';
import type { StepResult } from '../src/poller.ts';
import { createStallWatch, STALL_POLLS, STALL_REPEAT_MS } from '../src/stall.ts';

const behind = (head: number): StepResult => ({ kind: 'behind', head });
const range: StepResult = { kind: 'range', from: 1, to: 2, events: 0 };

function watch(polls = 3, repeatMs = 60_000) {
  let now = 0;
  const lines: string[] = [];
  const onStep = createStallWatch({
    polls,
    repeatMs,
    clock: () => now,
    log: (line) => lines.push(line),
  });
  return {
    lines,
    onStep,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('createStallWatch', () => {
  it('logs once when the poller has been behind for N polls in a row', () => {
    const w = watch(3);
    w.onStep(behind(10));
    w.onStep(behind(10));
    expect(w.lines).toEqual([]);
    w.onStep(behind(11));
    expect(w.lines).toEqual([
      'Indexer stalled: the RPC node has answered behind for 3 polls in a row (head 11); no block is skipped, indexing resumes when it catches up.',
    ]);
    w.onStep(behind(11));
    w.onStep(behind(11));
    expect(w.lines).toHaveLength(1);
  });

  it('repeats at most once per interval while the stall lasts', () => {
    const w = watch(2, 60_000);
    for (let i = 0; i < 2; i++) w.onStep(behind(5));
    w.advance(59_999);
    w.onStep(behind(5));
    expect(w.lines).toHaveLength(1);
    w.advance(1);
    w.onStep(behind(6));
    expect(w.lines).toHaveLength(2);
    expect(w.lines[1]).toMatch(/for 4 polls in a row \(head 6\)/);
  });

  it('says once when progress resumes after a logged stall, and starts counting over', () => {
    const w = watch(2);
    w.onStep(behind(5));
    w.onStep(behind(5));
    w.onStep(range);
    expect(w.lines[1]).toBe('Indexer progressing again after 2 polls behind.');
    w.onStep(behind(5));
    expect(w.lines).toHaveLength(2);
  });

  it('stays silent about short lags, and an idle poll ends a run of behind polls', () => {
    const w = watch(3);
    w.onStep(behind(5));
    w.onStep(behind(5));
    w.onStep({ kind: 'idle', head: 5 });
    w.onStep(behind(5));
    w.onStep(range);
    w.onStep({ kind: 'reorg', fork: 3 });
    expect(w.lines).toEqual([]);
  });

  it('has documented defaults', () => {
    expect(STALL_POLLS).toBe(30);
    expect(STALL_REPEAT_MS).toBe(600_000);
  });
});
