import type {
  ScheduledRecurrence,
  ScheduledTaskView,
} from '../../../../../../packages/contracts/src/scheduled-task.js';

export type Group = 'running' | 'paused' | 'done';

export const statusLabels: Record<Group, string> = {
  running: '已开启',
  paused: '已暂停',
  done: '已完成',
};

export const icons = {
  filter: 'M4 7h16M7 12h10M10 17h4',
  search: 'M15.5 15.5 21 21M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
  plus: 'M12 5v14M5 12h14',
  chevron: 'm9 5 7 7-7 7',
  pause: 'M9 5v14M15 5v14',
  play: 'm7 4 13 8-13 8Z',
  edit: 'M4 20h4L20 8l-4-4L4 16Zm10-14 4 4',
  share: 'M12 16V4m-4 4 4-4 4 4M5 15v4a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
  history: 'M3 11a9 9 0 1 1 2.5 7M3 5v6h6m3-4v5l3 2',
};

export function Glyph({ path, size = 16 }: { path: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

export const systemTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
};

const formats = new Map<string, Intl.DateTimeFormat>();
function localParts(instant: Date, timeZone: string) {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longGeneric',
    });
    formats.set(timeZone, format);
  }
  return Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, value]));
}

function calendarLabel(instant: string, timeZone: string, now: Date) {
  const target = localParts(new Date(instant), timeZone);
  const today = localParts(now, timeZone);
  const dayNumber = (parts: typeof target) =>
    Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  // Compare calendar dates in the task's zone, including 23- and 25-hour days.
  const dayDifference = (dayNumber(target) - dayNumber(today)) / 86_400_000;
  let date =
    (target.year === today.year ? '' : target.year + '年') +
    target.month +
    '月' +
    target.day +
    '日';
  if (dayDifference === 0) date = '今天';
  if (dayDifference === 1) date = '明天';
  return date + ' ' + target.hour + ':' + target.minute;
}

function weeklyLabel(weekdays: number[] = [], every = 1) {
  const days = [...weekdays]
    .sort((a, b) => a - b)
    .map((day) => '一二三四五六日'[day - 1])
    .join('、');
  if (every === 1) return '每周' + days;
  return '每' + every + '周' + (days ? '的周' + days : '');
}

function cadenceLabel(rule: ScheduledRecurrence): string {
  switch (rule.kind) {
    case 'once':
      return '';
    case 'interval':
      return '每' + rule.everyMinutes + '分钟';
    case 'daily':
      return '每天';
    case 'weekdays':
      return '工作日';
    case 'weekly':
      return weeklyLabel(rule.weekdays);
    case 'monthly':
      return '每月' + rule.dayOfMonth + '日';
    case 'custom': {
      const count = rule.every === 1 ? '' : rule.every;
      const date = rule.dayOfMonth ? rule.dayOfMonth + '日' : '';
      switch (rule.unit) {
        case 'hour':
          return '每' + count + '小时' + (rule.minute ? '第' + rule.minute + '分' : '整点');
        case 'day':
          return '每' + count + '天';
        case 'week':
          return weeklyLabel(rule.weekdays, rule.every);
        case 'month':
          return (count ? '每' + count + '个月' : '每月') + date;
        case 'year':
          return '每' + count + '年' + (rule.monthOfYear ? rule.monthOfYear + '月' : '') + date;
      }
    }
  }
}

type RowTiming = Pick<
  ScheduledTaskView,
  'state' | 'nextAt' | 'lastRunAt' | 'recurrence' | 'timeZone'
>;

export function scheduleRowTiming(
  task: RowTiming,
  now = new Date(),
  viewerZone = systemTimeZone(),
) {
  const { recurrence, timeZone } = task;
  const cadence = cadenceLabel(recurrence);
  let text: string;
  if (task.state === 'ACTIVE' && task.nextAt) {
    text = [calendarLabel(task.nextAt, timeZone, now), cadence].filter(Boolean).join(' · ');
  } else if (task.state === 'COMPLETED' && task.lastRunAt) {
    text = '最近运行 ' + calendarLabel(task.lastRunAt, timeZone, now);
  } else if (recurrence.kind === 'once') {
    text = calendarLabel(recurrence.at, timeZone, now);
  } else if (recurrence.kind === 'interval') {
    return cadence;
  } else {
    text = [cadence, 'time' in recurrence && recurrence.time].filter(Boolean).join(' ');
  }
  if (timeZone === viewerZone) return text;
  return text + ' · ' + localParts(now, timeZone).timeZoneName;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
