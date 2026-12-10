/**
 * Postgres `LISTEN` on a connection of its own, for processes that react to the indexer's
 * `NOTIFY`. Notifications sent while that connection is down are lost, so every listen after the
 * first is reported as a reconnect: the listener must then assume it missed some.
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
  end(): Promise<void>;
}

/** A notifier over `client`, which calls `onlisten` on its first listen and on every relisten. */
export function notifierOver(client: ListenClient): ClosableNotifier {
  return {
    async listen(channel, onPayload, onReconnect) {
      let listened = false;
      const { unlisten } = await client.listen(channel, onPayload, () => {
        if (listened) onReconnect();
        listened = true;
      });
      return unlisten;
    },
    close: () => client.end(),
  };
}

export interface CreateNotifierOptions {
  /** Seconds to wait for the connection; the postgres.js default (30) when absent. */
  connectTimeoutSeconds?: number;
}

/**
 * A notifier on PostgreSQL at `url`. postgres.js listens on a dedicated connection that it
 * reopens, and listens again on, whenever it drops.
 */
export function createNotifier(url: string, options: CreateNotifierOptions = {}): ClosableNotifier {
  const client = postgres(url, {
    max: 1,
    onnotice: () => {},
    ...(options.connectTimeoutSeconds === undefined
      ? {}
      : { connect_timeout: options.connectTimeoutSeconds }),
  });
  return notifierOver(client);
}
