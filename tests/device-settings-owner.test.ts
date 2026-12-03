import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => runtime.userData } }));
import { DeviceSettingsOwner } from '../apps/desktop/src/main/device-settings.js';

beforeEach(() => {
  runtime.userData = mkdtempSync(join(tmpdir(), 'horae-device-settings-'));
});
afterEach(() => {
  rmSync(runtime.userData, { recursive: true, force: true });
});

describe('main-process device settings command ownership', () => {
  it('accepts exactly one concurrent command for a shared expected revision', async () => {
    const events = vi.fn(),
      owner = new DeviceSettingsOwner(events);
    await owner.loadSettings();
    const results = await Promise.allSettled([
      owner.patchSettings({ expectedRevision: 1, patch: { firstPreference: true } }),
      owner.patchSettings({ expectedRevision: 1, patch: { secondPreference: true } }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({
      code: 'SETTINGS_VERSION_CONFLICT',
    });
    expect((await owner.loadSettings()).revision).toBe(2);
    expect(events).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(runtime.userData, 'settings.json'), 'utf8')).revision).toBe(
      2,
    );
  });

  it('merges unversioned commands in order and lets reset observe the last committed revision', async () => {
    const owner = new DeviceSettingsOwner(() => undefined);
    await owner.loadSettings();
    await Promise.all([
      owner.patchSettings({ patch: { firstPreference: true } }),
      owner.patchSettings({ patch: { secondPreference: true } }),
    ]);
    expect(await owner.loadSettings()).toEqual({
      revision: 3,
      values: { firstPreference: true, secondPreference: true },
    });
    const patch = owner.patchSettings({ expectedRevision: 3, patch: { thirdPreference: true } });
    const reset = owner.resetSettings();
    expect((await patch).revision).toBe(4);
    expect((await reset).snapshot).toEqual({ revision: 5, values: {} });
  });

  it('keeps accepting later commands after a rejected revision check', async () => {
    const owner = new DeviceSettingsOwner(() => undefined);
    await expect(
      owner.patchSettings({ expectedRevision: 999, patch: { firstPreference: true } }),
    ).rejects.toMatchObject({ code: 'SETTINGS_VERSION_CONFLICT' });
    expect(
      await owner.patchSettings({ expectedRevision: 1, patch: { nextPreference: true } }),
    ).toEqual({ revision: 2, values: { nextPreference: true } });
  });
});
