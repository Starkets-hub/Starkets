/**
 * Every failure answers `{ error: { code, message } }`. The message is one English sentence that
 * names the cause and the fix (spec 5.9.5); internals such as stack traces, SQL or driver text
 * never reach a response. The two 451 answers are the exception: their messages are fixed
 * notices, and offer no way around the restriction.
 */
import type { Hook } from '@hono/zod-openapi';
import { reasonWithStack } from '@starkets/db';
import type { Context, Env, ErrorHandler, NotFoundHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

export const ERROR_CODES = [
  'invalid_parameter',
  'invalid_cursor',
  'cursor_expired',
  'invalid_range',
  'not_found',
  'token_not_found',
  'stock_not_found',
  'not_indexed',
  'database_unavailable',
  'query_timeout',
  'internal_error',
  'region_unavailable',
  'stocks_unavailable',
  'upgrade_required',
  'invalid_message',
  'invalid_channel',
  'subscription_limit',
  'rate_limited',
  'channel_unavailable',
  'connection_limit',
  'invalid_image',
  'image_too_large',
  'invalid_field',
  'pinning_unavailable',
  'pinning_busy',
  'upload_timeout',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: ContentfulStatusCode;
  readonly code: ErrorCode;

  /** `cause`: for an internal error, the failure it answers for, which only the log shows. */
  constructor(
    status: ContentfulStatusCode,
    code: ErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.status = status;
    this.code = code;
  }
}

export const notIndexed = () =>
  new ApiError(
    503,
    'not_indexed',
    'The indexer has not committed any block yet; retry once it has started.',
  );

export const databaseUnavailable = () =>
  new ApiError(503, 'database_unavailable', 'The database is unreachable; retry in a few seconds.');

/** The site tier (spec 7): the whole API but `GET /v1/geo`, for a sanctioned country. */
export const regionUnavailable = () =>
  new ApiError(451, 'region_unavailable', 'Starkets is not available in your region.');

/**
 * The stock tier (spec 7): stocks and stock-paired tokens. A code of its own, so a client can
 * tell a closed stock page from a closed site without reading the notice.
 */
export const stocksUnavailable = () =>
  new ApiError(451, 'stocks_unavailable', 'Stock-paired markets are not available in your region.');

export const invalidImage = () =>
  new ApiError(
    400,
    'invalid_image',
    'The image is not a PNG, JPEG, GIF or WebP file; attach an image in one of those formats.',
  );

export const imageTooLarge = () =>
  new ApiError(
    413,
    'image_too_large',
    'The image is larger than 2 MB; attach an image of at most 2 MB.',
  );

/** A form field that breaks its rule; `message` names the field, the rule and the fix. */
export const invalidField = (message: string) => new ApiError(400, 'invalid_field', message);

/** Too many uploads from one client; `retryAfterSeconds` is when the next one fits. */
export function uploadsRateLimited(limit: number, retryAfterSeconds: number): ApiError {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return new ApiError(
    429,
    'rate_limited',
    `This IP address has made ${limit} upload attempts, failed ones included, in the past hour; try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`,
  );
}

/** Pinning is turned off: the server runs without `IPFS_PIN_URL`. */
export const pinningDisabled = () =>
  new ApiError(
    503,
    'pinning_unavailable',
    'Image uploads are turned off on this server; try again later or ask its operator to turn them on.',
  );

/** Every upload slot of this process is taken; the request was refused before its body. */
export const pinningBusy = () =>
  new ApiError(
    503,
    'pinning_busy',
    'Too many uploads are in progress on this server; try again in a few seconds.',
  );

/** The body did not arrive within the upload deadline. */
export const uploadTimeout = (deadlineMs: number) =>
  new ApiError(
    408,
    'upload_timeout',
    `The upload did not arrive within ${Math.max(1, Math.round(deadlineMs / 1000))} seconds; check the connection and send the form again.`,
  );

/** The IPFS node failed, refused or timed out; the cause is logged, masked. */
export const pinningFailed = (cause: unknown) =>
  new ApiError(
    503,
    'pinning_unavailable',
    'The IPFS node did not take the upload; try again in a few minutes.',
    { cause },
  );

const queryTimeout = () =>
  new ApiError(
    503,
    'query_timeout',
    'The query ran past its time limit; narrow the request or retry in a few seconds.',
  );

const internalError = (cause: unknown) =>
  new ApiError(500, 'internal_error', 'The server failed to answer; retry in a few seconds.', {
    cause,
  });

/**
 * The log line for an internal error: the masked message and stack frames of the failure it
 * answers for (its `cause`), never the raw error object.
 */
export function internalErrorLine(apiError: ApiError, err: unknown): string {
  return `internal_error: ${reasonWithStack(apiError.cause ?? err)}`;
}

// SQLSTATE classes 08 (connection exception) and 57P (operator intervention, such as a server
// shutdown); the socket and DNS errors Node reports for an unreachable server; and the codes
// postgres.js gives its own connection failures.
const CONNECTION_SQLSTATE = /^(08|57P)/;
const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
]);
const STATEMENT_TIMEOUT = '57014';

/** The `code` of `err` or of any error in its `cause` chain, outermost first. */
function codes(err: unknown): string[] {
  const out: string[] = [];
  for (let e = err, depth = 0; typeof e === 'object' && e !== null && depth < 8; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') out.push(code);
    e = (e as { cause?: unknown }).cause;
  }
  return out;
}

/** The answer for any thrown value: API errors as they are, database failures as 503. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  const found = codes(err);
  if (found.includes(STATEMENT_TIMEOUT)) return queryTimeout();
  if (found.some((c) => CONNECTION_SQLSTATE.test(c) || CONNECTION_CODES.has(c))) {
    return databaseUnavailable();
  }
  return internalError(err);
}

export function errorBody(err: ApiError) {
  return { error: { code: err.code, message: err.message } };
}

export const respondError = (c: Context, err: ApiError) => c.json(errorBody(err), err.status);

export const onError: ErrorHandler = (err, c) => {
  const apiError = toApiError(err);
  if (apiError.code === 'internal_error') console.error(internalErrorLine(apiError, err));
  return respondError(c, apiError);
};

export const notFound: NotFoundHandler = (c) =>
  respondError(
    c,
    new ApiError(
      404,
      'not_found',
      'No endpoint answers this path; see openapi.json for the routes.',
    ),
  );

/** Request validation: the first problem found, as the schema's own one-sentence message. */
export const validationHook: Hook<unknown, Env, string, Response | undefined> = (result, c) => {
  if (result.success) return undefined;
  const issue = result.error.issues[0];
  const message =
    issue?.message !== undefined && /; .+\.$/.test(issue.message)
      ? issue.message
      : `${issue?.path.join('.') || 'the request'} is not valid; check it against openapi.json.`;
  return respondError(c, new ApiError(400, 'invalid_parameter', message));
};
