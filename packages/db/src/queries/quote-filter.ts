/**
 * Quote asset predicates on the launch token row `t`, shared by every read that keeps or leaves
 * out tokens by what they are paired with.
 */
import { type SQL, sql } from 'drizzle-orm';

const list = (quotes: readonly string[]): SQL =>
  sql.join(
    quotes.map((q) => sql`${q}`),
    sql`, `,
  );

/** Tokens paired with one of `quotes`; null keeps every token. */
export const quoteIn = (quotes: readonly string[] | null): SQL =>
  quotes === null
    ? sql`true`
    : quotes.length === 0
      ? sql`false`
      : sql`t.quote in (${list(quotes)})`;

/** Tokens paired with none of `quotes`. */
export const quoteNotIn = (quotes: readonly string[]): SQL =>
  quotes.length === 0 ? sql`true` : sql`t.quote not in (${list(quotes)})`;
