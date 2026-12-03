import type { DesktopRelease } from '../../../../packages/control/src/desktop-release.js';
import type { DeviceSettingsOwner } from './device-settings.js';
import type { MainHandlers } from './ipc-types.js';
export function settingsHandlers(
  settings: DeviceSettingsOwner,
  updates: DesktopRelease,
): MainHandlers<
  | 'storageUsage'
  | 'getSettings'
  | 'exportSettings'
  | 'resetSettings'
  | 'patchSettings'
  | 'desktopUpdate'
> {
  const { storageUsage, loadSettings, exportSettings, resetSettings, patchSettings } = settings;
  return {
    storageUsage: async () => {
      return await storageUsage();
    },
    getSettings: async () => {
      return await loadSettings();
    },
    exportSettings: async () => {
      return await exportSettings();
    },
    resetSettings: async () => {
      return await resetSettings();
    },
    patchSettings: async (call) => {
      return await patchSettings(call.args);
    },
    desktopUpdate: (call) => updates.dispatch(call.args),
  };
}
