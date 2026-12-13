/**
 * Market lists and their 24 h statistics.
 *
 * Volume windows follow the access path documented at the `candles` table: closed 1h `usd`
 * candles through `candles_window_idx`, plus the still-open hour summed from `swaps` through
 * `swaps_ts_idx`, keeping launch and entry pools only. With `H` the start of the current UTC
 * hour, the 24 h window is the open hour plus the 23 closed hours before it (`[H - 23h, now]`)
 * and the trending window the open hour plus the 5 before it.
 *
 * Every list skips hidden tokens and is keyset-paginated on its sort key, the token address
 * breaking ties, so a page boundary never repeats or drops a row of a stable list.
 */
import { GRAD_TICK_DELTA } from '@starkets/chain';
import { type SQL, sql } from 'drizzle-orm';
import type { Db, DbTx } from '../client.ts';
import { queryRows } from '../client.ts';
import { quoteIn, quoteNotIn } from './quote-filter.ts';

type Reader = Db | DbTx;

const HOUR = 3600;

export const MARKET_SORTS = ['trending', 'new', 'top', 'graduating', 'graduated', 'stock'] as const;
export type MarketSort = (typeof MARKET_SORTS)[number];

/** Start of the current UTC hour at `nowSec`. */
export const hourStart = (nowSec: number): number => nowSec - (nowSec % HOUR);

/** First closed hour bucket counted by the 24 h statistics. */
export const dayWindowStart = (nowSec: number): number => hourStart(nowSec) - 23 * HOUR;

/** First closed hour bucket counted by the trending score. */
export const trendingWindowStart = (nowSec: number): number => hourStart(nowSec) - 5 * HOUR;

export interface MarketPageQuery {
  sort: MarketSort;
  /** Quote tokens to keep; null keeps every quote. */
  quotes: readonly string[] | null;
  /**
   * Quote tokens to leave out, inside the query, so a page is as full as the list allows and
   * the cursor never walks past rows a later page would need.
   */
  excludeQuotes?: readonly string[];
  /** The sort key of the last row of the previous page; null for the first page. */
  after: readonly [string, string] | null;
  limit: number;
  /**
   * The ranking time of `top` and `trending`: windows and decay are measured from it, and swaps
   * after it do not count. Every page of one walk passes the first page's time, so the clock
   * moving on between pages can neither repeat nor skip a row.
   */
  nowSec: number;
}

export interface MarketPageRow {
  address: string;
  /** This row's sort key as `[primary, address]`, the input of the next page's `after`. */
  key: [string, string];
}

const visible = sql`not exists (
  select 1 from moderation m where m.token = t.address and m.status = 'hidden')`;

/**
 * Closed 1h `usd` candle volume and open-hour swap volume, one row per contribution. With
 * `decay`, each is a float8 weighted by `0.5^(age / 1 h)`: a closed candle's age is measured
 * from its middle, an open-hour swap's from its own time. With `tokens`, a query yielding token
 * addresses, only their rows are read, filtered inside each branch.
 */
function volumeRows(fromBucket: number, nowSec: number, decay: boolean, tokens?: SQL): SQL {
  const h = hourStart(nowSec);
  const weigh = (v: SQL, age: SQL): SQL =>
    decay ? sql`${v}::float8 * power(0.5::float8, (${age})::float8 / ${HOUR})` : v;
  const only = (column: SQL): SQL =>
    tokens === undefined ? sql`` : sql` and ${column} in (${tokens})`;
  return sql`
    select c.token,
        ${weigh(sql`c.volume_ray`, sql`${nowSec}::int8 - (c.bucket_start + ${HOUR / 2})`)} as v
      from candles c
      where c.interval = '1h' and c.currency = 'usd'
        and c.bucket_start >= ${fromBucket}::int8 and c.bucket_start < ${h}::int8${only(sql`c.token`)}
    union all
    select s.token, ${weigh(sql`s.volume_usd_ray`, sql`${nowSec}::int8 - s.ts`)} as v
      from swaps s join pools p on p.pool_id = s.pool_id and p.kind in ('launch', 'entry')
      where s.ts >= ${h}::int8 and s.ts <= ${nowSec}::int8${only(sql`s.token`)}`;
}

/**
 * One page of a market list. Sort keys, primary first:
 * - `new` and `stock`: `launched_at` descending; `graduated`: `graduated_at` descending; ties
 *   in descending address order (both orders read their index backwards).
 * - `top`: 24 h USD volume (RAY-scaled, exact) descending; tokens without volume are not listed.
 * - `trending`: the sum of `volume_usd * 0.5^(age_minutes / 60)` over the trending window (the
 *   current UTC hour and the 5 closed hours before it), descending, as a float8 (a ranking,
 *   never a displayed amount); tokens without volume are not listed.
 * - `graduating`: ticks risen from launch (capped at graduation) descending, for tokens not yet
 *   graduated with progress of at least 0.25.
 * Ties of `top`, `trending` and `graduating` are in ascending address order.
 */
export async function marketPage(db: Reader, q: MarketPageQuery): Promise<MarketPageRow[]> {
  if (q.quotes !== null && q.quotes.length === 0) return [];
  const base = sql`${visible} and ${quoteIn(q.quotes)} and ${quoteNotIn(q.excludeQuotes ?? [])}`;
  const [k1, k2] = q.after ?? [null, null];
  let query: SQL;
  switch (q.sort) {
    case 'new':
    case 'stock':
      query = sql`select t.address, t.launched_at::text as k1 from tokens t
        where ${base}
          and ${k1 === null ? sql`true` : sql`(t.launched_at, t.address) < (${k1}::int8, ${k2})`}
        order by t.launched_at desc, t.address desc limit ${q.limit}`;
      break;
    case 'graduated':
      query = sql`select t.address, t.graduated_at::text as k1 from tokens t
        where t.graduated_at is not null and ${base}
          and ${k1 === null ? sql`true` : sql`(t.graduated_at, t.address) < (${k1}::int8, ${k2})`}
        order by t.graduated_at desc, t.address desc limit ${q.limit}`;
      break;
    case 'graduating': {
      const risen = sql`least(case when t.meme_is_token0 then p.tick - t.initial_tick
        else t.initial_tick - p.tick end, ${GRAD_TICK_DELTA}::int8)`;
      query = sql`select g.address, g.k1::text as k1 from (
          select t.address, ${risen} as k1 from tokens t join pools p on p.pool_id = t.pool_id
          where t.graduated_at is null and p.tick is not null and ${base}) g
        where 4 * g.k1 >= ${GRAD_TICK_DELTA}::int8
          and ${k1 === null ? sql`true` : sql`(g.k1 < ${k1}::int8 or (g.k1 = ${k1}::int8 and g.address > ${k2}))`}
        order by g.k1 desc, g.address asc limit ${q.limit}`;
      break;
    }
    case 'top':
    case 'trending': {
      const top = q.sort === 'top';
      const from = top ? dayWindowStart(q.nowSec) : trendingWindowStart(q.nowSec);
      const rows = volumeRows(from, q.nowSec, !top);
      const cast = top ? sql`numeric` : sql`float8`;
      query = sql`select r.address, r.k1::text as k1 from (
          select t.address, v.k1 from (select token, sum(v) as k1 from (${rows}) x group by token) v
          join tokens t on t.address = v.token
          where v.k1 > 0 and ${base}) r
        where ${k1 === null ? sql`true` : sql`(r.k1 < ${k1}::${cast} or (r.k1 = ${k1}::${cast} and r.address > ${k2}))`}
        order by r.k1 desc, r.address asc limit ${q.limit}`;
      break;
    }
  }
  const rows = await queryRows<{ address: string; k1: string }>(db, query);
  return rows.map((r) => ({ address: r.address, key: [r.k1, r.address] }));
}

export interface MarketStats {
  /** 24 h USD volume, RAY-scaled. */
  volumeUsdRay: bigint;
  trades: number;
  /**
   * The USD price the 24 h change is measured from: the close of the last 1h candle before the
   * window, or for a token first traded inside it, the open of its first candle. NULL without
   * any candle up to now.
   */
  baseUsdRay: bigint | null;
}

/** 24 h statistics of each of `addresses` (at most a page); tokens without trades are absent. */
export async function marketStats(
  db: Reader,
  addresses: readonly string[],
  nowSec: number,
): Promise<Map<string, MarketStats>> {
  const out = new Map<string, MarketStats>();
  if (addresses.length === 0) return out;
  const list = sql.join(
    addresses.map((a) => sql`${a}`),
    sql`, `,
  );
  const from = dayWindowStart(nowSec);
  const h = hourStart(nowSec);
  const rows = await queryRows<{
    token: string;
    volume: string;
    trades: string;
    base: string | null;
  }>(
    db,
    sql`with v as (
        select token, sum(volume) as volume, sum(trades) as trades from (
          select c.token, c.volume_ray as volume, c.trades::int8 as trades from candles c
            where c.interval = '1h' and c.currency = 'usd' and c.token in (${list})
              and c.bucket_start >= ${from}::int8 and c.bucket_start < ${h}::int8
          union all
          select s.token, s.volume_usd_ray, 1 from swaps s
            join pools p on p.pool_id = s.pool_id and p.kind in ('launch', 'entry')
            where s.ts >= ${h}::int8 and s.token in (${list})
        ) x group by token)
      select a.token, coalesce(v.volume, 0)::text as volume, coalesce(v.trades, 0)::text as trades,
        coalesce(
          (select c.close_ray from candles c where c.token = a.token and c.interval = '1h'
             and c.currency = 'usd' and c.bucket_start < ${from}::int8
             order by c.bucket_start desc limit 1),
          (select c.open_ray from candles c where c.token = a.token and c.interval = '1h'
             and c.currency = 'usd' and c.bucket_start >= ${from}::int8
             order by c.bucket_start asc limit 1)
        )::text as base
      from (select unnest(array[${list}]::text[]) as token) a left join v on v.token = a.token`,
  );
  for (const r of rows) {
    out.set(r.token, {
      volumeUsdRay: BigInt(r.volume),
      trades: Number(r.trades),
      baseUsdRay: r.base === null ? null : BigInt(r.base),
    });
  }
  return out;
}

export interface SearchQuery {
  /** The search text, trimmed: a symbol in any case, or the start of a name in any case. */
  text: string;
  /** The text as a normalised address when it spells one; null otherwise. */
  address: string | null;
  /** Quote tokens whose markets are left out. */
  excludeQuotes: readonly string[];
  limit: number;
  /** The end of the 24 h volume window that ranks the matches. */
  nowSec: number;
}

/**
 * Name-prefix matching starts at this many characters (code points): one character would match a
 * large share of every name. A shorter text still matches an exact symbol or an address.
 */
export const NAME_PREFIX_MIN_CHARS = 2;

/**
 * The bound on name-prefix candidates: at most this many name matches are ranked, the first by
 * lowercase name in byte order (then address), read in that order from
 * `tokens_name_lower_prefix_idx`, so a short prefix never sums the 24 h volume of every token
 * whose name starts with it. Address and exact-symbol matches are never cut by it.
 */
export const NAME_CANDIDATES = 200;

/** `text` as a LIKE prefix pattern: `%`, `_` and the escape character match themselves. */
export const likePrefix = (text: string): string => `${text.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * Tokens matching a search, best first: those whose address is `address`, whose symbol is
 * `text` in any case, or whose name starts with `text` in any case (from
 * `NAME_PREFIX_MIN_CHARS`, and at most `NAME_CANDIDATES` of them). Hidden tokens and markets
 * paired with `excludeQuotes` never match. An exact symbol ranks first, then 24 h USD volume
 * (`volumeRows`, as `top` ranks), then ascending address.
 */
export async function searchTokens(db: Reader, q: SearchQuery): Promise<string[]> {
  const volumes = volumeRows(dayWindowStart(q.nowSec), q.nowSec, false, sql`select address from m`);
  const exact = sql`lower(t.symbol) = lower(${q.text})`;
  const listed = sql`${visible} and ${quoteNotIn(q.excludeQuotes)}`;
  const byName = [...q.text].length >= NAME_PREFIX_MIN_CHARS;
  const rows = await queryRows<{ address: string }>(
    db,
    sql`with named as (
        select t.address from tokens t
        where ${byName ? sql`lower(t.name) like lower(${likePrefix(q.text)}) escape '\\'` : sql`false`}
          and ${listed}
        order by lower(t.name) using ~<~, t.address
        limit ${NAME_CANDIDATES}),
      m as (
        select t.address, ${exact} as exact from tokens t
        where (${q.address === null ? sql`false` : sql`t.address = ${q.address}`}
            or ${exact}
            or t.address in (select address from named))
          and ${listed}),
      v as (select x.token, sum(x.v) as volume from (${volumes}) x group by x.token)
      select m.address from m left join v on v.token = m.address
      order by m.exact desc, coalesce(v.volume, 0) desc, m.address asc
      limit ${q.limit}`,
  );
  return rows.map((r) => r.address);
}

/**
 * Whether a token that is not hidden has `symbol` as its symbol, in any case, whatever it is
 * paired with: the launch form's warning that a ticker is taken.
 */
export async function symbolTaken(db: Reader, symbol: string): Promise<boolean> {
  const [row] = await queryRows<{ taken: boolean }>(
    db,
    sql`select exists(select 1 from tokens t
      where lower(t.symbol) = lower(${symbol}) and ${visible}) as taken`,
  );
  return row?.taken ?? false;
}
