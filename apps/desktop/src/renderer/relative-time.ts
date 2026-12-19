import { locale, t } from './i18n.js';

const relative = new Intl.RelativeTimeFormat('en-US', { style: 'short' });

export function relativeTime(value: string, now = Date.now()): string {
  const then = new Date(value).getTime();
  if (!Number.isFinite(then)) return '—';
  const format = (count: number, unit: Intl.RelativeTimeFormatUnit, zh: string) =>
    locale() === 'en-US' ? relative.format(-count, unit) : `${count} ${zh}前`;
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return t('刚刚');
  if (minutes < 60) return format(minutes, 'minute', '分钟');
  const hours = Math.round(minutes / 60);
  if (hours < 24) return format(hours, 'hour', '小时');
  const days = Math.round(hours / 24);
  if (days < 7) return format(days, 'day', '天');
  const weeks = Math.round(days / 7);
  if (weeks < 5) return format(weeks, 'week', '周');
  const months = Math.round(days / 30);
  if (months < 12) return format(months, 'month', '个月');
  return format(Math.round(days / 365), 'year', '年');
}
