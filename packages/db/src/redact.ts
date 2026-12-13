/**
 * Log-safe text for the indexer and the API: URLs reduced to their scheme and host, and errors
 * as one line. A driver or transport error can quote a connection string or an RPC URL with its
 * password or key, so nothing either process logs about an error may bypass `reasonOf`.
 */

/**
 * A URL in running text: the scheme, then (when there is an `@` before the next whitespace) a
 * userinfo running to the LAST such `@`, so a raw password holding `@`, `(`, `)`, `<`, `>`, `"`,
 * `'`, `/` or `%` is consumed whole; then the host, then the rest of the URL up to whitespace or
 * a character that usually closes it in prose. Over-masking a path that holds an `@` is safe.
 */
const URL_IN_TEXT = /\b([a-z][a-z0-9+.-]*):\/\/(\S*@)?([^\s/?#@"'<>()]*)([^\s"'<>()]*)/gi;

/**
 * A postgres URL's scheme and userinfo running to the last `@` of its line, whitespace included:
 * a raw password may hold a space, which ends a URL anywhere else. Masked before
 * `URL_IN_TEXT`, which then reads `***@` as the userinfo. It may consume prose up to an `@`
 * further on the line, such as an email address; over-masking is safe.
 */
const POSTGRES_USERINFO = /\b(postgres(?:ql)?:\/\/)[^\r\n]*@/gi;

/** Sentence punctuation that may follow a URL; never part of what is masked. */
const TRAILING = /[.,;:!?]+$/;

function masked(scheme: string, userinfo: string, host: string, rest: string): string {
  const hidden = userinfo !== '' || (rest !== '' && rest !== '/');
  return `${scheme}://${host}/${hidden ? '***' : ''}`;
}

/**
 * `raw` reduced to its scheme and host, with `***` for anything after them (credentials, path,
 * query, fragment), so a message can name a URL without its password or key. A value that is
 * not a URL is never echoed: `(not a URL)`.
 */
export function maskUrl(raw: string): string {
  const m = /^([a-z][a-z0-9+.-]*):\/\/(\S*@)?([^\s/?#@"'<>()]*)(\S*)$/i.exec(raw);
  if (m === null || m[3] === '') return '(not a URL)';
  return masked(m[1] as string, m[2] ?? '', m[3] as string, m[4] as string);
}

/**
 * Every URL in `text` masked as `maskUrl` does, keeping punctuation that follows it. A `file:`
 * URL without userinfo is kept whole: it names a local source file (a stack frame's location)
 * and carries no credentials.
 */
export function maskUrls(text: string): string {
  const unquoted = text.replace(POSTGRES_USERINFO, '$1***@');
  return unquoted.replace(URL_IN_TEXT, (url: string) => {
    const tail = TRAILING.exec(url)?.[0] ?? '';
    const body = url.slice(0, url.length - tail.length);
    const m = /^([a-z][a-z0-9+.-]*):\/\/(\S*@)?([^\s/?#@"'<>()]*)(.*)$/is.exec(body);
    if (m === null) return `(not a URL)${tail}`;
    const scheme = m[1] as string;
    const userinfo = m[2] ?? '';
    const host = m[3] as string;
    const rest = m[4] as string;
    // A bare scheme names a kind of URL ("a postgres:// URL") and holds nothing to hide.
    if (userinfo === '' && host === '' && rest === '') return url;
    if (userinfo === '' && scheme.toLowerCase() === 'file') return url;
    return `${masked(scheme, userinfo, host, rest)}${tail}`;
  });
}

/** The message of an error, an error-like object (a `message` string) or any other value. */
function messageOf(err: unknown): string {
  if (err instanceof AggregateError && err.message === '') {
    return err.errors.map(messageOf).join('; ');
  }
  if (err instanceof Error) {
    if (err.message !== '') return err.message;
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : err.name;
  }
  if (typeof err === 'object' && err !== null) {
    const message = (err as { message?: unknown }).message;
    return typeof message === 'string' ? message : Object.prototype.toString.call(err);
  }
  return String(err);
}

/**
 * An error as one line for the logs: its message only (never its stack, its other fields or
 * its cause, where a driver may keep the raw connection string), with line breaks folded into
 * spaces and every URL masked by `maskUrls`.
 */
export function reasonOf(err: unknown): string {
  return maskUrls(messageOf(err)).replace(/\s*[\r\n]+\s*/g, ' ');
}

/**
 * `reasonOf(err)`, then the stack frames of an Error, for an unexpected failure worth tracing.
 * Only the frame lines (`at ...`) are kept, masked too: the head of a stack repeats the raw
 * message, which may quote a URL, so the masked reason stands in for it.
 */
export function reasonWithStack(err: unknown): string {
  const reason = reasonOf(err);
  if (!(err instanceof Error) || typeof err.stack !== 'string') return reason;
  const frames = err.stack
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .map((line) => `    ${maskUrls(line.trim())}`);
  return [reason, ...frames].join('\n');
}
