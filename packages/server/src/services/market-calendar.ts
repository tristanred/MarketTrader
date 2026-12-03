import { isHoliday } from 'nyse-holidays';

/**
 * NYSE regular session window in UTC. `start` is 09:30 ET, `end` is 16:00 ET
 * (or `now` if the session is still in progress). Both are `Date` instances
 * suitable for passing to upstream history providers.
 */
export interface TradingSession {
  start: Date;
  end: Date;
  /** ISO date (YYYY-MM-DD) of the session in America/New_York. */
  isoDate: string;
}

/**
 * Returns the most recent NYSE regular session window relative to `now`.
 *
 * Rules:
 *   - If `now` is during today's regular session (09:30–16:00 ET on a
 *     trading day), the window is [today 09:30 ET, now].
 *   - Otherwise, the window is the full session of the most recent
 *     completed trading day: [date 09:30 ET, date 16:00 ET]. Weekends
 *     and NYSE holidays are skipped backward.
 *
 * The function is deterministic in `now` — passing the same Date returns
 * the same window. This makes the 1D price chart show data even on
 * weekends, holidays, and overnight/pre-market hours by always falling
 * back to the previous full session.
 *
 * Half-day early closes (e.g. day-after-Thanksgiving) are not modeled —
 * the function still returns 16:00 ET as the end of those sessions. The
 * provider only uses the window to bound a request; extra "empty"
 * minutes don't pollute the result.
 */
export function mostRecentTradingSession(now: Date = new Date()): TradingSession {
  const nowParts = nyParts(now);
  const minutes = nowParts.hour * 60 + nowParts.minute;
  const isTradingToday = isTradingDay(nowParts);

  // Live in-progress session.
  if (isTradingToday && minutes >= 9 * 60 + 30 && minutes < 16 * 60) {
    return {
      start: nyDateAt(nowParts, 9, 30),
      end: now,
      isoDate: isoDate(nowParts),
    };
  }

  // Walk backward day by day until we hit a trading weekday. Includes today
  // if the regular session has already completed (now ≥ 16:00 ET).
  const startParts = isTradingToday && minutes >= 16 * 60 ? nowParts : previousDayParts(nowParts);
  let cursor = startParts;
  // 14 days is more than enough to cover the longest holiday gap (Christmas
  // through New Year typically spans ~5 calendar days).
  for (let i = 0; i < 14; i += 1) {
    if (isTradingDay(cursor)) {
      return {
        start: nyDateAt(cursor, 9, 30),
        end: nyDateAt(cursor, 16, 0),
        isoDate: isoDate(cursor),
      };
    }
    cursor = previousDayParts(cursor);
  }

  // Unreachable in practice (no NYSE calendar has 14 consecutive non-trading
  // days), but return a sensible last-resort to keep the type safe.
  return {
    start: nyDateAt(startParts, 9, 30),
    end: nyDateAt(startParts, 16, 0),
    isoDate: isoDate(startParts),
  };
}

/**
 * Returns the most recent NYSE regular session that has fully closed. Same as
 * {@link mostRecentTradingSession} except that during a live session it
 * returns the previous trading day instead of the partial one in progress.
 */
export function lastCompletedTradingSession(now: Date = new Date()): TradingSession {
  const recent = mostRecentTradingSession(now);
  if (!isRegularSessionOpen(now)) return recent;
  return mostRecentTradingSession(new Date(recent.start.getTime() - 1));
}

/** True while `now` falls inside a regular NYSE session (09:30–16:00 ET on a trading day). */
export function isRegularSessionOpen(now: Date = new Date()): boolean {
  const p = nyParts(now);
  const minutes = p.hour * 60 + p.minute;
  return isTradingDay(p) && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

/**
 * When US exchanges began 23/5 trading: Sunday 2026-12-06 21:00 ET. Before this
 * instant there was no night session, so earlier dates keep their old meaning
 * and a build deployed ahead of the launch does not announce one early.
 */
export const NIGHT_SESSION_LAUNCH = new Date('2026-12-07T02:00:00Z');

/** A session the schedule considers tradable, and the instant it began. */
export interface OpenSessionWindow {
  state: 'OVERNIGHT' | 'PRE' | 'REGULAR' | 'POST';
  start: Date;
}

/** Where `now` falls in the 23/5 week. See {@link sessionWindowAt}. */
export type SessionWindow = OpenSessionWindow | { state: 'CLOSED' };

/**
 * The session `now` falls in under the 23/5 schedule (ET): night 21:00–04:00,
 * pre-market 04:00–09:30, regular 09:30–16:00, after-hours 16:00–20:00, closed
 * for the 20:00–21:00 pause, weekends and NYSE holidays. A night session
 * belongs to the day it leads into, so it only runs when that day is a trading
 * day: Sunday evening opens the week, Friday evening does not.
 *
 * Half-day early closes are not modeled, as elsewhere in this module.
 */
export function sessionWindowAt(now: Date = new Date()): SessionWindow {
  const today = nyParts(now);
  const minutes = today.hour * 60 + today.minute;
  const nightsRun = now.getTime() >= NIGHT_SESSION_LAUNCH.getTime();

  if (minutes >= 21 * 60) {
    return nightsRun && isTradingDay(nextDayParts(today))
      ? { state: 'OVERNIGHT', start: nyDateAt(today, 21, 0) }
      : { state: 'CLOSED' };
  }
  if (!isTradingDay(today)) return { state: 'CLOSED' };
  if (minutes < 4 * 60) {
    return nightsRun
      ? { state: 'OVERNIGHT', start: nyDateAt(previousDayParts(today), 21, 0) }
      : { state: 'CLOSED' };
  }
  if (minutes < 9 * 60 + 30) return { state: 'PRE', start: nyDateAt(today, 4, 0) };
  if (minutes < 16 * 60) return { state: 'REGULAR', start: nyDateAt(today, 9, 30) };
  if (minutes < 20 * 60) return { state: 'POST', start: nyDateAt(today, 16, 0) };
  return { state: 'CLOSED' };
}

/** Which sessions beyond the regular one count as open for trading. */
export interface SessionPolicy {
  /** Pre-market and after-hours (`MARKET_HOURS_INCLUDE_EXTENDED`). */
  includeExtended: boolean;
  /** The night session (`MARKET_HOURS_INCLUDE_OVERNIGHT`); ignored unless `includeExtended`. */
  includeOvernight: boolean;
}

/**
 * The window a one-day chart covers under `policy`: the most recent trading
 * day, up to `now` while it is in progress. Regular-only, that is
 * {@link mostRecentTradingSession}. With extended hours it is 04:00–20:00 ET,
 * and with the night session it starts at 21:00 ET the evening before and
 * rolls to the next day when that day's night session opens.
 */
export function tradingDayWindow(now: Date, policy: SessionPolicy): TradingSession {
  if (!policy.includeExtended) return mostRecentTradingSession(now);

  const today = nyParts(now);
  const minutes = today.hour * 60 + today.minute;
  const withNight = policy.includeOvernight;
  const dayStart = (day: NyParts): Date => {
    const night = nyDateAt(previousDayParts(day), 21, 0);
    return withNight && night.getTime() >= NIGHT_SESSION_LAUNCH.getTime()
      ? night
      : nyDateAt(day, 4, 0);
  };

  if (withNight && sessionWindowAt(now).state === 'OVERNIGHT' && minutes >= 21 * 60) {
    const tomorrow = nextDayParts(today);
    return { start: dayStart(tomorrow), end: now, isoDate: isoDate(tomorrow) };
  }

  const inProgress = isTradingDay(today) && minutes >= (withNight ? 0 : 4 * 60);
  let day = today;
  if (!inProgress) {
    // 14 days covers the longest NYSE holiday gap, as in `mostRecentTradingSession`.
    day = previousDayParts(today);
    for (let i = 0; i < 14 && !isTradingDay(day); i += 1) day = previousDayParts(day);
  }
  const close = nyDateAt(day, 20, 0);
  return {
    start: dayStart(day),
    end: inProgress && now.getTime() < close.getTime() ? now : close,
    isoDate: isoDate(day),
  };
}

interface NyParts {
  year: number;
  /** 1-indexed month, matching humans (and the `Date` constructor wants 0-indexed). */
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
}

function nyParts(d: Date): NyParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hour12: false,
  });
  const map = new Map<string, string>();
  for (const p of fmt.formatToParts(d)) map.set(p.type, p.value);
  const rawHour = parseInt(map.get('hour') ?? '0', 10);
  return {
    year: parseInt(map.get('year') ?? '1970', 10),
    month: parseInt(map.get('month') ?? '1', 10),
    day: parseInt(map.get('day') ?? '1', 10),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: parseInt(map.get('minute') ?? '0', 10),
    weekday: map.get('weekday') ?? '',
  };
}

function isTradingDay(p: NyParts): boolean {
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  // nyse-holidays compares via toDateString() in the local zone — build
  // a Date from the same calendar components so the comparison collides
  // regardless of where the server runs.
  return !isHoliday(new Date(p.year, p.month - 1, p.day));
}

/** Options for {@link nextSessionClose}. */
export interface SessionCloseOptions {
  /**
   * Treat the pre/post-market windows as tradable, so the session ends at the
   * 20:00 ET post-market boundary rather than the 16:00 ET regular close.
   * Mirrors `MARKET_HOURS_INCLUDE_EXTENDED`.
   */
  includeExtended?: boolean;
}

/**
 * Returns the instant the current or next NYSE session closes, as a UTC `Date`.
 *
 * If `now` falls on a trading day before that day's close, returns today's
 * close; otherwise walks forward past weekends and NYSE holidays to the next
 * trading day. Used to give day-TIF orders an `expiresAt` so they can actually
 * be reclaimed — the counterpart to {@link mostRecentTradingSession}, which
 * only ever looks backward.
 *
 * Half-day early closes are not modeled, matching
 * {@link mostRecentTradingSession}: an order placed the day after Thanksgiving
 * expires ~3h later than the real close. Still bounded, which is what matters.
 */
export function nextSessionClose(now: Date = new Date(), options: SessionCloseOptions = {}): Date {
  const closeHour = options.includeExtended ? 20 : 16;
  const today = nyParts(now);
  if (isTradingDay(today)) {
    const close = nyDateAt(today, closeHour, 0);
    if (close.getTime() > now.getTime()) return close;
  }

  // 14 days covers the longest NYSE holiday gap, same bound as
  // `mostRecentTradingSession` uses walking the other way.
  let cursor = nextDayParts(today);
  for (let i = 0; i < 14; i += 1) {
    if (isTradingDay(cursor)) return nyDateAt(cursor, closeHour, 0);
    cursor = nextDayParts(cursor);
  }
  return nyDateAt(cursor, closeHour, 0);
}

function previousDayParts(p: NyParts): NyParts {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day) - 86_400_000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: 0,
    minute: 0,
    weekday: SHORT_WEEKDAYS[d.getUTCDay()] ?? '',
  };
}

function nextDayParts(p: NyParts): NyParts {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day) + 86_400_000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: 0,
    minute: 0,
    weekday: SHORT_WEEKDAYS[d.getUTCDay()] ?? '',
  };
}

const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/**
 * Builds a UTC `Date` representing `hour:minute` ET on the calendar day
 * described by `p`. Uses the IANA tz database to find the correct UTC
 * offset for that date (handles DST cleanly).
 */
function nyDateAt(p: NyParts, hour: number, minute: number): Date {
  // Start with a naive UTC instant for the wall-clock time, then correct
  // by ET's offset on that date.
  const naiveUtc = Date.UTC(p.year, p.month - 1, p.day, hour, minute);
  const offsetMs = etOffsetMs(new Date(naiveUtc));
  return new Date(naiveUtc - offsetMs);
}

/**
 * Returns the offset of America/New_York from UTC, in milliseconds, on
 * the given instant. Negative for EST (-5h), -4h for EDT.
 */
function etOffsetMs(instant: Date): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false,
  });
  const map = new Map<string, string>();
  for (const p of fmt.formatToParts(instant)) map.set(p.type, p.value);
  const y = parseInt(map.get('year') ?? '1970', 10);
  const mo = parseInt(map.get('month') ?? '1', 10);
  const d = parseInt(map.get('day') ?? '1', 10);
  let h = parseInt(map.get('hour') ?? '0', 10);
  if (h === 24) h = 0;
  const mi = parseInt(map.get('minute') ?? '0', 10);
  const s = parseInt(map.get('second') ?? '0', 10);
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  return asUtc - instant.getTime();
}

function isoDate(p: NyParts): string {
  const mm = String(p.month).padStart(2, '0');
  const dd = String(p.day).padStart(2, '0');
  return `${p.year}-${mm}-${dd}`;
}
