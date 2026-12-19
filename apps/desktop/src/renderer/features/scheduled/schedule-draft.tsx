import { t } from '../../i18n.js';
import type {
  ScheduledRecurrence,
  ScheduledTaskView,
} from '../../../../../../packages/contracts/src/scheduled-task.js';
import type {
  ApiConnectionSummary,
  ModelEntrySummary,
} from '../../../../../../packages/contracts/src/model-resources.js';
import { systemTimeZone } from './scheduled-presentation.js';
import { scheduledSearchProvider } from '../../../../../../packages/contracts/src/scheduled-task.js';
import type { WebSearchProvider } from '../../../../../../packages/contracts/src/web-search.js';

export const TIME_OPTIONS = Array.from({ length: 96 }, (_, index) => {
  const hour = String(Math.floor(index / 4)).padStart(2, '0');
  const minute = String((index % 4) * 15).padStart(2, '0');
  return hour + ':' + minute;
});

export const WEEKDAYS = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];

export const MONTHS = [
  '一月',
  '二月',
  '三月',
  '四月',
  '五月',
  '六月',
  '七月',
  '八月',
  '九月',
  '十月',
  '十一月',
  '十二月',
];

export type Frequency = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval' | 'custom';

export type Unit = 'hour' | 'day' | 'week' | 'month' | 'year';

export type SchedulePreset = {
  title: string;
  body: string;
  recurrence?: { kind: 'daily' } | { kind: 'weekly'; weekday?: number };
};

export interface Draft {
  title: string;
  instruction: string;
  repeats: boolean;
  localStart: string;
  everyMinutes: number;
  maxRuns: number | null;
  timeZone: string;
  frequency: Frequency;
  unit: Unit;
  every: number;
  time: string;
  minute: number;
  weekdays: number[];
  dayOfMonth: number;
  monthOfYear: number;
  runOnDevice: boolean;
  webSearch: WebSearchProvider | 'off';
  notify: 'ALL' | 'IMPORTANT' | 'FAILED_ONLY';
  newChat: boolean;
  intensity: 'LOW' | 'MEDIUM' | 'HIGH';
  modelId: string | null;
}

export function localDateTime(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function emptyDraft(instruction = ''): Draft {
  return {
    title: '',
    instruction,
    repeats: true,
    localStart: localDateTime(new Date(Date.now() + 3_600_000)),
    everyMinutes: 60,
    maxRuns: null,
    timeZone: systemTimeZone(),
    frequency: 'daily',
    unit: 'day',
    every: 1,
    time: '09:00',
    minute: 0,
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    dayOfMonth: 1,
    monthOfYear: 1,
    runOnDevice: true,
    webSearch: 'public',
    notify: 'IMPORTANT',
    newChat: false,
    intensity: 'MEDIUM',
    modelId: null,
  };
}

export function draftForTask(task?: ScheduledTaskView, preset?: SchedulePreset): Draft {
  if (!task) {
    const draft = emptyDraft(preset?.body);
    draft.title = preset?.title ?? draft.title;
    draft.frequency = preset?.recurrence?.kind ?? draft.frequency;
    if (preset?.recurrence?.kind === 'weekly') {
      draft.weekdays = [preset.recurrence.weekday ?? (new Date().getDay() || 7)];
    }
    return draft;
  }
  const base = emptyDraft(task.instruction);
  const recurrence = task.recurrence;
  const next: Draft = {
    ...base,
    title: task.title,
    timeZone: task.timeZone,
    maxRuns: task.maxRuns,
    runOnDevice: task.runOnDevice,
    webSearch: scheduledSearchProvider(task.template.webSearch) ?? 'off',
    notify: task.notifyPolicy,
    newChat: task.newConversationPerRun,
    intensity: task.intensity,
    modelId: task.template.pinnedModelEntryId ?? null,
  };
  if (recurrence.kind === 'once')
    return { ...next, repeats: false, localStart: localDateTime(new Date(recurrence.at)) };
  if (recurrence.kind === 'interval')
    return { ...next, frequency: 'interval', everyMinutes: recurrence.everyMinutes };
  if (recurrence.kind === 'monthly')
    return {
      ...next,
      frequency: 'monthly',
      dayOfMonth: recurrence.dayOfMonth,
      time: recurrence.time,
    };
  if (recurrence.kind === 'daily') return { ...next, frequency: 'daily', time: recurrence.time };
  if (recurrence.kind === 'weekdays')
    return { ...next, frequency: 'weekdays', time: recurrence.time };
  if (recurrence.kind === 'weekly')
    return {
      ...next,
      frequency: 'weekly',
      time: recurrence.time,
      weekdays: recurrence.weekdays,
    };
  if (recurrence.kind === 'custom')
    return {
      ...next,
      frequency: 'custom',
      unit: recurrence.unit,
      every: recurrence.every,
      time: recurrence.time ?? next.time,
      minute: recurrence.minute ?? 0,
      weekdays: recurrence.weekdays ?? next.weekdays,
      dayOfMonth: recurrence.dayOfMonth ?? 1,
      monthOfYear: recurrence.monthOfYear ?? 1,
    };
  return next;
}

export function recurrenceOf(draft: Draft): ScheduledRecurrence {
  if (!draft.repeats) {
    const at = new Date(draft.localStart);
    if (!Number.isFinite(at.getTime()) || localDateTime(at) !== draft.localStart)
      throw new Error(t('请选择有效的本机日期和时间'));
    return { kind: 'once', at: at.toISOString() };
  }
  if (draft.frequency === 'interval') return { kind: 'interval', everyMinutes: draft.everyMinutes };
  if (draft.frequency === 'monthly')
    return { kind: 'monthly', time: draft.time, dayOfMonth: draft.dayOfMonth };
  if (draft.frequency === 'daily') return { kind: 'daily', time: draft.time };
  if (draft.frequency === 'weekdays') return { kind: 'weekdays', time: draft.time };
  if (draft.frequency === 'weekly')
    return { kind: 'weekly', time: draft.time, weekdays: draft.weekdays };
  if (draft.unit === 'hour')
    return {
      kind: 'custom',
      unit: 'hour',
      every: draft.every,
      minute: draft.minute,
    };
  if (draft.unit === 'week')
    return {
      kind: 'custom',
      unit: 'week',
      every: draft.every,
      time: draft.time,
      weekdays: draft.weekdays,
    };
  if (draft.unit === 'month')
    return {
      kind: 'custom',
      unit: 'month',
      every: draft.every,
      time: draft.time,
      dayOfMonth: draft.dayOfMonth,
    };
  if (draft.unit === 'year')
    return {
      kind: 'custom',
      unit: 'year',
      every: draft.every,
      time: draft.time,
      monthOfYear: draft.monthOfYear,
      dayOfMonth: draft.dayOfMonth,
    };
  return { kind: 'custom', unit: 'day', every: draft.every, time: draft.time };
}

export const stepsOf = { LOW: 4, MEDIUM: 8, HIGH: 16 } as const;

type ChoiceCatalog = {
  models: readonly Pick<
    ModelEntrySummary,
    'id' | 'label' | 'model' | 'apiConnectionId' | 'revision'
  >[];
  connections: readonly Pick<ApiConnectionSummary, 'id' | 'label'>[];
};

function repeatedLabels(labels: string[]) {
  const seen = new Set<string>(),
    repeated = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  return repeated;
}

export function scheduleModelOptions(catalog: ChoiceCatalog, pinnedId?: string | null) {
  const byId = new Map<string, ChoiceCatalog['models'][number]>();
  for (const entry of catalog.models) {
    const current = byId.get(entry.id);
    if (!current || entry.revision > current.revision) byId.set(entry.id, entry);
  }
  const connectionLabels = new Map(catalog.connections.map((item) => [item.id, item.label]));
  const entries = [...byId.values()].map((entry) => ({
    entry,
    label: entry.label?.trim() || entry.model || entry.id,
  }));
  const duplicates = repeatedLabels([t('默认模型'), ...entries.map((item) => item.label)]);
  const options = entries.map(({ entry, label }) => {
    if (!duplicates.has(label)) return { id: entry.id, label };
    const connection = connectionLabels.get(entry.apiConnectionId) ?? entry.apiConnectionId;
    const qualifiers = [...new Set([connection, entry.model])].filter(
      (part) => part && part !== label,
    );
    return { id: entry.id, label: [label, ...qualifiers].join(' · ') };
  });
  if (pinnedId && !byId.has(pinnedId))
    options.push({ id: pinnedId, label: t('已保存的模型 · {id}', { id: pinnedId }) });
  const remaining = repeatedLabels([t('默认模型'), ...options.map((item) => item.label)]);
  const used = new Set([
    t('默认模型'),
    ...options.filter((item) => !remaining.has(item.label)).map((item) => item.label),
  ]);
  for (const item of options) {
    if (remaining.has(item.label)) {
      do item.label += ' [' + item.id + ']';
      while (used.has(item.label));
      used.add(item.label);
    }
  }
  return options;
}

export async function modelChoices(
  pinnedId?: string | null,
): Promise<Array<{ id: string; label: string }>> {
  try {
    return scheduleModelOptions(await window.horae.listModelResources(), pinnedId);
  } catch {
    return scheduleModelOptions({ models: [], connections: [] }, pinnedId);
  }
}
