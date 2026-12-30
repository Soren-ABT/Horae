import { app, BrowserWindow, Menu, nativeTheme, protocol } from 'electron';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_EVENT_CHANNEL,
  DesktopEventSchema,
  type DesktopEvent,
} from '../../../../packages/contracts/src/desktop-events.js';
import { createDesktopController } from '../../../../packages/control/src/index.js';
import { randomUUID } from 'node:crypto';
import { BrowserRuntime } from './browser/browser-runtime.js';
import { BrowserWorkspace } from './browser/browser-workspace.js';
import { ExternalBrowsers } from './browser/external-browsers.js';
import { BrowserHost } from './browser/browser-host.js';
import { createDeviceSettings } from './device-settings.js';
import { registerDesktopIpc } from './register-ipc.js';
import { registerRendererProtocol } from './renderer-protocol.js';
import { createReleaseUpdater } from './release-updater.js';
import { captionColors } from './window-colors.js';
import { AppearanceSettingsSchema } from '../../../../packages/contracts/src/settings-keys.js';
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);
const here = dirname(fileURLToPath(import.meta.url));
let controller: Awaited<ReturnType<typeof createDesktopController>> | undefined;
let browserHost: BrowserHost | undefined;
let window: BrowserWindow | undefined;
let external: ExternalBrowsers | undefined;
let startup: Promise<void> | undefined;
let closing = false;
let drained = false;
let exitCode = 0;
let unsubscribe: (() => void) | undefined;
let disposeIpc: (() => Promise<void>) | undefined;

if (process.env.HORAE_ELECTRON_USER_DATA) {
  app.setPath('userData', resolve(process.env.HORAE_ELECTRON_USER_DATA));
}
// Do not hold the ESM entry module open while waiting for Electron's ready event.
// Readiness follows module loading, so top-level await can deadlock startup.
async function initializeDesktop() {
  const projectRoot = app.isPackaged ? process.resourcesPath : resolve(here, '../../../..');
  if (process.platform === 'win32') app.setAppUserModelId('app.horae.desktop');
  const rendererRoot = resolve(here, '../renderer');
  const settings = createDeviceSettings(sendEvent);
  const { loadSettings } = settings;
  function sendEvent(event: DesktopEvent): void {
    if (!window || window.isDestroyed()) return;
    window.webContents.send(DESKTOP_EVENT_CHANNEL, DesktopEventSchema.parse(event));
  }
  registerRendererProtocol(rendererRoot);

  const updates = createReleaseUpdater({
    async backupAndStop(destination) {
      await browserHost?.stop();
      if (!controller) throw new Error('UPDATE_RUNTIME_UNAVAILABLE');
      await controller.backupForUpdate(destination);
    },
  });
  controller = await createDesktopController({
    dataDir: process.env.HORAE_DATA_DIR ?? resolve(app.getPath('userData'), 'runtime'),
    nodePath:
      process.env.HORAE_NODE_PATH ??
      (app.isPackaged
        ? resolve(projectRoot, 'node', process.platform === 'win32' ? 'node.exe' : 'node')
        : process.platform === 'win32'
          ? resolve(projectRoot, '.tools/node-v24.22.2-win-x64/node.exe')
          : (process.env.npm_node_execpath ?? '/usr/bin/node')),
    daemonPath: resolve(projectRoot, 'dist/apps/daemon/src/main.js'),
  });
  // The renderer owns the visible menu bar; Alt must not reveal a second native menu.
  Menu.setApplicationMenu(null);
  const bootSettings = await loadSettings();
  const appearance = AppearanceSettingsSchema.safeParse(bootSettings.values.appearance).data;
  const dark =
    appearance?.colorMode === 'dark' ||
    (appearance?.colorMode === 'system' && nativeTheme.shouldUseDarkColors);
  const chrome = captionColors({
    caption: 'default',
    scheme: dark ? 'dark' : 'light',
    style: appearance?.style,
  });
  window = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 760,
    minHeight: 720,
    title: 'Horae',
    backgroundColor: chrome.color,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: chrome,
    show: false,
    webPreferences: {
      // A hidden Windows window can deliver rAF only once a second. Opt into the
      // offscreen compositor for isolated timing tests, never for packaged builds.
      ...(!app.isPackaged &&
      process.env.HORAE_E2E === '1' &&
      process.env.HORAE_E2E_OFFSCREEN === '1'
        ? { offscreen: true, backgroundThrottling: false }
        : {}),
      preload: resolve(here, '../preload/index.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: !app.isPackaged,
      additionalArguments: [
        '--horae-settings=' + encodeURIComponent(JSON.stringify(bootSettings.values)),
      ],
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  const bridge = controller;
  const browserRoot = resolve(app.getPath('userData'), 'browser');
  const assets = app.isPackaged
    ? resolve(process.resourcesPath, 'browser-assets')
    : resolve(projectRoot, 'apps/desktop/browser-assets');
  const runtime = new BrowserRuntime(
    browserRoot,
    () => sendEvent({ type: 'browser.changed', payload: {} }),
    async (taskId, path) => {
      const requestId = randomUUID();
      await bridge.prepareAttachments({ requestId, filePaths: [path] });
      sendEvent({ type: 'browser.attachment', payload: { taskId, requestId } });
      return requestId;
    },
  );
  external = new ExternalBrowsers(runtime, browserRoot, assets);
  await external.start();
  const workspace = new BrowserWorkspace(runtime, external, assets);
  browserHost = new BrowserHost(controller, app.getPath('userData'), runtime);
  browserHost.external = external;
  browserHost.start();
  window.once('closed', () => {
    if (!closing) app.quit();
  });
  unsubscribe = controller.onChange(() => {
    void browserHost?.reconcile();
    if (window && !window.isDestroyed()) window.webContents.send('horae:changed');
  });
  disposeIpc = registerDesktopIpc(window, controller, settings, updates, workspace);
  window.once('ready-to-show', () => {
    if (process.env.HORAE_E2E !== '1') window?.show();
  });
  await window.loadURL('app://local/index.html');
  updates.confirmStartup();
}
void app
  .whenReady()
  .then(() => {
    if (closing) return;
    startup = initializeDesktop();
    return startup;
  })
  .catch((error: unknown) => {
    if (closing) return;
    process.stderr.write(
      `Horae desktop startup failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
    exitCode = 1;
    app.quit();
  });
app.on('window-all-closed', () => {
  if (!closing) app.quit();
});
app.on('before-quit', (event) => {
  if (drained) return;
  event.preventDefault();
  if (closing) return;
  closing = true;
  void finishShutdown();
});

async function finishShutdown() {
  await startup?.catch(() => {});
  for (const dispose of [
    () => unsubscribe?.(),
    () => disposeIpc?.(),
    () => external?.close(),
    () => browserHost?.stop(),
    () => controller?.close(),
  ]) {
    try {
      await dispose();
    } catch (error) {
      exitCode = 1;
      process.stderr.write(
        `Horae desktop shutdown failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
      );
    }
  }
  drained = true;
  if (exitCode) app.exit(exitCode);
  else app.quit();
}
