/**
 * Postgres `LISTEN` on a connection of its own, for processes that react to the indexer's
 * `NOTIFY`. Notifications sent while that connection is down are lost, so every listen after the
 * first is reported as a reconnect: the listener must then assume it missed some.
 *
 * LISTEN needs a session of its own: through a transaction-mode pooler (PgBouncer's
 * `pool_mode = transaction`) it is accepted and then never delivers, so the URL must reach
 * Postgres directly or through a session-mode pool.
 */
import postgres from 'postgres';

export interface Notifier {
  /**
   * Calls `onPayload` with each notification on `channel`, and `onReconnect` each time the
   * connection came back after a loss. Resolves once listening, to the function that stops.
   */
  listen(
    channel: string,
    onPayload: (payload: string) => void,
    onReconnect: () => void,
  ): Promise<() => Promise<void>>;
  /**
   * Listens on every channel again over a new connection, then drops the old one and calls each
   * listener's `onReconnect`. For a connection that went silent without closing, which the
   * driver cannot tell from a quiet one. Rejects, keeping the old connection, when the new one
   * cannot listen.
   */
  reconnect(): Promise<void>;
}

/** A `Notifier` that owns its connection; `close` releases it. */
export type ClosableNotifier = Notifier & { close(): Promise<void> };

/** The part of a postgres.js client a notifier uses. */
export interface ListenClient {
  listen(
    channel: string,
    onnotify: (payload: string) => void,
    onlisten?: () => void,
  ): Promise<{ unlisten(): Promise<void> }>;
  /**
   * Ends the connection. With `timeout` (seconds), postgres.js destroys it once that passes,
   * instead of waiting on a peer that never answers.
   */
  end(options?: { timeout?: number }): Promise<void>;
}

/**
 * How long ending a connection may take, in milliseconds: a half-open connection never answers
 * the goodbye, so `close` and a reconnect stop waiting on it after this, and a shutdown stays
 * within a supervisor's grace period.
 */
export const NOTIFIER_END_TIMEOUT_MS = 5_000;

export interface NotifierOptions {
  /** Default `NOTIFIER_END_TIMEOUT_MS`. */
  endTimeoutMs?: number;
}

interface Listener {
  channel: string;
  onPayload: (payload: string) => void;
  onReconnect: () => void;
  /** Stops it on the connection it currently listens on. */
  unlisten: () => Promise<void>;
}

/**
 * A notifier over the clients `open` makes: one at first, and a new one on each `reconnect`.
 * Each client calls `onlisten` on its first listen and on every relisten after a drop.
 */
export function notifierOver(
  open: () => ListenClient,
  options: NotifierOptions = {},
): ClosableNotifier {
  const endTimeoutMs = options.endTimeoutMs ?? NOTIFIER_END_TIMEOUT_MS;
  let client = open();
  const listeners = new Set<Listener>();
  /**
   * Listens, unlistens and reconnects, one at a time: a reconnect never misses a channel, and an
   * unlisten asked for mid-reconnect stops the listen on the new connection too.
   */
  let queue: Promise<unknown> = Promise.resolve();
  const ending = new Set<Promise<void>>();

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => {});
    return run;
  };

  /** Listens for `l` on `on`; only the current client's notifications and relistens count. */
  async function attach(on: ListenClient, l: Listener): Promise<() => Promise<void>> {
    let listened = false;
    const { unlisten } = await on.listen(
      l.channel,
      (payload) => {
        if (client === on) l.onPayload(payload);
      },
      () => {
        if (listened && client === on) l.onReconnect();
        listened = true;
      },
    );
    return unlisten;
  }

  /**
   * Ends `c` within `endTimeoutMs`: the driver destroys the connection at that bound, and the
   * timer stops the wait even for a client that still never settles. Never rejects.
   */
  function endWithin(c: ListenClient): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, endTimeoutMs);
      timer.unref?.();
    });
    const ended = c.end({ timeout: Math.ceil(endTimeoutMs / 1000) }).catch(() => {});
    return Promise.race([ended, bound]).finally(() => clearTimeout(timer));
  }

  function end(old: ListenClient): void {
    const done = endWithin(old);
    ending.add(done);
    void done.then(() => ending.delete(done));
  }

  return {
    listen: (channel, onPayload, onReconnect) =>
      serial(async () => {
        const l: Listener = { channel, onPayload, onReconnect, unlisten: async () => {} };
        l.unlisten = await attach(client, l);
        listeners.add(l);
        return () =>
          serial(async () => {
            if (listeners.delete(l)) await l.unlisten();
          });
      }),

    reconnect: () =>
      serial(async () => {
        const next = open();
        const attached: [Listener, () => Promise<void>][] = [];
        try {
          for (const l of listeners) attached.push([l, await attach(next, l)]);
        } catch (err) {
          end(next);
          throw err;
        }
        const old = client;
        client = next;
        for (const [l, unlisten] of attached) l.unlisten = unlisten;
        // Not awaited: a silent connection may take a while to give up.
        end(old);
        for (const l of listeners) l.onReconnect();
      }),

    async close() {
      await queue;
      await endWithin(client);
      await Promise.all(ending);
    },
  };
}

export interface CreateNotifierOptions extends NotifierOptions {
  /** Seconds to wait for the connection; the postgres.js default (30) when absent. */
  connectTimeoutSeconds?: number;
}

/**
 * A notifier on PostgreSQL at `url`. postgres.js listens on a dedicated connection that it
 * reopens, and listens again on, whenever it drops; `reconnect` replaces it with a new client.
 */
export function createNotifier(url: string, options: CreateNotifierOptions = {}): ClosableNotifier {
  return notifierOver(
    () =>
      postgres(url, {
        max: 1,
        onnotice: () => {},
        ...(options.connectTimeoutSeconds === undefined
          ? {}
          : { connect_timeout: options.connectTimeoutSeconds }),
      }),
    options.endTimeoutMs === undefined ? {} : { endTimeoutMs: options.endTimeoutMs },
  );
}
