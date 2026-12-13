/**
 * NYSE core trading sessions, for showing whether the market behind a stock token is open.
 *
 * The core session runs 09:30-16:00 America/New_York, or 09:30-13:00 on an early-close day.
 * New York wall time is converted with `Intl.DateTimeFormat`, so daylight saving time follows
 * the runtime's time zone data.
 */

const NEW_YORK = 'America/New_York';
const OPEN_MINUTE = 9 * 60 + 30;
const CLOSE_MINUTE = 16 * 60;
const EARLY_CLOSE_MINUTE = 13 * 60;

/**
 * NYSE holidays and 13:00 early closes for 2026 and 2027, transcribed from the "Holidays &
 * Trading Hours" tables and their footnotes at https://www.nyse.com/markets/hours-calendars,
 * retrieved 2026-12-08. Extend both tables, and `COVERED_YEARS`, when NYSE publishes a year.
 */
const HOLIDAYS: ReadonlyMap<string, string> = new Map([
  ['2026-01-01', "New Year's Day"],
  ['2026-01-19', 'Martin Luther King, Jr. Day'],
  ['2026-02-16', "Washington's Birthday"],
  ['2026-04-03', 'Good Friday'],
  ['2026-05-25', 'Memorial Day'],
  ['2026-06-19', 'Juneteenth National Independence Day'],
  ['2026-07-03', 'Independence Day (observed)'],
  ['2026-09-07', 'Labor Day'],
  ['2026-11-26', 'Thanksgiving Day'],
  ['2026-12-25', 'Christmas Day'],
  ['2027-01-01', "New Year's Day"],
  ['2027-01-18', 'Martin Luther King, Jr. Day'],
  ['2027-02-15', "Washington's Birthday"],
  ['2027-03-26', 'Good Friday'],
  ['2027-05-31', 'Memorial Day'],
  ['2027-06-18', 'Juneteenth National Independence Day (observed)'],
  ['2027-07-05', 'Independence Day (observed)'],
  ['2027-09-06', 'Labor Day'],
  ['2027-11-25', 'Thanksgiving Day'],
  ['2027-12-24', 'Christmas Day (observed)'],
]);

/** Same source: the day after Thanksgiving in both years, and Christmas Eve 2026. */
const EARLY_CLOSES: ReadonlySet<string> = new Set(['2026-11-27', '2026-12-24', '2027-11-26']);

const COVERED_YEARS: ReadonlySet<number> = new Set([2026, 2027]);

export interface MarketState {
  state: 'open' | 'closed';
  /** Why the market is closed; absent while it is open. */
  reason?: 'weekend' | 'holiday' | 'after_hours';
  /** The next session's open as an ISO 8601 UTC timestamp, after the current one if open. */
  nextOpen: string;
}

export interface Session {
  opens: Date;
  closes: Date;
}

const wallClock = new Intl.DateTimeFormat('en-US', {
  timeZone: NEW_YORK,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** New York wall-clock fields of the instant `at`. */
function newYorkFields(at: Date) {
  const f: Record<string, number> = {};
  for (const p of wallClock.formatToParts(at)) {
    if (p.type !== 'literal') f[p.type] = Number(p.value);
  }
  const { year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0 } = f;
  return { year, month, day, hour, minute, second };
}

/** `YYYY-MM-DD` of the New York calendar day that contains `at`. */
function newYorkDate(at: Date): string {
  const { year, month, day } = newYorkFields(at);
  return isoDate(Date.UTC(year, month - 1, day));
}

/** New York's offset from UTC at the instant `ms`, in minutes (-300 in winter, -240 in summer). */
function offsetMinutes(ms: number): number {
  const whole = Math.floor(ms / 1000) * 1000;
  const f = newYorkFields(new Date(whole));
  const asUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  return Math.round((asUtc - whole) / 60_000);
}

/**
 * The instant at which New York's clocks read `minute` minutes past midnight on `date`. Correct
 * for every wall time that exists exactly once; sessions start well clear of the 02:00 change.
 */
function newYorkInstant(date: string, minute: number): Date {
  const [y = 0, m = 0, d = 0] = date.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, 0, minute);
  // The offset at the wall time read as UTC is off by one only within hours of a change;
  // the second pass corrects it.
  const first = wall - offsetMinutes(wall) * 60_000;
  return new Date(wall - offsetMinutes(first) * 60_000);
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function nextDate(date: string): string {
  return isoDate(Date.parse(`${date}T00:00:00Z`) + 86_400_000);
}

function isWeekend(date: string): boolean {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6;
}

/**
 * The core session on the New York calendar day `date` (`YYYY-MM-DD`), or null when the
 * exchange does not open that day.
 */
export function nyseSession(date: string): Session | null {
  if (isWeekend(date) || HOLIDAYS.has(date)) return null;
  const close = EARLY_CLOSES.has(date) ? EARLY_CLOSE_MINUTE : CLOSE_MINUTE;
  return { opens: newYorkInstant(date, OPEN_MINUTE), closes: newYorkInstant(date, close) };
}

/**
 * Whether the holiday tables cover the New York year of `now`. Outside them only weekends are
 * known closures, so callers should flag the answer as unverified (and operators extend them).
 */
export function calendarCovers(now: Date): boolean {
  return COVERED_YEARS.has(newYorkFields(now).year);
}

/** Whether the NYSE core session is open at `now`, why not, and when it next opens. */
export function marketState(now: Date): MarketState {
  const today = newYorkDate(now);
  const session = nyseSession(today);
  let nextOpen: Date | null = session !== null && now < session.opens ? session.opens : null;
  // A fortnight bounds the search: no NYSE closure has ever run that long by calendar.
  for (let d = today, i = 0; nextOpen === null && i < 14; i++) {
    d = nextDate(d);
    nextOpen = nyseSession(d)?.opens ?? null;
  }
  if (nextOpen === null) throw new Error(`no NYSE session within two weeks of ${today}`);
  const next = nextOpen.toISOString();

  if (session === null) {
    return { state: 'closed', reason: HOLIDAYS.has(today) ? 'holiday' : 'weekend', nextOpen: next };
  }
  if (now >= session.opens && now < session.closes) return { state: 'open', nextOpen: next };
  return { state: 'closed', reason: 'after_hours', nextOpen: next };
}
