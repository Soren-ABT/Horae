import type { BrowserWindow } from 'electron';
import type { DesktopRelease } from '../../../../packages/control/src/desktop-release.js';
import type { DeviceSettingsOwner } from './device-settings.js';
import { attachmentsHandlers } from './ipc-native-attachments.js';
import { diagnosticsHandlers } from './ipc-diagnostics.js';
import { filesHandlers } from './ipc-native-files.js';
import { pdfHandlers } from './ipc-native-pdf.js';
import { settingsHandlers } from './ipc-native-settings.js';
import { windowHandlers } from './ipc-native-window.js';
import { workspaceDiagnosticsHandlers } from './ipc-workspace-diagnostics.js';
import type { DesktopController } from './ipc-types.js';
export function nativeHandlers(
  window: BrowserWindow,
  controller: DesktopController,
  settings: DeviceSettingsOwner,
  updates: DesktopRelease,
) {
  return {
    ...windowHandlers(window),
    ...settingsHandlers(settings, updates),
    ...attachmentsHandlers(window, controller),
    ...diagnosticsHandlers(window, controller),
    ...pdfHandlers(window, controller),
    ...filesHandlers(window, controller),
    ...workspaceDiagnosticsHandlers(controller),
  };
}
