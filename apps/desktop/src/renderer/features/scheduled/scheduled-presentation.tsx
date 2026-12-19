import { locale, t } from '../../i18n.js';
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
  const key = locale() + '|' + timeZone;
  let format = formats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale(), {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longGeneric',
    });
    formats.set(key, format);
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
  let date = new Intl.DateTimeFormat(locale(), {
    timeZone,
    month: 'short',
    day: 'numeric',
    ...(target.year === today.year ? {} : { year: 'numeric' as const }),
  }).format(new Date(instant));
  if (dayDifference === 0) date = t('今天');
  if (dayDifference === 1) date = t('明天');
  return date + ' ' + target.hour + ':' + target.minute;
}

const shortWeekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const monthName = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });

export function weeklyLabel(weekdays: number[] = [], count = 1) {
  const english = locale() === 'en-US';
  const days = [...weekdays]
    .sort((a, b) => a - b)
    .map((day) => (english ? shortWeekdays[day - 1] : '一二三四五六日'[day - 1]))
    .join(english ? ', ' : '、');
  if (count === 1) return days ? t('每周{days}', { days }) : t('每周');
  return days ? t('每{count}周的周{days}', { count, days }) : t('每{count}周', { count });
}

function monthLabel(count: number, day?: number) {
  if (count === 1) return day ? t('每月{day}日', { day }) : t('每月');
  return day ? t('每{count}个月{day}日', { count, day }) : t('每{count}个月', { count });
}

function yearLabel(count: number, monthOfYear?: number, day?: number) {
  const period = count === 1 ? t('每年') : t('每{count}年', { count });
  if (!monthOfYear) return day ? t('{period}{day}日', { period, day }) : period;
  const month =
    locale() === 'en-US' ? monthName.format(Date.UTC(2024, monthOfYear - 1, 1)) : monthOfYear;
  return day
    ? t('{period}{month}月{day}日', { period, month, day })
    : t('{period}{month}月', { period, month });
}

function cadenceLabel(rule: ScheduledRecurrence): string {
  switch (rule.kind) {
    case 'once':
      return '';
    case 'interval':
      return rule.everyMinutes === 1
        ? t('每分钟')
        : t('每{count}分钟', { count: rule.everyMinutes });
    case 'daily':
      return t('每天');
    case 'weekdays':
      return t('工作日');
    case 'weekly':
      return weeklyLabel(rule.weekdays);
    case 'monthly':
      return monthLabel(1, rule.dayOfMonth);
    case 'custom': {
      const count = rule.every;
      switch (rule.unit) {
        case 'hour': {
          const period = count === 1 ? t('每小时') : t('每{count}小时', { count });
          return rule.minute
            ? t('{period}第{minute}分', { period, minute: rule.minute })
            : t('{period}整点', { period });
        }
        case 'day':
          return count === 1 ? t('每天') : t('每{count}天', { count });
        case 'week':
          return weeklyLabel(rule.weekdays, count);
        case 'month':
          return monthLabel(count, rule.dayOfMonth);
        case 'year':
          return yearLabel(count, rule.monthOfYear, rule.dayOfMonth);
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
    text = t('最近运行 {date}', { date: calendarLabel(task.lastRunAt, timeZone, now) });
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

export function scheduledIssueLabel(code: string | null | undefined, blocked: boolean) {
  switch (code) {
    case 'NEEDS_INPUT':
      return t('需要补充信息');
    case 'WEB_SEARCH_NOT_CONFIGURED':
      return t('需要配置网页搜索');
    case 'WAITING_APPROVAL':
      return t('等待审批');
    case 'SCHEDULED_TIMEOUT':
      return t('运行超时');
    case 'LOCKED_MODEL_UNAVAILABLE':
    case 'RESOURCE_REVOKED':
    case 'RESOURCE_POOL_EMPTY':
    case 'ROLE_POOL_UNAVAILABLE':
      return t('任务模型不可用');
    case 'PROJECT_VERSION_CONFLICT':
    case 'PROJECT_NOT_FOUND':
      return t('项目已变更');
    default:
      return blocked ? t('等待处理') : t('运行失败');
  }
}
