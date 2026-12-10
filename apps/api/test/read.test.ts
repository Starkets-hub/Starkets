/**
 * Every request reads one consistent snapshot: a repeatable-read, read-only transaction, so two
 * queries of one request can never see different indexer commits.
 */
import { queryRows } from '@starkets/db';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createContext } from '../src/context.ts';
import { read } from '../src/read.ts';
import { freshDb, hermes, IPFS_GATEWAY, NOW, network, TRUSTED_GEO } from './support.ts';

describe('read', () => {
  it('runs in a repeatable-read, read-only transaction', async () => {
    const ctx = createContext({
      db: await freshDb(),
      network,
      now: () => NOW * 1000,
      hermesFetch: hermes(),
      ipfsGateway: IPFS_GATEWAY,
      geo: TRUSTED_GEO,
    });
    const settings = await read(ctx, async (scope) => {
      const [row] = await queryRows<{ iso: string; ro: string }>(
        scope.tx,
        sql`select current_setting('transaction_isolation') as iso,
          current_setting('transaction_read_only') as ro`,
      );
      return row;
    });
    expect(settings).toEqual({ iso: 'repeatable read', ro: 'on' });
  });
});
