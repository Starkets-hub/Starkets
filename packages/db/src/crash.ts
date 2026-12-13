/**
 * What the indexer and the API do on a rejection or exception nothing handled: one masked line
 * and the masked stack frames, then exit code 1. Node's own report would print every field of
 * the error, where a driver may keep a raw connection string; a restart beats running on in a
 * state nobody planned for.
 */
import { reasonWithStack } from './redact.ts';

/** Where crashes are reported from: `process` in production, an emitter in tests. */
export interface CrashSource {
  on(event: 'unhandledRejection' | 'uncaughtException', listener: (err: unknown) => void): unknown;
}

/**
 * Ends the process on an unhandled rejection or uncaught exception: `error` gets
 * `Unhandled rejection (<reason>); exiting.` (or `Uncaught exception ...`) followed by the
 * masked stack frames, one per line, then `exit(1)`.
 */
export function installCrashHandlers(
  source: CrashSource,
  error: (text: string) => void,
  exit: (code: number) => void,
): void {
  const report = (what: string) => (err: unknown) => {
    const [reason, ...frames] = reasonWithStack(err).split('\n');
    error([`${what} (${reason}); exiting.`, ...frames].join('\n'));
    exit(1);
  };
  source.on('unhandledRejection', report('Unhandled rejection'));
  source.on('uncaughtException', report('Uncaught exception'));
}
