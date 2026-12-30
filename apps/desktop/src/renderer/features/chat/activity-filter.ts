import {
  ACTIVITY_LIMITS,
  type ListActivityView,
} from '../../../../../../packages/contracts/src/activity.js';
import { t } from '../../i18n.js';
import {
  activityDisplayState,
  activityReason,
  activityStatusLabel,
  toolLabel,
  type withApprovalStatus,
} from './activity-format.js';

type Entries = ReturnType<typeof withApprovalStatus>;
type Entry = Entries[number];

function statusOf(entry: Entry) {
  return activityDisplayState(entry) ?? entry.status;
}

export type ActivityFilter = ReturnType<typeof statusOf> | '';

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replaceAll('\\', '/');
}

function matches(entry: Entry, query: string) {
  return (
    [entry.target, entry.tool, toolLabel(entry.tool), activityReason(entry)].some(
      (label) => label && normalize(label).includes(query),
    ) || entry.files.some(({ path }) => normalize(path).includes(query))
  );
}

function label(value: Exclude<ActivityFilter, ''>) {
  switch (value) {
    case 'WAITING_APPROVAL':
    case 'QUEUED':
    case 'RECOVERY_REQUIRED':
    case 'DISPATCHED':
      return activityStatusLabel('RUNNING', value);
    default:
      return activityStatusLabel(value);
  }
}

const statuses = [
  'WAITING_APPROVAL',
  'RECOVERY_REQUIRED',
  'DISPATCHED',
  'QUEUED',
  'RUNNING',
  'FAILED',
  'DENIED',
  'UNCONFIRMED',
  'STALE',
  'CANCELLED',
  'OK',
] as const;

// Counts belong to the loaded window, not to the task-wide activity totals.
// Keep the selected option if its last entry settles during a refresh.
export function filterActivities(entries: Entries, query: string, status: ActivityFilter) {
  const term = normalize(query.trim());
  const counts = new Map<ActivityFilter, number>();
  const rows = entries.filter((entry) => {
    const key = statusOf(entry);
    const found = !term || matches(entry, term);
    counts.set(key, (counts.get(key) ?? 0) + Number(found));
    return found && (!status || status === key);
  });
  const options = statuses
    .filter((key) => counts.has(key) || status === key)
    .map((key) => ({
      key,
      label: label(key),
      count: counts.get(key) ?? 0,
    }));
  return { rows, options };
}

export function activityWindow(view: ListActivityView, limit: number) {
  const count = view.entries.length;
  const next = Math.min(ACTIVITY_LIMITS.limit, view.total);
  const requested = Math.min(limit, view.total);
  const omitted = Math.max(0, requested - count);
  return {
    next: limit < next ? next : 0,
    caption: omitted
      ? t('最近 {requested} 条中可筛选 {count} 条，有 {omitted} 条无法显示。', {
          requested,
          count,
          omitted,
        })
      : count < view.total
        ? t('仅显示最近 {count} 条，筛选限于这些记录。', { count })
        : '',
  };
}
