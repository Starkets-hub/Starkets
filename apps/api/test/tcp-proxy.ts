/**
 * A TCP proxy on 127.0.0.1 between a database client and PostgreSQL, to play the network faults a
 * listen connection meets: refusing new connections for a while, and going silent, where the
 * server side ends but the client is never told, as with a half-open connection or a NAT that
 * dropped the flow.
 */
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';

interface Pair {
  client: Socket;
  upstream: Socket;
  silent: boolean;
}

export class TcpProxy {
  private readonly pairs = new Set<Pair>();
  private server: Server | null = null;
  /** New connections are closed at once while set. */
  refusing = false;

  private readonly targetHost: string;
  private readonly targetPort: number;

  constructor(targetHost: string, targetPort: number) {
    this.targetHost = targetHost;
    this.targetPort = targetPort;
  }

  /** Listens on an ephemeral port; resolves to it. */
  async start(): Promise<number> {
    const server = createServer((client) => this.accept(client));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  private accept(client: Socket): void {
    if (this.refusing) {
      client.destroy();
      return;
    }
    const upstream = connect(this.targetPort, this.targetHost);
    const pair: Pair = { client, upstream, silent: false };
    this.pairs.add(pair);
    client.on('data', (chunk) => {
      if (!pair.silent) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (!pair.silent) client.write(chunk);
    });
    // A silent pair keeps its client open whatever the server does: the client never learns.
    upstream.on('close', () => {
      if (!pair.silent) client.destroy();
    });
    client.on('close', () => {
      upstream.destroy();
      this.pairs.delete(pair);
    });
    client.on('error', () => {});
    upstream.on('error', () => {});
  }

  /** Connections open now. */
  get open(): number {
    return this.pairs.size;
  }

  /** Stops forwarding on every connection open now, in both directions, and never closes them. */
  silenceAll(): void {
    for (const pair of this.pairs) pair.silent = true;
  }

  /** Destroys every connection and stops listening. */
  async close(): Promise<void> {
    for (const { client, upstream } of this.pairs) {
      client.destroy();
      upstream.destroy();
    }
    this.pairs.clear();
    const server = this.server;
    this.server = null;
    if (server !== null) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
