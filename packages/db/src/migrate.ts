/** Applies the committed migrations to `DATABASE_URL`: `pnpm --filter @starkets/db migrate`. */
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { MIGRATIONS_DIR } from './client.ts';
import { reasonOf } from './redact.ts';

const url = process.env.DATABASE_URL;
if (url === undefined || url === '') {
  console.error('DATABASE_URL is not set: export it (see .env.example) and run migrate again.');
  process.exit(1);
}

let client: ReturnType<typeof postgres> | undefined;
try {
  client = postgres(url, { max: 1, onnotice: () => {} });
  await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_DIR });
  console.log('Migrations applied.');
} catch (err) {
  // One line: a driver error object can carry the connection string, so only its masked
  // message is printed.
  console.error(`Migrations failed (${reasonOf(err)}).`);
  process.exitCode = 1;
} finally {
  await client?.end().catch(() => {});
}
