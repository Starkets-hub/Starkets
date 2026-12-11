/**
 * One-line warnings logged at startup about configuration that will fail later rather than now:
 * - the NYSE holiday tables of `@starkets/market` end each year and are extended by hand, so a
 *   missing next year is flagged while there is time to add it;
 * - a pool-priced quote whose pool has no stored state halts indexing at the first range that
 *   values it, since a range never stores a wrong USD value.
 */
import { calendarCovers } from '@starkets/market';
import type { PoolPriceBook } from './pool-price-book.ts';

const newYorkYear = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
});

/** The warning when the calendar does not cover the New York year of `now` or the next one. */
export function calendarWarning(now: Date): string | null {
  const year = Number(newYorkYear.format(now));
  // Mid-year instants: unambiguous in every time zone.
  const missing = [year, year + 1].filter((y) => !calendarCovers(new Date(Date.UTC(y, 6, 1))));
  if (missing.length === 0) return null;
  return `The NYSE holiday calendar does not cover ${missing.join(' and ')}, so market hours there treat only weekends as closed; extend the holiday tables in @starkets/market.`;
}

/** One warning per pool-priced quote that has no price yet; `book` must be loaded. */
export function unpricedQuoteWarnings(book: PoolPriceBook): string[] {
  return book.quotes
    .filter((pq) => book.latest(pq.poolId) === null)
    .map(
      (pq) =>
        `${pq.quote.symbol} has no USD price yet: its pool ${pq.poolId} has no stored state or swap, so indexing halts at the first range that values ${pq.quote.symbol} until that pool is initialised.`,
    );
}
