import { describe, expect, it } from 'vitest';
import { scheduleRowTiming } from '../apps/desktop/src/renderer/features/scheduled/scheduled-presentation.js';

const today = new Date('2026-12-03T09:00:00Z');
const paused = {
  state: 'PAUSED' as const,
  nextAt: null,
  lastRunAt: null,
  timeZone: 'Asia/Shanghai',
};

describe('scheduled sidebar timing', () => {
  it('shows all configured weekdays even when the most recent run was at a different time', () => {
    expect(
      scheduleRowTiming(
        {
          ...paused,
          lastRunAt: '2026-10-12T02:00:00Z',
          recurrence: {
            kind: 'custom',
            unit: 'week',
            every: 1,
            weekdays: [5, 1, 3],
            time: '18:15',
          },
        },
        today,
        paused.timeZone,
      ),
    ).toBe('每周一、三、五 18:15');
  });

  it('keeps the year and date of an inactive one-time appointment', () => {
    expect(
      scheduleRowTiming(
        {
          ...paused,
          recurrence: { kind: 'once', at: '2028-02-13T06:30:00Z' },
        },
        today,
        paused.timeZone,
      ),
    ).toBe('2028年2月13日 14:30');
  });

  it.each([
    ['2026-03-08T04:45:00Z', '2026-03-08T13:30:00Z'],
    ['2026-11-01T04:15:00Z', '2026-11-02T14:30:00Z'],
  ])('uses the next local calendar day through daylight-saving changes on %s', (now, nextAt) => {
    const timeZone = 'America/New_York';
    expect(
      scheduleRowTiming(
        {
          ...paused,
          state: 'ACTIVE',
          timeZone,
          nextAt,
          recurrence: { kind: 'daily', time: '09:30' },
        },
        new Date(now),
        timeZone,
      ),
    ).toBe('明天 09:30 · 每天');
  });

  it('identifies a foreign schedule zone without changing its configured wall clock', () => {
    expect(
      scheduleRowTiming(
        {
          ...paused,
          timeZone: 'America/New_York',
          recurrence: { kind: 'weekly', weekdays: [2], time: '10:00' },
        },
        today,
        paused.timeZone,
      ),
    ).toMatch(/^每周二 10:00 · .+$/);
  });

  it('keeps intervals independent of zone and distinguishes the last run from the rule', () => {
    const interval = { kind: 'interval' as const, everyMinutes: 45 };
    const lastRunAt = '2026-12-03T02:30:00Z';
    expect(scheduleRowTiming({ ...paused, lastRunAt, recurrence: interval }, today, 'UTC')).toBe(
      '每45分钟',
    );
    expect(
      scheduleRowTiming(
        { ...paused, state: 'COMPLETED', lastRunAt, recurrence: interval },
        today,
        paused.timeZone,
      ),
    ).toBe('最近运行 今天 10:30');
  });
});
