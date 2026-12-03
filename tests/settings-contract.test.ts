import { describe, expect, it } from 'vitest';
import { SettingsPatchSchema, SettingsSnapshotSchema } from '../packages/contracts/src/settings.js';

describe('device settings contract', () => {
  it('accepts a revisioned snapshot', () => {
    expect(
      SettingsSnapshotSchema.safeParse({ revision: 2, values: { locale: 'zh-CN' } }).success,
    ).toBe(true);
  });

  it('rejects a non-positive revision', () => {
    expect(SettingsSnapshotSchema.safeParse({ revision: 0, values: {} }).success).toBe(false);
  });

  it('rejects unknown snapshot keys', () => {
    expect(
      SettingsSnapshotSchema.safeParse({ revision: 1, values: {}, injected: true }).success,
    ).toBe(false);
  });

  it('accepts nested patches and rejects empty keys', () => {
    expect(
      SettingsPatchSchema.safeParse({ appearance: { uiScale: 1.1, motion: 'reduced' } }).success,
    ).toBe(true);
    expect(SettingsPatchSchema.safeParse({ '': 1 }).success).toBe(false);
  });
});

import {
  DEFAULT_PREFERENCES,
  isQuietAt,
  normalizePreferences,
  shouldSubmitOnEnter,
} from '../apps/desktop/src/renderer/features/settings/preferences.js';

describe('ui preferences', () => {
  it('falls back to defaults for malformed payloads', () => {
    expect(normalizePreferences(null)).toEqual(DEFAULT_PREFERENCES);
    expect(
      normalizePreferences({ defaultMode: 'warp', sendKey: 'meta', restoreLastView: 'yes' }),
    ).toEqual(DEFAULT_PREFERENCES);
  });

  it('keeps valid values', () => {
    expect(
      normalizePreferences({
        restoreLastView: false,
        defaultMode: 'research',
        sendKey: 'ctrl-enter',
      }),
    ).toMatchObject({ restoreLastView: false, defaultMode: 'research', sendKey: 'ctrl-enter' });
  });

  it('submits on Enter by default and ignores modified Enter', () => {
    expect(
      shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false }),
    ).toBe(true);
    expect(
      shouldSubmitOnEnter({ key: 'Enter', shiftKey: false, ctrlKey: true, metaKey: false }),
    ).toBe(false);
    expect(
      shouldSubmitOnEnter({ key: 'Enter', shiftKey: true, ctrlKey: false, metaKey: false }),
    ).toBe(false);
  });
  it('keeps an IME confirmation or Alt+Enter in the editor', () => {
    const enter = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false };
    expect(shouldSubmitOnEnter({ ...enter, nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(
      false,
    );
    expect(
      shouldSubmitOnEnter({ ...enter, nativeEvent: { isComposing: false, keyCode: 229 } }),
    ).toBe(false);
    expect(shouldSubmitOnEnter({ ...enter, altKey: true })).toBe(false);
  });
});

describe('notification preferences', () => {
  it('normalizes defaults for empty payloads', () => {
    const prefs = normalizePreferences({}).notifications;
    expect(prefs.system['task-complete']).toBe(true);
    expect(prefs.system.errors).toBe(false);
    expect(prefs.quiet).toEqual({ enabled: false, start: '22:00', end: '08:00' });
  });

  it('rejects malformed quiet hours', () => {
    const prefs = normalizePreferences({
      notifications: { quiet: { enabled: true, start: '9:5', end: '25:00' } },
    });
    expect(prefs.notifications.quiet).toEqual({ enabled: true, start: '22:00', end: '08:00' });
  });

  it('wraps quiet hours across midnight', () => {
    const quiet = { enabled: true, start: '22:00', end: '08:00' };
    expect(isQuietAt(quiet, new Date(2026, 0, 1, 23, 30))).toBe(true);
    expect(isQuietAt(quiet, new Date(2026, 0, 1, 7, 59))).toBe(true);
    expect(isQuietAt(quiet, new Date(2026, 0, 1, 8, 0))).toBe(false);
    expect(isQuietAt(quiet, new Date(2026, 0, 1, 12, 0))).toBe(false);
    expect(isQuietAt({ ...quiet, enabled: false }, new Date(2026, 0, 1, 23, 0))).toBe(false);
  });
});

import { dismissToast, getToasts, toast } from '../apps/desktop/src/renderer/ui/toast.js';

describe('toast queue', () => {
  it('adds and dismisses a toast', () => {
    const id = toast({ title: '测试', duration: 0 });
    expect(getToasts().some((item) => item.id === id)).toBe(true);
    dismissToast(id);
    expect(getToasts().some((item) => item.id === id)).toBe(false);
  });

  it('keeps distinct ids for simultaneous toasts', () => {
    const a = toast({ title: 'A', duration: 0 });
    const b = toast({ title: 'B', duration: 0 });
    expect(a).not.toBe(b);
    expect(getToasts().length).toBe(2);
    dismissToast(a);
    dismissToast(b);
  });
});

import { StorageUsageSchema } from '../packages/contracts/src/storage.js';

describe('storage usage contract', () => {
  it('accepts a usage snapshot', () => {
    expect(
      StorageUsageSchema.safeParse({
        totalBytes: 1024,
        items: [{ key: 'runtime', label: '运行时数据', bytes: 512 }],
        paths: { userData: 'C:/tmp/user', dataDir: 'C:/tmp/user/runtime' },
      }).success,
    ).toBe(true);
  });

  it('rejects negative sizes', () => {
    expect(
      StorageUsageSchema.safeParse({
        totalBytes: -1,
        items: [],
        paths: { userData: 'a', dataDir: 'b' },
      }).success,
    ).toBe(false);
  });
});

import { searchSettings } from '../apps/desktop/src/renderer/features/settings/registry.js';

describe('settings search', () => {
  it('finds a page through a row-level keyword', () => {
    const hits = searchSettings('免打扰');
    expect(hits.map((hit) => hit.id)).toEqual(['notifications']);
    expect(hits[0]?.matched).toContain('免打扰');
  });

  it('returns nothing for empty or unknown queries', () => {
    expect(searchSettings('   ')).toEqual([]);
    expect(searchSettings('不存在的设置项')).toEqual([]);
  });

  it('requires every word to match somewhere', () => {
    expect(searchSettings('api 连接').map((hit) => hit.id)).toEqual(['models']);
    expect(searchSettings('api 免打扰')).toEqual([]);
  });
});
