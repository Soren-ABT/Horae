/**
 * Renderer-side preferences that must be known before the first paint (boot view, send key).
 * They are mirrored into the main-process settings file through `patchSettings`, while
 * localStorage keeps a synchronous copy so startup never waits on IPC.
 */
import type { PermissionPresetId } from '../../../../../../packages/contracts/src/sandbox.js';

export type WorkMode = 'coding' | 'research' | 'general';
export type SendKey = 'enter' | 'ctrl-enter';
export type NotificationTopic = 'task-complete' | 'approval' | 'errors';
/** `custom` is derived from a knob pair and can never be selected. */
export type SelectablePermissionPreset = Exclude<PermissionPresetId, 'custom'>;

export interface QuietHours {
  enabled: boolean;
  start: string;
  end: string;
}

export interface NotificationPreferences {
  /** In-app toast per topic. */
  inApp: Record<NotificationTopic, boolean>;
  /** Operating-system notification per topic. */
  system: Record<NotificationTopic, boolean>;
  quiet: QuietHours;
}

export interface Preferences {
  restoreLastView: boolean;
  defaultMode: WorkMode;
  sendKey: SendKey;
  notifications: NotificationPreferences;
  /**
   * Permission preset applied to newly created tasks.
   *
   * It only seeds new sessions: an existing task keeps its own frozen copy, so
   * changing this never re-scopes work already in flight.
   */
  defaultPermissionPreset: SelectablePermissionPreset;
}

export const PREFERENCES_KEY = 'horae.preferences.v1';
export const SETTINGS_KEY = 'uiPreferences';

export const NOTIFICATION_TOPICS: { id: NotificationTopic; label: string; description: string }[] =
  [
    { id: 'task-complete', label: '任务完成', description: '后台任务结束或被接受时提醒。' },
    { id: 'approval', label: '等待审批', description: '任务需要你批准时提醒。' },
    { id: 'errors', label: '出错', description: '任务失败或连接中断时提醒。' },
  ];

export const DEFAULT_PREFERENCES: Preferences = {
  restoreLastView: true,
  defaultMode: 'coding',
  sendKey: 'enter',
  notifications: {
    inApp: { 'task-complete': true, approval: true, errors: true },
    system: { 'task-complete': true, approval: true, errors: false },
    quiet: { enabled: false, start: '22:00', end: '08:00' },
  },
  defaultPermissionPreset: 'ask',
};

const WORK_MODES: WorkMode[] = ['coding', 'research', 'general'];
const SEND_KEYS: SendKey[] = ['enter', 'ctrl-enter'];
const SELECTABLE_PERMISSION_PRESETS: SelectablePermissionPreset[] = ['ask', 'auto', 'full'];
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const listeners = new Set<() => void>();
let cached: Preferences | null = null;

function normalizeQuiet(raw: unknown): QuietHours {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    enabled: value.enabled === true,
    start:
      typeof value.start === 'string' && TIME_PATTERN.test(value.start) ? value.start : '22:00',
    end: typeof value.end === 'string' && TIME_PATTERN.test(value.end) ? value.end : '08:00',
  };
}

function normalizeNotifications(raw: unknown): NotificationPreferences {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const channel = (raw: unknown, fallback: Record<NotificationTopic, boolean>) => {
    const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const next = { ...fallback };
    for (const topic of NOTIFICATION_TOPICS) {
      if (typeof source[topic.id] === 'boolean') next[topic.id] = source[topic.id] as boolean;
    }
    return next;
  };
  return {
    inApp: channel(value.inApp, DEFAULT_PREFERENCES.notifications.inApp),
    system: channel(value.system, DEFAULT_PREFERENCES.notifications.system),
    quiet: normalizeQuiet(value.quiet),
  };
}

export function normalizePreferences(raw: unknown): Preferences {
  if (!raw || typeof raw !== 'object') return DEFAULT_PREFERENCES;
  const value = raw as Record<string, unknown>;
  return {
    restoreLastView:
      typeof value.restoreLastView === 'boolean'
        ? value.restoreLastView
        : DEFAULT_PREFERENCES.restoreLastView,
    defaultMode: WORK_MODES.includes(value.defaultMode as WorkMode)
      ? (value.defaultMode as WorkMode)
      : DEFAULT_PREFERENCES.defaultMode,
    sendKey: SEND_KEYS.includes(value.sendKey as SendKey)
      ? (value.sendKey as SendKey)
      : DEFAULT_PREFERENCES.sendKey,
    notifications: normalizeNotifications(value.notifications),
    defaultPermissionPreset: SELECTABLE_PERMISSION_PRESETS.includes(
      value.defaultPermissionPreset as SelectablePermissionPreset,
    )
      ? (value.defaultPermissionPreset as SelectablePermissionPreset)
      : DEFAULT_PREFERENCES.defaultPermissionPreset,
  };
}

export { SELECTABLE_PERMISSION_PRESETS };

function readStored(): unknown {
  if (typeof window !== 'undefined') {
    const bootstrap = window.horae?.bootstrapSettings?.[SETTINGS_KEY];
    if (bootstrap) return bootstrap;
  }
  if (typeof localStorage === 'undefined') return null;
  try {
    return JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? 'null') as unknown;
  } catch {
    return null;
  }
}

export function getPreferences(): Preferences {
  if (!cached) cached = normalizePreferences(readStored());
  return cached;
}

async function persistPreferences(value: Preferences): Promise<void> {
  if (typeof window === 'undefined') return;
  const bridge = window.horae;
  if (!bridge || typeof bridge.patchSettings !== 'function') return;
  try {
    await bridge.patchSettings({ [SETTINGS_KEY]: value });
  } catch {
    // localStorage remains the source of truth for this session.
  }
}

export function setPreferences(patch: Partial<Preferences>): Preferences {
  const next = normalizePreferences({ ...getPreferences(), ...patch });
  cached = next;
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify(next));
    } catch {
      /* keep in-memory */
    }
  }
  void persistPreferences(next);
  for (const listener of listeners) listener();
  return next;
}

export function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True when the current Enter press should submit rather than insert a newline. */
export function shouldSubmitOnEnter(event: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
  nativeEvent?: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>;
}): boolean {
  if (
    event.key !== 'Enter' ||
    event.shiftKey ||
    event.altKey ||
    event.nativeEvent?.isComposing ||
    event.nativeEvent?.keyCode === 229
  )
    return false;
  const accelerator = event.ctrlKey || event.metaKey;
  return getPreferences().sendKey === 'ctrl-enter' ? accelerator : !accelerator;
}

function minutesOf(time: string): number {
  const [hourText, minuteText] = time.split(':');
  return Number(hourText ?? 0) * 60 + Number(minuteText ?? 0);
}

/** Quiet hours may wrap midnight (22:00 -> 08:00). */
export function isQuietAt(quiet: QuietHours, date = new Date()): boolean {
  if (!quiet.enabled) return false;
  const now = date.getHours() * 60 + date.getMinutes();
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  return start <= end ? now >= start && now < end : now >= start || now < end;
}
