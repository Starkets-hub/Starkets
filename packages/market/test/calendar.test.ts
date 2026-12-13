import { describe, expect, it } from 'vitest';
import { calendarCovers, marketState, nyseSession } from '../src/calendar.ts';

const at = (iso: string) => new Date(iso);

describe('marketState', () => {
  it('is open on a regular Tuesday afternoon', () => {
    // 15:00 EST.
    expect(marketState(at('2026-12-08T20:00:00Z'))).toEqual({
      state: 'open',
      nextOpen: '2026-12-09T14:30:00.000Z',
    });
  });

  it('opens at 09:30 and closes at 16:00 New York time, both ends exact', () => {
    expect(marketState(at('2026-12-08T14:29:59.999Z'))).toEqual({
      state: 'closed',
      reason: 'after_hours',
      nextOpen: '2026-12-08T14:30:00.000Z',
    });
    expect(marketState(at('2026-12-08T14:30:00Z')).state).toBe('open');
    expect(marketState(at('2026-12-08T20:59:59.999Z')).state).toBe('open');
    expect(marketState(at('2026-12-08T21:00:00Z'))).toEqual({
      state: 'closed',
      reason: 'after_hours',
      nextOpen: '2026-12-09T14:30:00.000Z',
    });
  });

  it('is closed on a Saturday, until Monday', () => {
    expect(marketState(at('2026-12-12T17:00:00Z'))).toEqual({
      state: 'closed',
      reason: 'weekend',
      nextOpen: '2026-12-14T14:30:00.000Z',
    });
  });

  it('is closed on Christmas Day, until the Monday after', () => {
    expect(marketState(at('2026-12-25T17:00:00Z'))).toEqual({
      state: 'closed',
      reason: 'holiday',
      nextOpen: '2026-12-28T14:30:00.000Z',
    });
  });

  it('closes at 13:00 the day after Thanksgiving', () => {
    expect(marketState(at('2026-11-27T17:59:59Z')).state).toBe('open');
    // 13:30 EST.
    expect(marketState(at('2026-11-27T18:30:00Z'))).toEqual({
      state: 'closed',
      reason: 'after_hours',
      nextOpen: '2026-11-30T14:30:00.000Z',
    });
  });

  it('skips the holiday and the weekend after the Christmas Eve early close', () => {
    expect(marketState(at('2026-12-24T18:00:00Z'))).toEqual({
      state: 'closed',
      reason: 'after_hours',
      nextOpen: '2026-12-28T14:30:00.000Z',
    });
  });

  it('opens on an early-close day at the usual time', () => {
    expect(marketState(at('2026-12-23T20:00:00Z')).nextOpen).toBe('2026-12-24T14:30:00.000Z');
  });

  it("carries the next open across New Year's Day into 2027", () => {
    expect(marketState(at('2026-12-31T21:00:00Z')).nextOpen).toBe('2027-01-04T14:30:00.000Z');
  });

  it('reads the date in New York, not in UTC', () => {
    // Saturday 01:00 UTC is still Friday evening in New York.
    expect(marketState(at('2026-12-12T01:00:00Z'))).toMatchObject({ reason: 'after_hours' });
    // Monday 03:00 UTC is still Sunday night in New York.
    expect(marketState(at('2026-12-14T03:00:00Z'))).toMatchObject({
      reason: 'weekend',
      nextOpen: '2026-12-14T14:30:00.000Z',
    });
  });

  it.each([
    ['2027-01-01', "New Year's Day"],
    ['2027-01-18', 'Martin Luther King, Jr. Day'],
    ['2027-02-15', "Washington's Birthday"],
    ['2027-03-26', 'Good Friday'],
    ['2027-05-31', 'Memorial Day'],
    ['2027-06-18', 'Juneteenth, observed'],
    ['2027-07-05', 'Independence Day, observed'],
    ['2027-09-06', 'Labor Day'],
    ['2027-11-25', 'Thanksgiving Day'],
    ['2027-12-24', 'Christmas Day, observed'],
  ])('knows %s (%s) as a 2027 holiday', (date) => {
    expect(marketState(at(`${date}T16:00:00Z`)).reason).toBe('holiday');
    expect(nyseSession(date)).toBeNull();
  });

  it.each([
    '2026-01-01',
    '2026-01-19',
    '2026-02-16',
    '2026-04-03',
    '2026-05-25',
    '2026-06-19',
    '2026-07-03',
    '2026-09-07',
    '2026-11-26',
    '2026-12-25',
  ])('knows %s as a 2026 holiday', (date) => {
    expect(nyseSession(date)).toBeNull();
  });

  it('closes early only on the published 2027 day, the day after Thanksgiving', () => {
    expect(nyseSession('2027-11-26')?.closes.toISOString()).toBe('2027-11-26T18:00:00.000Z');
    expect(marketState(at('2027-11-26T18:00:00Z')).nextOpen).toBe('2027-11-29T14:30:00.000Z');
    // The days before Independence Day and Christmas keep a full session in 2027.
    expect(nyseSession('2027-07-02')?.closes.toISOString()).toBe('2027-07-02T20:00:00.000Z');
    expect(nyseSession('2027-12-23')?.closes.toISOString()).toBe('2027-12-23T21:00:00.000Z');
  });
});

describe('daylight saving time', () => {
  const session = (date: string) => {
    const s = nyseSession(date);
    return s === null ? null : [s.opens.toISOString(), s.closes.toISOString()];
  };

  it('moves the session an hour earlier in UTC across the March change', () => {
    // EST (UTC-5) on Friday 6 March; EDT (UTC-4) from Sunday 8 March 2026.
    expect(session('2026-03-06')).toEqual(['2026-03-06T14:30:00.000Z', '2026-03-06T21:00:00.000Z']);
    expect(session('2026-03-08')).toBeNull();
    expect(session('2026-03-09')).toEqual(['2026-03-09T13:30:00.000Z', '2026-03-09T20:00:00.000Z']);
    expect(marketState(at('2026-03-06T21:00:00Z')).nextOpen).toBe('2026-03-09T13:30:00.000Z');
    expect(marketState(at('2026-03-08T12:00:00Z'))).toEqual({
      state: 'closed',
      reason: 'weekend',
      nextOpen: '2026-03-09T13:30:00.000Z',
    });
    expect(marketState(at('2026-03-09T13:30:00Z')).state).toBe('open');
    expect(marketState(at('2026-03-09T20:00:00Z')).state).toBe('closed');
  });

  it('moves the session an hour later in UTC across the November change', () => {
    // EDT on Friday 30 October; EST from Sunday 1 November 2026.
    expect(session('2026-10-30')).toEqual(['2026-10-30T13:30:00.000Z', '2026-10-30T20:00:00.000Z']);
    expect(session('2026-11-01')).toBeNull();
    expect(session('2026-11-02')).toEqual(['2026-11-02T14:30:00.000Z', '2026-11-02T21:00:00.000Z']);
    expect(marketState(at('2026-11-01T12:00:00Z')).nextOpen).toBe('2026-11-02T14:30:00.000Z');
    expect(marketState(at('2026-11-02T14:29:00Z')).state).toBe('closed');
    expect(marketState(at('2026-11-02T20:30:00Z')).state).toBe('open');
  });
});

describe('calendarCovers', () => {
  it('covers the years whose NYSE tables are transcribed, and no other', () => {
    expect(calendarCovers(at('2026-01-01T05:00:00Z'))).toBe(true);
    expect(calendarCovers(at('2027-12-31T23:00:00Z'))).toBe(true);
    // 2028-01-01 00:30 in New York.
    expect(calendarCovers(at('2028-01-01T05:30:00Z'))).toBe(false);
    expect(calendarCovers(at('2025-12-31T12:00:00Z'))).toBe(false);
  });
});
