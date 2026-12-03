import { describe, expect, it } from 'vitest';
import {
  advancePast,
  firstOccurrenceAfter,
  graceMs,
  instantOfLocal,
  localParts,
  nextAfter,
} from '../packages/kernel/src/recurrence.js';
import type { ScheduledRecurrence } from '../packages/contracts/src/scheduled-task.js';

const SHANGHAI = 'Asia/Shanghai';
const NEW_YORK = 'America/New_York';
const daily = (time: string): ScheduledRecurrence => ({ kind: 'daily', time });

describe('scheduled recurrence', () => {
  it('finds the next local wall-clock occurrence', () => {
    const at = nextAfter(daily('09:00'), SHANGHAI, Date.parse('2026-11-08T00:00:00Z'));
    expect(new Date(at!).toISOString()).toBe('2026-11-08T01:00:00.000Z');
  });

  it('moves to tomorrow when the time already passed', () => {
    const at = nextAfter(daily('09:00'), SHANGHAI, Date.parse('2026-11-08T01:00:00Z'));
    expect(new Date(at!).toISOString()).toBe('2026-11-09T01:00:00.000Z');
  });

  it('keeps the local hour across a daylight-saving change', () => {
    const rule: ScheduledRecurrence = {
      kind: 'weekly',
      time: '09:00',
      weekdays: [7],
    };
    // Sunday 2026-03-01 09:00 is still EST (14:00Z); the next Sunday is EDT
    // (13:00Z). The wall clock must stay 09:00 across the change, so the UTC
    // instant moves by an hour while the local hour does not.
    const before = nextAfter(rule, NEW_YORK, Date.parse('2026-02-28T15:00:00Z'));
    expect(new Date(before!).toISOString()).toBe('2026-03-01T14:00:00.000Z');
    expect(localParts(before!, NEW_YORK)).toMatchObject({ hour: 9, minute: 0 });
    const after = nextAfter(rule, NEW_YORK, Date.parse('2026-03-01T14:00:00Z'));
    expect(new Date(after!).toISOString()).toBe('2026-03-08T13:00:00.000Z');
    const wall = localParts(after!, NEW_YORK);
    expect(wall.hour).toBe(9);
    expect(wall.minute).toBe(0);
  });

  it('skips a local time that does not exist', () => {
    const at = nextAfter(daily('02:30'), NEW_YORK, Date.parse('2026-03-07T07:30:00Z'));
    const wall = localParts(at!, NEW_YORK);
    expect(wall.day).toBe(9);
    expect(wall.hour).toBe(2);
    expect(new Date(at!).toISOString()).toBe('2026-03-09T06:30:00.000Z');
  });

  it('picks the earlier instant for a repeated local time', () => {
    const at = nextAfter(daily('01:30'), NEW_YORK, Date.parse('2026-10-31T12:00:00Z'));
    expect(new Date(at!).toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });

  it('supports every N weeks anchored on the creation week', () => {
    const rule: ScheduledRecurrence = {
      kind: 'custom',
      unit: 'week',
      every: 3,
      time: '09:00',
      weekdays: [1],
      anchorDate: '2026-11-02',
    };
    const at = nextAfter(rule, SHANGHAI, Date.parse('2026-11-02T02:00:00Z'));
    expect(new Date(at!).toISOString()).toBe('2026-11-23T01:00:00.000Z');
  });

  it('supports every N days, months, years and hours', () => {
    const everyTwoDays: ScheduledRecurrence = {
      kind: 'custom',
      unit: 'day',
      every: 2,
      time: '09:00',
      anchorDate: '2026-11-08',
    };
    expect(
      new Date(
        nextAfter(everyTwoDays, SHANGHAI, Date.parse('2026-11-08T02:00:00Z'))!,
      ).toISOString(),
    ).toBe('2026-11-10T01:00:00.000Z');
    const everyTwoMonths: ScheduledRecurrence = {
      kind: 'custom',
      unit: 'month',
      every: 2,
      time: '09:00',
      dayOfMonth: 15,
      anchorDate: '2026-11-08',
    };
    expect(
      new Date(
        nextAfter(everyTwoMonths, SHANGHAI, Date.parse('2026-11-08T02:00:00Z'))!,
      ).toISOString(),
    ).toBe('2026-11-15T01:00:00.000Z');
    const yearly: ScheduledRecurrence = {
      kind: 'custom',
      unit: 'year',
      every: 1,
      time: '09:00',
      monthOfYear: 11,
      dayOfMonth: 20,
      anchorDate: '2026-11-08',
    };
    expect(
      new Date(nextAfter(yearly, SHANGHAI, Date.parse('2026-11-08T02:00:00Z'))!).toISOString(),
    ).toBe('2026-11-20T01:00:00.000Z');
    const everyFourHours: ScheduledRecurrence = {
      kind: 'custom',
      unit: 'hour',
      every: 4,
      minute: 0,
      anchorAt: '2026-11-08T05:00:00.000Z',
    };
    expect(
      new Date(
        nextAfter(everyFourHours, SHANGHAI, Date.parse('2026-11-08T05:10:00Z'))!,
      ).toISOString(),
    ).toBe('2026-11-08T09:00:00.000Z');
  });

  it('runs on weekdays only', () => {
    const rule: ScheduledRecurrence = { kind: 'weekdays', time: '09:00' };
    const friday = Date.parse('2026-11-13T02:00:00Z');
    const at = nextAfter(rule, SHANGHAI, friday);
    expect(new Date(at!).toISOString()).toBe('2026-11-16T01:00:00.000Z');
  });

  it('clamps a monthly day to the end of a short month', () => {
    const rule: ScheduledRecurrence = {
      kind: 'monthly',
      time: '09:00',
      dayOfMonth: 31,
    };
    const at = nextAfter(rule, SHANGHAI, Date.parse('2026-01-31T02:00:00Z'));
    expect(new Date(at!).toISOString()).toBe('2026-02-28T01:00:00.000Z');
  });

  it('coalesces skipped occurrences and lands in the future', () => {
    const rule = daily('09:00');
    const pending = Date.parse('2026-11-01T01:00:00Z');
    const next = advancePast(rule, SHANGHAI, pending, Date.parse('2026-11-05T12:00:00Z'));
    expect(new Date(next!).toISOString()).toBe('2026-11-06T01:00:00.000Z');
  });

  it('rejects a one-shot rule in the past', () => {
    expect(() =>
      firstOccurrenceAfter(
        { kind: 'once', at: '2026-01-01T00:00:00.000Z' },
        SHANGHAI,
        Date.parse('2026-11-01T00:00:00Z'),
      ),
    ).toThrowError(/future/);
  });

  it('rejects abbreviations as time zones', () => {
    expect(() => nextAfter(daily('09:00'), 'CST', Date.now())).toThrow();
  });

  it('derives a bounded grace window', () => {
    expect(graceMs(daily('09:00'))).toBe(2 * 60 * 60 * 1000);
    expect(graceMs({ kind: 'interval', everyMinutes: 10 })).toBe(5 * 60 * 1000);
  });

  it('resolves a local instant round trip', () => {
    const instant = instantOfLocal(2026, 11, 8, 9, 0, SHANGHAI);
    expect(instant).not.toBeNull();
    const wall = localParts(instant!, SHANGHAI);
    expect(wall).toMatchObject({
      year: 2026,
      month: 11,
      day: 8,
      hour: 9,
      minute: 0,
    });
  });
});
