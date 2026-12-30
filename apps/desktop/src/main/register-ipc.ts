import { app, ipcMain, type BrowserWindow } from 'electron';
import {
  DESKTOP_ERROR_CODES,
  toDesktopError,
  type DesktopEnvelope,
} from '../../../../packages/contracts/src/desktop-envelope.js';
import { DesktopCallSchema, isTrustedDocument } from '../shared/security.js';
import {
  DESKTOP_EVENT_CHANNEL,
  type DesktopEvent,
} from '../../../../packages/contracts/src/desktop-events.js';
import { SideBrowserHost } from './browser/side-browser-host.js';
import type { BrowserWorkspace } from './browser/browser-workspace.js';
import type { DeviceSettingsOwner } from './device-settings.js';
import { executionHandlers } from './ipc-execution.js';
import { knowledgeHandlers } from './ipc-knowledge.js';
import { integrationHandlers } from './ipc-integrations.js';
import { nativeHandlers } from './ipc-native.js';
import { navigationHandlers } from './ipc-navigation.js';
import { READ_ONLY_METHODS } from './ipc-readonly.js';
import { reasoningHandlers } from './ipc-reasoning.js';
import { researchHandlers } from './ipc-research.js';
import { resourcesHandlers } from './ipc-resources.js';
import { scheduledHandlers } from './ipc-scheduled.js';
import { sideBrowserHandlers } from './ipc-side-browser.js';
import { tasksHandlers } from './ipc-tasks.js';
import { terminalHandlers } from './ipc-terminal.js';
import { TerminalHost } from './terminal-host.js';
import { invokeMainHandler, type DesktopController, type MainHandlers } from './ipc-types.js';
import { workspaceHandlers } from './ipc-workspace.js';
import { documentHandlers } from './ipc-document-workbench.js';
import type { DesktopRelease } from '../../../../packages/control/src/desktop-release.js';
export function registerDesktopIpc(
  window: BrowserWindow,
  controller: DesktopController,
  settings: DeviceSettingsOwner,
  updates: DesktopRelease,
  workspace: BrowserWorkspace,
): () => Promise<void> {
  const notify = (event: DesktopEvent) => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send(DESKTOP_EVENT_CHANNEL, event);
  };
  const sideBrowser = new SideBrowserHost(
    window,
    (viewportId) => notify({ type: 'sideBrowser.changed', payload: { viewportId } }),
    (viewportId, shortcut) =>
      notify({ type: 'sideBrowser.shortcut', payload: { viewportId, shortcut } }),
    workspace,
  );
  const closeSideBrowser = () => sideBrowser.close();
  window.once('closed', closeSideBrowser);
  window.webContents.on('did-start-loading', closeSideBrowser);
  const terminal = new TerminalHost(controller, app.isPackaged ? undefined : process.cwd());
  const closeTerminal = () => void terminal.close();
  window.once('closed', closeTerminal);
  const handlers = {
    ...documentHandlers(window, controller),
    ...navigationHandlers(controller),
    ...researchHandlers(controller),
    ...reasoningHandlers(controller),
    ...knowledgeHandlers(controller),
    ...integrationHandlers(window, controller),
    ...executionHandlers(controller),
    ...scheduledHandlers(controller),
    ...workspaceHandlers(controller),
    ...resourcesHandlers(controller),
    ...tasksHandlers(controller),
    ...terminalHandlers(terminal),
    ...nativeHandlers(window, controller, settings, updates),
    ...sideBrowserHandlers(sideBrowser, workspace),
  } satisfies MainHandlers;
  /**
   * The single inbound RPC channel.
   *
   * Failures are **returned** as `{ ok: false, error }` rather than thrown: a
   * thrown value loses its `code` at the Electron boundary, and a `ZodError`
   * used to reach the page as raw issues JSON. The renderer unwraps the
   * envelope after the isolated-world boundary.
   */
  ipcMain.handle('horae:invoke', async (event, raw: unknown) => {
    try {
      if (
        !window ||
        !controller ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        !isTrustedDocument(event.senderFrame.url)
      )
        return {
          ok: false,
          error: {
            code: DESKTOP_ERROR_CODES.untrustedSender,
            message: '不可信的请求来源',
          },
        } satisfies DesktopEnvelope;
      const call = DesktopCallSchema.parse(raw);
      const result = await invokeMainHandler(handlers, call);
      const viewingAgentMd =
        call.method === 'agentMd' &&
        ['get', 'read', 'preview', 'simulate'].includes(call.args.action);
      const viewingMemory =
        call.method === 'globalMemory' && ['get', 'suggest'].includes(call.args.action);
      if (
        !READ_ONLY_METHODS.includes(call.method) &&
        !viewingAgentMd &&
        !viewingMemory &&
        !window.isDestroyed()
      )
        window.webContents.send('horae:changed');
      return { ok: true, data: result } satisfies DesktopEnvelope;
    } catch (error) {
      return { ok: false, error: toDesktopError(error) } satisfies DesktopEnvelope;
    }
  });

  return async () => {
    ipcMain.removeHandler('horae:invoke');
    if (!window.isDestroyed()) {
      window.removeListener('closed', closeSideBrowser);
      window.removeListener('closed', closeTerminal);
      window.webContents.removeListener('did-start-loading', closeSideBrowser);
    }
    try {
      closeSideBrowser();
    } finally {
      await terminal.close();
    }
  };
}
