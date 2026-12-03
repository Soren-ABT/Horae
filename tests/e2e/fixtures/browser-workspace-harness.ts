import { app, dialog } from 'electron';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { BrowserQueue } from '../../../packages/control/src/browser-queue.js';
import type { BrowserCommand } from '../../../packages/contracts/src/browser.js';
import { BrowserRuntime } from '../../../apps/desktop/src/main/browser/browser-runtime.js';
import { BrowserHost } from '../../../apps/desktop/src/main/browser/browser-host.js';
import { BrowserWorkspace } from '../../../apps/desktop/src/main/browser/browser-workspace.js';
import { ExternalBrowsers } from '../../../apps/desktop/src/main/browser/external-browsers.js';

app.setPath('userData', process.env.HORAE_BROWSER_FIXTURE!);
app.on('window-all-closed', () => {});
void app.whenReady().then(async () => {
  const root = app.getPath('userData');
  const queue = new BrowserQueue();
  const attachments: string[] = [];
  const runtime = new BrowserRuntime(
    root,
    () => {},
    async (_task, file) => {
      attachments.push(file);
      return 'prepared';
    },
  );
  const external = new ExternalBrowsers(runtime, root, process.env.HORAE_BROWSER_ASSETS!);
  if (process.env.HORAE_BROWSER_EXTERNAL === '1') await external.start();
  const workspace = new BrowserWorkspace(runtime, external, process.env.HORAE_BROWSER_ASSETS!);
  const host = new BrowserHost(
    {
      browserClaim: ({ waitMs }) => queue.claim(waitMs ?? 0),
      browserSettle: async (r) => {
        queue.settle(r);
      },
    },
    root,
    runtime,
  );
  host.external = external;
  runtime.library.updatePreferences({ downloadDirectory: root });
  const chosen = join(root, 'selected-report.txt');
  await writeFile(chosen, 'selected by fixture user');
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen] });
  const prompt = { response: 0 };
  dialog.showMessageBox = async () => ({ response: prompt.response, checkboxChecked: false });
  dialog.showMessageBoxSync = () => prompt.response;
  host.start();
  const command = (arguments_: BrowserCommand, origin: string, taskId = 'fixture') =>
    queue.execute({
      taskId,
      requestId: randomUUID(),
      origins: [origin],
      call: { name: 'browser.control', arguments: arguments_ },
      authorizationVersion: 1,
    });
  Object.assign(globalThis, {
    fixture: { runtime, workspace, host, command, attachments, prompt },
  });
  app.on('before-quit', () => {
    external.close();
    queue.close();
    void host.stop();
  });
});
