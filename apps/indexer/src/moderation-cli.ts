/** Entry point of `pnpm --filter indexer moderate`; the logic lives in `moderation.ts`. */
import { createDb } from '@starkets/db';
import { runModerationCli } from './moderation.ts';

process.exitCode = await runModerationCli(process.argv.slice(2), {
  env: process.env,
  withDb: async (url, work) => {
    const db = createDb(url, { max: 1 });
    try {
      await work(db);
    } finally {
      await db.close();
    }
  },
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  now: () => Math.floor(Date.now() / 1000),
});
