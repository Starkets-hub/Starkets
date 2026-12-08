/**
 * The production `ResolveHost`: A and AAAA queries through c-ares (`dns.Resolver`), never the
 * operating system's `getaddrinfo`.
 *
 * `getaddrinfo` runs on libuv's small thread pool and cannot be cancelled. A creator who points
 * metadata at names under a black-holed nameserver would park those threads for tens of seconds
 * after the fetch gave up, until lookups everywhere in the process (metadata, but also database
 * and RPC reconnects) queued behind them. c-ares queries are asynchronous sockets: they take no
 * pool thread, give up on their own after `timeoutMs` x `tries`, and stop at once when the fetch's
 * signal aborts. Each fetch gets its own resolver, so cancelling one cancels nothing else.
 *
 * Querying DNS directly also skips the hosts file and search-domain expansion, neither of which
 * should apply to a name a stranger chose.
 */
import { Resolver } from 'node:dns/promises';
import type { ResolvedAddress, ResolveHost } from './safe-fetch.ts';

export interface DnsResolveOptions {
  /** Nameservers as `ip` or `ip:port`. Default: the system's configured nameservers. */
  servers?: readonly string[];
  /** Per-try query timeout. Default 1500 ms. */
  timeoutMs?: number;
  /** Tries per nameserver. Default 2. */
  tries?: number;
}

// Codes meaning "this name has no records of that type", as opposed to a failed query.
const NO_RECORDS = new Set(['ENODATA', 'ENOTFOUND']);

const isNoRecords = (err: unknown): boolean =>
  err instanceof Error && NO_RECORDS.has((err as NodeJS.ErrnoException).code ?? '');

export function createDnsResolveHost(options: DnsResolveOptions = {}): ResolveHost {
  return async (hostname, signal) => {
    signal.throwIfAborted();
    const resolver = new Resolver({
      timeout: options.timeoutMs ?? 1_500,
      tries: options.tries ?? 2,
    });
    if (options.servers !== undefined) resolver.setServers([...options.servers]);
    const cancel = () => resolver.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const [v4, v6] = await Promise.allSettled([
        resolver.resolve4(hostname),
        resolver.resolve6(hostname),
      ]);
      const answers: ResolvedAddress[] = [];
      let failure: unknown;
      for (const [family, result] of [
        [4, v4],
        [6, v6],
      ] as const) {
        if (result.status === 'fulfilled') {
          for (const address of result.value) answers.push({ address, family });
        } else if (!isNoRecords(result.reason)) {
          failure ??= result.reason;
        }
      }
      // Only validated answers are ever connected to, so one family failing while the other
      // answered loses nothing; with no answer at all, the failure is the result.
      if (answers.length === 0 && failure !== undefined) throw failure;
      return answers;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  };
}

/** Resolves through the system's configured nameservers. */
export const dnsResolveHost: ResolveHost = createDnsResolveHost();
