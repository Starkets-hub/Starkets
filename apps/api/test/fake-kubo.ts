/**
 * A stand-in for a Kubo node's RPC API on 127.0.0.1, port 0: it answers `POST /api/v0/add` as
 * Kubo does, with one JSON line naming the CID, and records every call. `mode` makes it fail
 * (HTTP 500) or hang (never answer) instead. No test talks to a real IPFS node.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface KuboCall {
  path: string;
  query: string;
  authorization: string | undefined;
  filename: string;
  bytes: Uint8Array;
}

export type KuboMode = 'ok' | 'fail' | 'hang';

export interface FakeKubo {
  /** `http://127.0.0.1:<port>`, no trailing slash. */
  url: string;
  port: number;
  calls: KuboCall[];
  mode: KuboMode;
  close(): Promise<void>;
}

/** The CID the fake gives `bytes`: stable, alphanumeric, distinct per content. */
export const fakeCid = (bytes: Uint8Array): string =>
  `bafkrei${createHash('sha256').update(bytes).digest('hex').slice(0, 52)}`;

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export async function fakeKubo(): Promise<FakeKubo> {
  const kubo: FakeKubo = {
    url: '',
    port: 0,
    calls: [],
    mode: 'ok',
    close: async () => {},
  };
  const server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    const [path = '', query = ''] = (req.url ?? '').split('?');
    const form = await new Response(body, {
      headers: { 'content-type': req.headers['content-type'] ?? '' },
    })
      .formData()
      .catch(() => null);
    const file = form?.get('file');
    const bytes =
      file instanceof File ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array();
    kubo.calls.push({
      path,
      query,
      authorization: req.headers.authorization,
      filename: file instanceof File ? file.name : '',
      bytes,
    });
    if (kubo.mode === 'hang') return;
    if (kubo.mode === 'fail' || req.method !== 'POST' || path !== '/api/v0/add') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"Message":"boom","Code":0,"Type":"error"}\n');
      return;
    }
    const name = file instanceof File ? file.name : '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      `${JSON.stringify({ Name: name, Hash: fakeCid(bytes), Size: String(bytes.length) })}\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  kubo.port = port;
  kubo.url = `http://127.0.0.1:${port}`;
  kubo.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return kubo;
}
