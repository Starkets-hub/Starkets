/**
 * The throwaway-container helper's safety rules, checked without Docker: the arguments it runs,
 * and the emergency removal it registers for the one container it started.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  CONTAINER_PREFIX,
  guardRemoval,
  POSTGRES_IMAGE,
  removeArgs,
  runArgs,
} from './docker-postgres.ts';

const NAME = `${CONTAINER_PREFIX}0123456789ab`;
const EVENTS = ['SIGINT', 'SIGTERM', 'exit'] as const;

function harness() {
  const source = new EventEmitter();
  const removed: string[] = [];
  const signalled: string[] = [];
  const unregister = guardRemoval(NAME, {
    source,
    removeSync: (name) => removed.push(name),
    resignal: (signal) => signalled.push(signal),
  });
  return { source, removed, signalled, unregister };
}

describe('docker-postgres', () => {
  it('runs only the local image, never pulling, on loopback, with the password kept off argv', () => {
    const args = runArgs(NAME);
    expect(args).toEqual([
      'run',
      '--detach',
      '--pull',
      'never',
      '--name',
      NAME,
      '--env',
      'POSTGRES_PASSWORD',
      '--env',
      'POSTGRES_DB=starkets',
      '--publish',
      '127.0.0.1::5432',
      POSTGRES_IMAGE,
    ]);
    expect(POSTGRES_IMAGE).toBe('postgres:17-alpine');
    expect(args.some((a) => a.startsWith('POSTGRES_PASSWORD='))).toBe(false);
  });

  it('removes only a container it named, and refuses any other name', () => {
    expect(removeArgs(NAME)).toEqual(['rm', '--force', '--volumes', NAME]);
    for (const other of ['postgres', 'starkets-e2e-', `${NAME}0`, 'starkets-e2e-0123456789AB']) {
      expect(() => removeArgs(other)).toThrow(/not a container this helper started/);
    }
  });

  it('registers one removal per signal and at exit, and unregisters them all', () => {
    const h = harness();
    for (const e of EVENTS) expect(h.source.listenerCount(e)).toBe(1);
    h.unregister();
    for (const e of EVENTS) expect(h.source.listenerCount(e)).toBe(0);
    h.source.emit('exit');
    expect(h.removed).toEqual([]);
  });

  it('removes that one container at exit', () => {
    const h = harness();
    h.source.emit('exit');
    expect(h.removed).toEqual([NAME]);
    expect(h.signalled).toEqual([]);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'on %s removes the container, then lets the signal end the process',
    (signal) => {
      const h = harness();
      h.source.emit(signal);
      expect(h.removed).toEqual([NAME]);
      expect(h.signalled).toEqual([signal]);
      for (const e of EVENTS) expect(h.source.listenerCount(e)).toBe(0);
    },
  );
});
