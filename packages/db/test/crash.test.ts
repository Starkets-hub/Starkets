import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { installCrashHandlers } from '../src/crash.ts';

describe('installCrashHandlers', () => {
  it('reports one masked line and the masked frames, then exits 1', () => {
    const source = new EventEmitter();
    const reports: string[] = [];
    const exit = vi.fn();
    installCrashHandlers(source, (text) => reports.push(text), exit);

    const rejected = Object.assign(new Error('boom at https://rpc.example.com/v2/hunter2'), {
      // A driver field Node's own report would print.
      connection: 'postgres://api:hunter2@db.test/starkets',
    });
    rejected.stack = [
      'Error: boom at https://rpc.example.com/v2/hunter2',
      '    at read (file:///srv/app/src/rpc.ts:10:3)',
      '    at fetch (https://rpc.example.com/v2/hunter2)',
    ].join('\n');
    source.emit('unhandledRejection', rejected);
    source.emit('uncaughtException', new Error('bad\nstack line'));
    source.emit('unhandledRejection', 'postgres://api:hunter2@db.test/x');

    expect(reports[0]).toBe(
      [
        'Unhandled rejection (boom at https://rpc.example.com/***); exiting.',
        '    at read (file:///srv/app/src/rpc.ts:10:3)',
        '    at fetch (https://rpc.example.com/***)',
      ].join('\n'),
    );
    const [head, ...frames] = (reports[1] as string).split('\n');
    expect(head).toBe('Uncaught exception (bad stack line); exiting.');
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame).toMatch(/^ {4}at /);
    expect(reports[2]).toBe('Unhandled rejection (postgres://db.test/***); exiting.');
    expect(reports.join('\n')).not.toContain('hunter2');
    expect(exit.mock.calls).toEqual([[1], [1], [1]]);
  });
});
