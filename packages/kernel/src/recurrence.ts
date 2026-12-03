import { HoraeError } from '../../contracts/src/index.js';
import type { ScheduledRecurrence } from '../../contracts/src/scheduled-task.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_GRACE = 2 * HOUR;
const MIN_GRACE = 2 * MINUTE;

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let cached = FORMATTERS.get(timeZone);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    FORMATTERS.set(timeZone, cached);
  }
  return cached;
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Throws INVALID_TIME_ZONE for abbreviations and unknown IANA names. */
export function assertTimeZone(timeZone: string): void {
  if (timeZone !== 'UTC' && !timeZone.includes('/'))
    throw new HoraeError('INVALID_TIME_ZONE', 'Expected an IANA time zone, not an abbreviation');
  try {
    formatter(timeZone);
  } catch {
    throw new HoraeError('INVALID_TIME_ZONE', 'Expected an IANA time zone');
  }
}

export function localParts(instantMs: number, timeZone: string): LocalParts {
  const parts = formatter(timeZone).formatToParts(new Date(instantMs));
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour') % 24,
    minute: read('minute'),
    second: read('second'),
  };
}

function offsetMs(instantMs: number, timeZone: string): number {
  const wall = localParts(instantMs, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return asUtc - Math.floor(instantMs / 1_000) * 1_000;
}

/**
 * Resolves a local wall-clock time to an instant. A gap (spring forward) returns
 * null; an overlap (fall back) picks the earlier instant, matching the schedule
 * contract used by the reference harnesses.
 */
export function instantOfLocal(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let probe = naive - offsetMs(naive, timeZone);
  probe = naive - offsetMs(probe, timeZone);
  const matches: number[] = [];
  for (const delta of [0, HOUR, -HOUR, HOUR / 2, -HOUR / 2]) {
    const candidate = probe + delta;
    const wall = localParts(candidate, timeZone);
    if (
      wall.year === year &&
      wall.month === month &&
      wall.day === day &&
      wall.hour === hour &&
      wall.minute === minute
    )
      matches.push(candidate);
  }
  if (!matches.length) return null;
  return Math.min(...matches);
}

function isoDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** ISO weekday: Monday = 1 ... Sunday = 7. */
function isoWeekday(year: number, month: number, day: number): number {
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

function addLocalDays(year: number, month: number, day: number, delta: number) {
  const shifted = new Date(Date.UTC(year, month - 1, day) + delta * DAY);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function dateParts(iso: string): { year: number; month: number; day: number } {
  const [year, month, day] = iso.split('-').map(Number) as [number, number, number];
  return { year, month, day };
}

/** ISO week start, expressed as a local civil date. */
function mondayOf(year: number, month: number, day: number) {
  return addLocalDays(year, month, day, -(isoWeekday(year, month, day) - 1));
}

export function localDateString(instantMs: number, timeZone: string): string {
  const wall = localParts(instantMs, timeZone);
  const pad = (value: number) => String(value).padStart(2, '0');
  return wall.year + '-' + pad(wall.month) + '-' + pad(wall.day);
}

function addLocalMonths(year: number, month: number, delta: number) {
  const shifted = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1 };
}

function clockOf(recurrence: ScheduledRecurrence): { hour: number; minute: number } {
  switch (recurrence.kind) {
    case 'daily':
    case 'weekdays':
    case 'weekly':
    case 'monthly': {
      const [hour, minute] = recurrence.time.split(':').map(Number) as [number, number];
      return { hour, minute };
    }
    case 'custom': {
      if (recurrence.time === undefined) return { hour: 0, minute: 0 };
      const [hour, minute] = recurrence.time.split(':').map(Number) as [number, number];
      return { hour, minute };
    }
    default:
      return { hour: 0, minute: 0 };
  }
}

function instantOn(
  recurrence: ScheduledRecurrence,
  timeZone: string,
  year: number,
  month: number,
  day: number,
): number | null {
  const { hour, minute } = clockOf(recurrence);
  return instantOfLocal(year, month, day, hour, minute, timeZone);
}

const CUSTOM_MAX_EVERY: Record<'hour' | 'day' | 'week' | 'month' | 'year', number> = {
  hour: 23,
  day: 30,
  week: 12,
  month: 12,
  year: 10,
};

export function validateRecurrence(recurrence: ScheduledRecurrence): void {
  if (recurrence.kind !== 'custom') return;
  if (recurrence.unit === 'hour') {
    if (recurrence.minute === undefined)
      throw new HoraeError('INVALID_RULE', 'An hourly custom rule needs a minute');
    if (recurrence.anchorAt === undefined)
      throw new HoraeError('INVALID_RULE', 'An hourly custom rule needs an anchor instant');
  } else if (recurrence.time === undefined) {
    throw new HoraeError('INVALID_RULE', 'A recurring custom rule needs a start time');
  }
  if (recurrence.unit === 'week' && !recurrence.weekdays?.length)
    throw new HoraeError('INVALID_RULE', 'A weekly custom rule needs at least one weekday');
  if (
    (recurrence.unit === 'month' || recurrence.unit === 'year') &&
    recurrence.dayOfMonth === undefined
  )
    throw new HoraeError('INVALID_RULE', 'A monthly or yearly custom rule needs a day');
  if (recurrence.unit === 'year' && recurrence.monthOfYear === undefined)
    throw new HoraeError('INVALID_RULE', 'A yearly custom rule needs a month');
  if (recurrence.every > CUSTOM_MAX_EVERY[recurrence.unit])
    throw new HoraeError('INVALID_RULE', 'The custom interval exceeds its unit limit');
}

function customNext(
  recurrence: Extract<ScheduledRecurrence, { kind: 'custom' }>,
  timeZone: string,
  afterMs: number,
): number | null {
  validateRecurrence(recurrence);
  const wallNow = localParts(afterMs, timeZone);
  const anchor = recurrence.anchorDate
    ? dateParts(recurrence.anchorDate)
    : { year: wallNow.year, month: wallNow.month, day: wallNow.day };
  switch (recurrence.unit) {
    case 'hour': {
      const anchorAt = Date.parse(recurrence.anchorAt!);
      const baseHour = localParts(anchorAt, timeZone).hour;
      const targetMinute = recurrence.minute ?? 0;
      const wall = localParts(afterMs, timeZone);
      for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
        const date = addLocalDays(wall.year, wall.month, wall.day, dayOffset);
        for (let candidate = 0; candidate < 24; candidate++) {
          const delta = (candidate - baseHour + 24) % 24;
          if (delta % recurrence.every !== 0) continue;
          const at = instantOfLocal(
            date.year,
            date.month,
            date.day,
            candidate,
            targetMinute,
            timeZone,
          );
          if (at !== null && at > afterMs) return at;
        }
      }
      return null;
    }
    case 'day': {
      const elapsed = Math.round(
        (Date.UTC(wallNow.year, wallNow.month - 1, wallNow.day) -
          Date.UTC(anchor.year, anchor.month - 1, anchor.day)) /
          DAY,
      );
      let step = Math.max(0, Math.floor(elapsed / recurrence.every) - 1);
      for (let index = 0; index < 8; index++, step++) {
        const date = addLocalDays(anchor.year, anchor.month, anchor.day, step * recurrence.every);
        const at = instantOn(recurrence, timeZone, date.year, date.month, date.day);
        if (at !== null && at > afterMs) return at;
      }
      return null;
    }
    case 'week': {
      const weekdays = [...(recurrence.weekdays ?? [])].sort((a, b) => a - b);
      // The interval is anchored on the first selected weekday on/after the
      // start date, so creating a rule on a Sunday still fires the next day.
      let firstDate = { year: anchor.year, month: anchor.month, day: anchor.day };
      for (let offset = 0; offset <= 7; offset++) {
        const date = addLocalDays(anchor.year, anchor.month, anchor.day, offset);
        if (weekdays.includes(isoWeekday(date.year, date.month, date.day))) {
          firstDate = date;
          break;
        }
      }
      const monday = mondayOf(firstDate.year, firstDate.month, firstDate.day);
      for (let week = 0; week <= 520; week++) {
        const start = addLocalDays(
          monday.year,
          monday.month,
          monday.day,
          week * recurrence.every * 7,
        );
        for (const weekday of weekdays) {
          const date = addLocalDays(start.year, start.month, start.day, weekday - 1);
          const at = instantOn(recurrence, timeZone, date.year, date.month, date.day);
          if (at !== null && at > afterMs) return at;
        }
      }
      return null;
    }
    case 'month': {
      const day = recurrence.dayOfMonth ?? 1;
      for (let step = 0; step <= 520; step++) {
        const month = addLocalMonths(anchor.year, anchor.month, step * recurrence.every);
        const date = Math.min(day, isoDaysInMonth(month.year, month.month));
        const at = instantOn(recurrence, timeZone, month.year, month.month, date);
        if (at !== null && at > afterMs) return at;
      }
      return null;
    }
    case 'year': {
      const month = recurrence.monthOfYear ?? anchor.month;
      const day = recurrence.dayOfMonth ?? 1;
      for (let step = 0; step <= 200; step++) {
        const year = anchor.year + step * recurrence.every;
        const date = Math.min(day, isoDaysInMonth(year, month));
        const at = instantOn(recurrence, timeZone, year, month, date);
        if (at !== null && at > afterMs) return at;
      }
      return null;
    }
  }
}

/** First occurrence strictly after the given instant; null when the rule ends. */
export function nextAfter(
  recurrence: ScheduledRecurrence,
  timeZone: string,
  afterMs: number,
): number | null {
  assertTimeZone(timeZone);
  validateRecurrence(recurrence);
  switch (recurrence.kind) {
    case 'once': {
      const at = Date.parse(recurrence.at);
      return at > afterMs ? at : null;
    }
    case 'interval':
      return afterMs + recurrence.everyMinutes * MINUTE;
    case 'daily': {
      const wall = localParts(afterMs, timeZone);
      for (let step = 0; step <= 3; step++) {
        const date = addLocalDays(wall.year, wall.month, wall.day, step);
        const at = instantOn(recurrence, timeZone, date.year, date.month, date.day);
        if (at !== null && at > afterMs) return at;
      }
      return null;
    }
    case 'weekdays': {
      const wall = localParts(afterMs, timeZone);
      for (let step = 0; step <= 10; step++) {
        const date = addLocalDays(wall.year, wall.month, wall.day, step);
        if (isoWeekday(date.year, date.month, date.day) > 5) continue;
        const at = instantOn(recurrence, timeZone, date.year, date.month, date.day);
        if (at !== null && at > afterMs) return at;
      }
      return null;
    }
    case 'weekly': {
      const wall = localParts(afterMs, timeZone);
      for (let step = 0; step <= 14; step++) {
        const date = addLocalDays(wall.year, wall.month, wall.day, step);
        if (!recurrence.weekdays.includes(isoWeekday(date.year, date.month, date.day))) continue;
        const at = instantOn(recurrence, timeZone, date.year, date.month, date.day);
        if (at !== null && at > afterMs) return at;
      }
      return null;
    }
    case 'custom':
      return customNext(recurrence, timeZone, afterMs);
    case 'monthly': {
      const wall = localParts(afterMs, timeZone);
      for (let step = 0; step <= 24; step++) {
        const month = addLocalMonths(wall.year, wall.month, step);
        const day = Math.min(recurrence.dayOfMonth, isoDaysInMonth(month.year, month.month));
        const at = instantOn(recurrence, timeZone, month.year, month.month, day);
        if (at !== null && at > afterMs) return at;
      }
      return null;
    }
  }
}

/** Period used to derive the grace window; null means "no natural period". */
export function periodMs(recurrence: ScheduledRecurrence): number | null {
  switch (recurrence.kind) {
    case 'once':
      return null;
    case 'interval':
      return recurrence.everyMinutes * MINUTE;
    case 'daily':
    case 'weekdays':
      return DAY;
    case 'weekly':
      return 7 * DAY;
    case 'monthly':
      return 30 * DAY;
    case 'custom': {
      const unit =
        recurrence.unit === 'hour'
          ? HOUR
          : recurrence.unit === 'day'
            ? DAY
            : recurrence.unit === 'week'
              ? 7 * DAY
              : recurrence.unit === 'month'
                ? 30 * DAY
                : 365 * DAY;
      return unit * recurrence.every;
    }
  }
}

export function graceMs(recurrence: ScheduledRecurrence, override?: number): number {
  if (override !== undefined) return override;
  const period = periodMs(recurrence);
  if (period === null) return MAX_GRACE;
  return Math.min(MAX_GRACE, Math.max(MIN_GRACE, Math.floor(period / 2)));
}

/**
 * Advances a pending occurrence after a tick. Intermediate occurrences between
 * the fired one and now are coalesced: only the latest is delivered, and the
 * pointer always lands on the first future occurrence.
 */
export function advancePast(
  recurrence: ScheduledRecurrence,
  timeZone: string,
  pendingMs: number,
  nowMs: number,
): number | null {
  if (recurrence.kind === 'once') return null;
  if (recurrence.kind === 'interval') {
    const step = recurrence.everyMinutes * MINUTE;
    if (pendingMs > nowMs) return pendingMs;
    const skipped = Math.floor((nowMs - pendingMs) / step) + 1;
    return pendingMs + skipped * step;
  }
  let cursor = pendingMs;
  for (let step = 0; step < 1_000; step++) {
    const next = nextAfter(recurrence, timeZone, cursor);
    if (next === null) return null;
    if (next > nowMs) return next;
    cursor = next;
  }
  throw new HoraeError('SCHEDULE_RULE_EXHAUSTED', 'Rule produced no future occurrence');
}

/** Next occurrence strictly after now, used when creating, resuming or editing. */
export function firstOccurrenceAfter(
  recurrence: ScheduledRecurrence,
  timeZone: string,
  nowMs: number,
): number | null {
  if (recurrence.kind === 'once') {
    const at = Date.parse(recurrence.at);
    if (!(at > nowMs))
      throw new HoraeError('RULE_NOT_FUTURE', 'A one-shot schedule must be in the future');
    return at;
  }
  return nextAfter(recurrence, timeZone, nowMs);
}
