/**
 * Pins bytes to an IPFS node over the Kubo RPC API (`POST /api/v0/add`), so a creator's image
 * and metadata JSON stay retrievable by CID. Any service that speaks that API (a self-hosted
 * Kubo node, or a paid pinning service exposing it) works; the node is config, not code.
 *
 * The node URL may carry credentials, so nothing here ever puts the URL into an error: every
 * failure is a `PinningError` whose message names only what went wrong ("the IPFS node answered
 * HTTP 500"). Credentials in the URL are sent as Basic auth, never in the request line, and
 * redirects are refused so the authorization header cannot follow one elsewhere. One timeout
 * covers the connection, the upload and the answer, and the answer is read up to a cap.
 */
import { parseIpfsLink } from '@starkets/market';

export interface Pinner {
  /** Adds and pins `bytes` as a file named `filename`; resolves to its CIDv1. */
  pin(bytes: Uint8Array, filename: string): Promise<string>;
}

export interface KuboPinnerOptions {
  /** The node's RPC base URL, such as `http://127.0.0.1:5001`; userinfo becomes Basic auth. */
  url: string;
  /** A full `Authorization` header value, such as `Bearer <token>`; wins over URL userinfo. */
  authHeader?: string;
  /** Longest one pin may take, from connecting to the last byte of the answer. */
  timeoutMs: number;
}

/** How pinning is configured (`IPFS_PIN_URL` and friends); null when it is turned off. */
export type PinningConfig = KuboPinnerOptions;

export class PinningError extends Error {
  override readonly name = 'PinningError';
}

/** Largest answer read from the node: one JSON line naming the CID is far below it. */
const MAX_ANSWER_BYTES = 64 * 1024;

/** A CID as Kubo prints it: alphanumeric in every multibase, and one `ipfs://` link keeps. */
const CID = /^[A-Za-z0-9]{1,128}$/;

export function createKuboPinner(options: KuboPinnerOptions): Pinner {
  const base = new URL(options.url);
  let authorization = options.authHeader;
  if (authorization === undefined && (base.username !== '' || base.password !== '')) {
    const userinfo = `${decodeURIComponent(base.username)}:${decodeURIComponent(base.password)}`;
    authorization = `Basic ${Buffer.from(userinfo, 'utf8').toString('base64')}`;
  }
  base.username = '';
  base.password = '';
  base.search = '';
  base.hash = '';
  if (!base.pathname.endsWith('/')) base.pathname = `${base.pathname}/`;
  const endpoint = new URL('api/v0/add?cid-version=1&pin=true', base).href;
  const headers: Record<string, string> = authorization === undefined ? {} : { authorization };

  return {
    async pin(bytes, filename) {
      const form = new FormData();
      // A copy into a plain ArrayBuffer: the caller's view may sit on a shared or larger buffer.
      form.append('file', new Blob([bytes.slice()]), filename);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          body: form,
          headers,
          redirect: 'error',
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new PinningError(`the IPFS node answered HTTP ${res.status}`);
        }
        return cidOf(await readCapped(res));
      } catch (err) {
        if (err instanceof PinningError) throw err;
        if (controller.signal.aborted) {
          throw new PinningError(`the IPFS node did not answer within ${options.timeoutMs} ms`);
        }
        // The cause of a fetch failure may quote the host or the URL: only its code is kept.
        throw new PinningError(`the IPFS node could not be reached (${failureCode(err)})`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** The pinner `config` asks for, or null when pinning is turned off. */
export function pinnerFromConfig(config: PinningConfig | null): Pinner | null {
  return config === null ? null : createKuboPinner(config);
}

/** The answer as text, refused once it passes `MAX_ANSWER_BYTES`. */
async function readCapped(res: Response): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      throw new PinningError(`the IPFS node answered more than ${MAX_ANSWER_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The CID in Kubo's answer: the `Hash` of its last JSON line. */
function cidOf(answer: string): string {
  const line = answer.trim().split('\n').pop() ?? '';
  let hash: unknown;
  try {
    hash = (JSON.parse(line) as { Hash?: unknown } | null)?.Hash;
  } catch {
    hash = undefined;
  }
  if (
    typeof hash !== 'string' ||
    !CID.test(hash) ||
    parseIpfsLink(`ipfs://${hash}`) === undefined
  ) {
    throw new PinningError('the IPFS node answered without a valid CID');
  }
  return hash;
}

/** A Node error code (`ECONNREFUSED`) from `err` or its cause, or a generic word. */
function failureCode(err: unknown): string {
  for (let e = err, depth = 0; typeof e === 'object' && e !== null && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
    e = (e as { cause?: unknown }).cause;
  }
  return 'network error';
}
