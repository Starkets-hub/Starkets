import { describe, expect, it } from 'vitest';
import { maskUrl, maskUrls, reasonOf, reasonWithStack } from '../src/redact.ts';

const SECRET = 'hunter2';

describe('maskUrl', () => {
  it('keeps the scheme and host, and hides credentials, path and query', () => {
    expect(maskUrl('https://user:pw@rpc.example.com:8443/v2/key?x=1')).toBe(
      'https://rpc.example.com:8443/***',
    );
    expect(maskUrl('postgres://u:p@db/starkets')).toBe('postgres://db/***');
    expect(maskUrl('https://rpc.example.com/')).toBe('https://rpc.example.com/');
    expect(maskUrl('https://rpc.example.com')).toBe('https://rpc.example.com/');
    expect(maskUrl('not a url with a key')).toBe('(not a URL)');
    expect(maskUrl(`postgres://:${SECRET}@`)).toBe('(not a URL)');
  });

  it('hides a raw password whatever characters it holds', () => {
    for (const password of [
      `${SECRET}@x`,
      `${SECRET})x`,
      `(${SECRET}`,
      `${SECRET}"x`,
      `${SECRET}<x>`,
      `${SECRET}%x`,
      `${SECRET}%40x`,
      `${SECRET}'/x#?`,
    ]) {
      expect(maskUrl(`postgres://api:${password}@db.test:5432/starkets`)).toBe(
        'postgres://db.test:5432/***',
      );
    }
  });
});

describe('maskUrls', () => {
  it('masks every URL in a message, keeping the punctuation after it', () => {
    expect(
      maskUrls(
        `connect to postgres://api:${SECRET}@db.test/x failed (see https://rpc.example.com/v2/${SECRET}).`,
      ),
    ).toBe('connect to postgres://db.test/*** failed (see https://rpc.example.com/***).');
    expect(maskUrls('got mysql://db.test/***.')).toBe('got mysql://db.test/***.');
    expect(maskUrls('at https://rpc.example.com, then')).toBe('at https://rpc.example.com/, then');
    // A bare scheme is a kind of URL, not one.
    expect(maskUrls('must be a postgres:// or postgresql:// URL.')).toBe(
      'must be a postgres:// or postgresql:// URL.',
    );
    expect(maskUrls(`a postgres://:${SECRET}@ URL`)).toBe('a postgres:///*** URL');
  });

  it('consumes a raw password up to the last @ of the URL', () => {
    for (const password of ['p@ss', 'p)a(ss', 'p"ss', 'p<a>ss', 'p%ss', "p'ss", 'p@)"<>%ss']) {
      const text = maskUrls(`bad url "postgres://api:${SECRET}${password}@db.test:5432/x" here`);
      expect(text).toBe('bad url "postgres://db.test:5432/***" here');
      expect(text).not.toContain(SECRET);
    }
  });

  it('consumes a raw postgres password holding whitespace, up to the last @ of the line', () => {
    for (const password of [' x', 'pa ss', 'p\tss', 'p ss@x y', 'p/a ss', 'p:a ss']) {
      for (const scheme of ['postgres', 'postgresql']) {
        const text = maskUrls(`connect to ${scheme}://api:${SECRET}${password}@db.test/x failed`);
        expect(text).toBe(`connect to ${scheme}://db.test/*** failed`);
        expect(text).not.toContain(SECRET);
      }
    }
    // A line break ends it: the next line is not consumed.
    expect(maskUrls(`postgres://db.test/x\nmail admin@example.com`)).toBe(
      'postgres://db.test/***\nmail admin@example.com',
    );
  });

  it('keeps file: URLs whole, so stack frames keep their source locations', () => {
    expect(maskUrls('at run (file:///srv/app/src/main.ts:12:5)')).toBe(
      'at run (file:///srv/app/src/main.ts:12:5)',
    );
    expect(maskUrls('at file:///srv/app/src/main.ts:12:5')).toBe(
      'at file:///srv/app/src/main.ts:12:5',
    );
    // One that names credentials anyway is masked as any URL.
    expect(maskUrls(`at file://u:${SECRET}@host/x`)).toBe('at file://host/***');
  });
});

describe('reasonOf', () => {
  it('gives one line with every URL masked', () => {
    const err = new Error(
      `connect failed for postgres://u:${SECRET}@db.internal/x\n    at https://rpc.example.com/v2/${SECRET}`,
    );
    expect(reasonOf(err)).toBe(
      'connect failed for postgres://db.internal/*** at https://rpc.example.com/***',
    );
    expect(reasonOf('plain')).toBe('plain');
    expect(reasonOf(42)).toBe('42');
  });

  it('reads only the message of a postgres.js-style error, never its fields or cause', () => {
    // postgres.js copies the server's fields onto the error; a URL parse failure keeps the raw
    // input; neither may reach a log line.
    const pg = Object.assign(new Error(`password authentication failed for user "api"`), {
      name: 'PostgresError',
      code: '28P01',
      input: `postgres://api:${SECRET}"(x@db.test/starkets`,
      query: `select '${SECRET}'`,
    });
    expect(reasonOf(pg)).toBe('password authentication failed for user "api"');
    const parse = Object.assign(new TypeError('Invalid URL'), {
      code: 'ERR_INVALID_URL',
      input: `postgres://api:${SECRET}@db.test/starkets`,
    });
    expect(reasonOf(parse)).toBe('Invalid URL');
    const wrapped = new Error('connect failed', { cause: new Error(`postgres://api:${SECRET}@h`) });
    expect(reasonOf(wrapped)).toBe('connect failed');
  });

  it('masks an error-like object that is not an Error', () => {
    const thrown = { message: `write CONNECTION_CLOSED postgres://api:${SECRET}<>@db.test/x` };
    expect(reasonOf(thrown)).toBe('write CONNECTION_CLOSED postgres://db.test/***');
    expect(reasonOf({ code: 'X' })).toBe('[object Object]');
  });

  it('names an error that has no message by its code, or by the messages it aggregates', () => {
    const refused = Object.assign(new Error(''), { code: 'ECONNREFUSED' });
    expect(reasonOf(refused)).toBe('ECONNREFUSED');
    const both = new AggregateError([
      new Error('connect ECONNREFUSED ::1:5432'),
      new Error('connect ECONNREFUSED 127.0.0.1:5432'),
    ]);
    expect(reasonOf(both)).toBe(
      'connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432',
    );
  });
});

describe('reasonWithStack', () => {
  it('gives the masked reason, then the stack frames, never the raw message', () => {
    const err = new Error(`connect to postgres://api:${SECRET}")@db.test/x failed`);
    const lines = reasonWithStack(err).split('\n');
    expect(lines[0]).toBe('connect to postgres://db.test/*** failed');
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines.slice(1)) expect(line).toMatch(/^ {4}at /);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('keeps the file: locations of ESM stack frames', () => {
    const err = new Error('boom');
    err.stack = [
      'Error: boom',
      '    at run (file:///srv/app/src/main.ts:12:5)',
      '    at file:///srv/app/src/main.ts:30:1',
      '    at node:internal/modules/esm/module_job:271:25',
    ].join('\n');
    expect(reasonWithStack(err)).toBe(
      [
        'boom',
        '    at run (file:///srv/app/src/main.ts:12:5)',
        '    at file:///srv/app/src/main.ts:30:1',
        '    at node:internal/modules/esm/module_job:271:25',
      ].join('\n'),
    );
  });

  it('gives the reason alone for a value that is not an Error', () => {
    expect(reasonWithStack(`postgres://api:${SECRET}@db.test/x`)).toBe('postgres://db.test/***');
  });
});
