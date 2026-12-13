/**
 * `POST /v1/metadata`: pins a creator's token image, then the metadata JSON that points at it,
 * to the IPFS node, and answers both `ipfs://` URIs for the launch transaction to carry.
 *
 * Everything in the request is hostile:
 * - The rate limit is counted first, for every request past the geo edge, failed ones
 *   included, so probing is not free.
 * - At most `maxInFlight` uploads run in this process at once; the next is refused (503
 *   `pinning_busy`) before its body is read, so a few addresses cannot fill the memory of the
 *   process that also serves every read.
 * - The body is capped before anything is buffered: a declared `Content-Length` over the cap is
 *   refused unread, a body without one is read only up to the cap, and a body that has not
 *   arrived within the deadline is dropped (408).
 * - The image type comes from its first bytes alone (PNG, JPEG, GIF, WebP); the declared type
 *   and file name are ignored, so an SVG or HTML file is refused whatever it claims to be.
 * - Text fields follow the indexer's own rules (`@starkets/market`): links are parsed as it
 *   parses them and the description is cleaned as it cleans it, so the JSON reads back through
 *   its sanitizer unchanged. Unknown or repeated fields are refused.
 * - The JSON has exactly the indexer's shape, keys in a fixed order and absent ones omitted.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { reasonOf } from '@starkets/db';
import {
  publicWebLink,
  SOCIAL_HOSTS,
  type SocialPlatform,
  sanitizeDescription,
  socialLink,
} from '@starkets/market';
import type { MiddlewareHandler } from 'hono';
import {
  imageTooLarge,
  invalidField,
  invalidImage,
  pinningBusy,
  pinningDisabled,
  pinningFailed,
  respondError,
  uploadsRateLimited,
  uploadTimeout,
} from '../errors.ts';
import type { Pinner } from '../pinning.ts';
import { clientKey, SlidingWindowLimiter } from '../rate-limit.ts';
import { router } from '../router.ts';
import { errorResponse, internalErrorResponse } from '../schemas.ts';

export const METADATA_PATH = '/v1/metadata';

/** Largest image accepted: 2 MiB exactly (the web app says "2 MB"). */
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** Room for the text fields and the multipart framing on top of the image. */
const MAX_FORM_OVERHEAD_BYTES = 64 * 1024;
const MAX_BODY_BYTES = MAX_IMAGE_BYTES + MAX_FORM_OVERHEAD_BYTES;
/** Longest the body may take to arrive: 2 MiB at about 70 KB/s. A stalled client lets go. */
export const UPLOAD_BODY_DEADLINE_MS = 30_000;
/** Seconds a client refused for a full house is told to wait (`Retry-After`). */
const BUSY_RETRY_AFTER_SECONDS = 5;
export const MAX_DESCRIPTION_CODE_POINTS = 240;

/** Uploads one client may make in any hour, failed attempts included. */
export const UPLOADS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;
/** Clients tracked at once; past it the least recently seen one is forgotten. */
const MAX_TRACKED_CLIENTS = 100_000;

const TEXT_FIELDS = ['description', 'website', 'x', 'telegram'] as const;
type TextField = (typeof TEXT_FIELDS)[number];
const FIELDS: ReadonlySet<string> = new Set(['image', ...TEXT_FIELDS]);

type ImageKind = 'png' | 'jpeg' | 'gif' | 'webp';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const ascii = (text: string) => Array.from(text, (ch) => ch.charCodeAt(0));
const GIF87A = ascii('GIF87a');
const GIF89A = ascii('GIF89a');
const RIFF = ascii('RIFF');
const WEBP = ascii('WEBP');

const startsWith = (bytes: Uint8Array, magic: readonly number[], at = 0) =>
  bytes.length >= at + magic.length && magic.every((b, i) => bytes[at + i] === b);

/** The image format named by the first bytes, or undefined for anything else. */
export function sniffImage(bytes: Uint8Array): ImageKind | undefined {
  if (startsWith(bytes, PNG)) return 'png';
  if (startsWith(bytes, JPEG)) return 'jpeg';
  if (startsWith(bytes, GIF87A) || startsWith(bytes, GIF89A)) return 'gif';
  if (startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8)) return 'webp';
  return undefined;
}

/** The pinned metadata, in the indexer's shape; key order is fixed by construction. */
interface PinnedMetadata {
  description?: string;
  image: string;
  website?: string;
  x?: string;
  telegram?: string;
}

const socialError = (platform: SocialPlatform) => {
  const [first, second] = SOCIAL_HOSTS[platform];
  return `${platform} must be an https link on ${first} or ${second}; check the link and send it again.`;
};

/** Each text field, checked and in the form the indexer reads back; undefined when absent. */
const FIELD_RULES: Record<TextField, (value: string) => string | undefined> = {
  // Cleaned as the indexer cleans it (line breaks, controls, blank lines, ends), then measured:
  // what is pinned is exactly what will be shown.
  description: (raw) => {
    const value = sanitizeDescription(raw);
    if (value !== undefined && Array.from(value).length > MAX_DESCRIPTION_CODE_POINTS) {
      throw invalidField(
        `description is longer than ${MAX_DESCRIPTION_CODE_POINTS} characters; shorten it and send it again.`,
      );
    }
    return value;
  },
  website: (value) => {
    const link = publicWebLink(value);
    if (link === undefined) {
      throw invalidField(
        'website must be a public https link of at most 2048 characters; check the link and send it again.',
      );
    }
    return link;
  },
  x: (value) => {
    const link = socialLink(value, 'x');
    if (link === undefined) throw invalidField(socialError('x'));
    return link;
  },
  telegram: (value) => {
    const link = socialLink(value, 'telegram');
    if (link === undefined) throw invalidField(socialError('telegram'));
    return link;
  },
};

const notMultipart = () =>
  invalidField(
    'The request is not a valid multipart/form-data form; send the image and fields as multipart/form-data.',
  );

const bodyIncomplete = () =>
  invalidField('The request body ended before it was complete; send the form again.');

/**
 * The whole body, read up to `MAX_BODY_BYTES` and within `deadlineMs`. A declared length over
 * the cap is refused unread; otherwise reading stops as soon as the cap is passed, the client
 * goes away, or the deadline ends, so no upload holds memory or a slot for long.
 */
async function bufferBody(raw: Request, deadlineMs: number): Promise<Uint8Array> {
  const declared = raw.headers.get('content-length');
  if (declared !== null && !raw.headers.has('transfer-encoding')) {
    if (!/^\d{1,15}$/.test(declared.trim()) || Number(declared) > MAX_BODY_BYTES) {
      throw imageTooLarge();
    }
  }
  if (raw.body === null) return new Uint8Array();
  const reader = raw.body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, deadlineMs);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch {
        throw timedOut ? uploadTimeout(deadlineMs) : bodyIncomplete();
      }
      if (timedOut) throw uploadTimeout(deadlineMs);
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > MAX_BODY_BYTES) {
        reader.cancel().catch(() => {});
        throw imageTooLarge();
      }
      chunks.push(chunk.value);
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}

/** The validated form: the image bytes and kind, and the text fields that were sent. */
async function readForm(
  raw: Request,
  deadlineMs: number,
): Promise<{
  image: Uint8Array;
  kind: ImageKind;
  text: Partial<Record<TextField, string>>;
}> {
  const type = raw.headers.get('content-type') ?? '';
  if (!/^multipart\/form-data\s*;/i.test(type)) throw notMultipart();
  const body = await bufferBody(raw, deadlineMs);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { 'content-type': type } }).formData();
  } catch {
    throw notMultipart();
  }
  const seen = new Set<string>();
  for (const key of form.keys()) {
    if (!FIELDS.has(key)) {
      throw invalidField(
        'The form has a field this endpoint does not take; send only image, description, website, x and telegram.',
      );
    }
    if (seen.has(key)) {
      throw invalidField(`${key} is sent more than once; send each field at most once.`);
    }
    seen.add(key);
  }
  const text: Partial<Record<TextField, string>> = {};
  for (const key of TEXT_FIELDS) {
    const value = form.get(key);
    if (value === null) continue;
    if (typeof value !== 'string') {
      throw invalidField(`${key} must be text, not a file; send it as a plain form field.`);
    }
    // An empty input is how a browser form sends a field left blank.
    if (value.trim() === '') continue;
    const checked = FIELD_RULES[key](value);
    if (checked !== undefined) text[key] = checked;
  }
  const file = form.get('image');
  if (!(file instanceof File)) throw invalidImage();
  if (file.size > MAX_IMAGE_BYTES) throw imageTooLarge();
  const image = new Uint8Array(await file.arrayBuffer());
  const kind = sniffImage(image);
  if (kind === undefined) throw invalidImage();
  return { image, kind, text };
}

export interface MetadataDeps {
  /** Null when `IPFS_PIN_URL` is unset: the route answers 503. */
  pinner: Pinner | null;
  /** Whether `CF-Connecting-IP` names the client (`TRUST_CF_HEADER`). */
  trustCfHeader: boolean;
  nowMs: () => number;
  /** Uploads this process handles at once; the next one is refused before its body is read. */
  maxInFlight: number;
  /** Longest the body may take to arrive; `UPLOAD_BODY_DEADLINE_MS` by default. */
  bodyDeadlineMs?: number;
}

const MetadataPin = z
  .object({
    uri: z.string().openapi({
      description: 'The metadata JSON, `ipfs://<cid>`: the token URI the launch carries.',
      example: 'ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
    }),
    image: z.string().openapi({
      description: 'The image, `ipfs://<cid>`, as the metadata names it.',
      example: 'ipfs://bafkreidvbhs33ighmljlvr7zbv2ywwzcmp5adtf4kqvlly67cy56bdtmve',
    }),
  })
  .openapi('MetadataPin');

const linkField = (description: string) => ({
  type: 'string' as const,
  maxLength: 2048,
  description,
});

export function metadataRoutes(deps: MetadataDeps) {
  const limiter = new SlidingWindowLimiter({
    limit: UPLOADS_PER_HOUR,
    windowMs: HOUR_MS,
    maxKeys: MAX_TRACKED_CLIENTS,
    now: deps.nowMs,
  });

  const rateLimit: MiddlewareHandler = async (c, next) => {
    const admission = limiter.take(clientKey(c, deps.trustCfHeader));
    if (!admission.allowed) {
      const res = respondError(
        c,
        uploadsRateLimited(UPLOADS_PER_HOUR, admission.retryAfterSeconds),
      );
      res.headers.set('Retry-After', String(admission.retryAfterSeconds));
      return res;
    }
    await next();
    return undefined;
  };

  const enabled: MiddlewareHandler = async (_c, next) => {
    if (deps.pinner === null) throw pinningDisabled();
    await next();
  };

  // Process-wide, so a few addresses cannot hold more than `maxInFlight` bodies in memory. The
  // slot is released whatever the outcome: errors end `next()` like answers do.
  let inFlight = 0;
  const admit: MiddlewareHandler = async (c, next) => {
    if (inFlight >= deps.maxInFlight) {
      const res = respondError(c, pinningBusy());
      res.headers.set('Retry-After', String(BUSY_RETRY_AFTER_SECONDS));
      return res;
    }
    inFlight++;
    try {
      await next();
    } finally {
      inFlight--;
    }
    return undefined;
  };

  const route = createRoute({
    method: 'post',
    path: METADATA_PATH,
    tags: ['metadata'],
    summary: "Pin a token's image and metadata to IPFS",
    description: [
      'Pins the image, then the metadata JSON `{ description?, image, website?, x?, telegram? }`',
      'that points at it, and answers both `ipfs://` URIs. Send the launch with `uri` as its',
      'metadata URI. Empty text fields count as absent; any other field, or one sent twice, is',
      `refused. ${UPLOADS_PER_HOUR} requests per client IP per hour, failed ones included; the`,
      'client IP is `CF-Connecting-IP` when the server trusts the Cloudflare headers, else the',
      'socket address, and an IPv6 client counts by its /64.',
    ].join(' '),
    middleware: [rateLimit, admit, enabled] as const,
    request: {
      body: {
        required: true,
        content: {
          // A plain schema, not a validator: the handler checks every byte itself.
          'multipart/form-data': {
            schema: {
              type: 'object',
              required: ['image'],
              properties: {
                image: {
                  type: 'string',
                  format: 'binary',
                  description:
                    'PNG, JPEG, GIF or WebP, recognised by its first bytes; at most 2,097,152 bytes (2 MiB).',
                },
                description: {
                  type: 'string',
                  description: `At most ${MAX_DESCRIPTION_CODE_POINTS} characters (Unicode code points), counted once it is cleaned as the indexer cleans it: line breaks as \\n, tabs as spaces, control and format characters but the zero-width joiner removed, runs of blank lines shortened, ends trimmed. The cleaned text is what is pinned.`,
                },
                website: linkField('A public https link.'),
                x: linkField('An https link on x.com or twitter.com.'),
                telegram: linkField('An https link on t.me or telegram.me.'),
              },
            },
          },
        },
      },
    },
    responses: {
      201: {
        content: { 'application/json': { schema: MetadataPin } },
        description: 'Both pinned.',
      },
      400: errorResponse(
        '`invalid_image`: the image is missing or not PNG, JPEG, GIF or WebP; `invalid_field`: a text field breaks its rule, or the body is not a multipart form.',
      ),
      408: errorResponse('`upload_timeout`: the body did not arrive within 30 seconds.'),
      413: errorResponse('`image_too_large`: the image is over 2 MiB.'),
      429: errorResponse(
        '`rate_limited`: this client IP made too many upload attempts, failed ones included, in the past hour; `Retry-After` says when the next one fits.',
      ),
      ...internalErrorResponse,
      451: errorResponse('`region_unavailable`: not available in the region of the request.'),
      503: errorResponse(
        '`pinning_unavailable`: uploads are turned off on this server, or the IPFS node failed or timed out; `pinning_busy`: every upload slot of the server is taken, refused before the body is read (`Retry-After` says when to try again).',
      ),
    },
  });

  return router().openapi(route, async (c) => {
    const pinner = deps.pinner;
    if (pinner === null) throw pinningDisabled();
    const { image, kind, text } = await readForm(
      c.req.raw,
      deps.bodyDeadlineMs ?? UPLOAD_BODY_DEADLINE_MS,
    );
    let imageCid: string;
    let uriCid: string;
    try {
      imageCid = await pinner.pin(image, `image.${kind}`);
      const metadata: PinnedMetadata = {
        ...(text.description === undefined ? {} : { description: text.description }),
        image: `ipfs://${imageCid}`,
        ...(text.website === undefined ? {} : { website: text.website }),
        ...(text.x === undefined ? {} : { x: text.x }),
        ...(text.telegram === undefined ? {} : { telegram: text.telegram }),
      };
      uriCid = await pinner.pin(
        new TextEncoder().encode(JSON.stringify(metadata)),
        'metadata.json',
      );
    } catch (err) {
      // The pinner's messages never hold the node URL; `reasonOf` masks any URL regardless.
      console.error(`Metadata pin failed (${reasonOf(err)}); answered 503.`);
      throw pinningFailed(err);
    }
    return c.json({ uri: `ipfs://${uriCid}`, image: `ipfs://${imageCid}` }, 201);
  });
}
