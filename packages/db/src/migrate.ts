/** Applies the committed migrations to `DATABASE_URL`: `pnpm --filter @starkets/db migrate`. */
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { MIGRATIONS_DIR } from './client.ts';

const url = process.env.DATABASE_URL;
if (url === undefined || url === '') {
  console.error('DATABASE_URL is not set: export it (see .env.example) and run migrate again.');
  process.exit(1);
}

const client = postgres(url, { max: 1, onnotice: () => {} });
try {
  await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_DIR });
  console.log('Migrations applied.');
} finally {
  await client.end();
}
