export function relativeTime(value: string, now = Date.now()): string {
  const then = new Date(value).getTime();
  if (!Number.isFinite(then)) return '—';
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} 天前`;
  const weeks = Math.round(days / 7);
  if (weeks < 5) return `${weeks} 周前`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.round(days / 365)} 年前`;
}
