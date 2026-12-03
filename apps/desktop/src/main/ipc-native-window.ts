import { app, clipboard, Notification, session, shell, type BrowserWindow } from 'electron';
import type { MainHandlers } from './ipc-types.js';
import { captionColors } from './window-colors.js';
export function windowHandlers(
  window: BrowserWindow,
): MainHandlers<
  | 'windowEdit'
  | 'windowChrome'
  | 'windowZoom'
  | 'appInfo'
  | 'clearCache'
  | 'notificationSupport'
  | 'showNotification'
  | 'copyText'
  | 'openExternalUrl'
  | 'closeWindow'
> {
  return {
    windowEdit: async (call) => {
      window.webContents[call.args.action]();
      return;
    },
    windowChrome: async (call) => {
      if (process.platform === 'win32') window.setTitleBarOverlay(captionColors(call.args));
    },
    windowZoom: async (call) => {
      {
        const previous = window.webContents.getZoomFactor();
        const next =
          call.args.action === 'reset' ? 1 : previous + (call.args.action === 'in' ? 0.1 : -0.1);
        window.webContents.setZoomFactor(
          Math.min(1.5, Math.max(0.75, Math.round(next * 100) / 100)),
        );
        return;
      }
    },
    appInfo: async () => {
      return {
        version: app.getVersion(),
        electron: process.versions.electron ?? '',
        chrome: process.versions.chrome ?? '',
        node: process.versions.node,
      };
    },
    clearCache: async () => {
      await session.defaultSession.clearCache();
      return;
    },
    notificationSupport: async () => {
      return Notification.isSupported();
    },
    showNotification: async (call) => {
      if (Notification.isSupported()) {
        new Notification({ title: call.args.title, body: call.args.body }).show();
      }
    },
    copyText: async (call) => {
      clipboard.writeText(call.args.text);
      return;
    },
    openExternalUrl: async (call) => {
      await shell.openExternal(call.args.url);
      return;
    },
    closeWindow: async () => {
      setTimeout(() => window?.close(), 0);
      return;
    },
  };
}
