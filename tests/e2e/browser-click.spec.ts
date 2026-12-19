import { expect, test, type ElectronApplication } from '@playwright/test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserCommand } from '../../packages/contracts/src/browser.js';
import { startBrowserWorkspace } from './fixtures/start-browser-workspace.js';

test('built-in clicks respect overlays and disabled controls in the page and its frames', async () => {
  let saved = 0;
  const web = createServer((req, res) => {
    if (req.url === '/saved' && req.method === 'POST') {
      saved++;
      res.end('ok');
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const button = (label: string) =>
      `<button id="save" style="width:180px;height:50px" onclick="fetch('/saved',{method:'POST'})">${label}</button>`;
    res.end(
      req.url === '/form'
        ? button('Save frame')
        : `<style>
        #panel,#embed {position:relative;width:max-content;}
        .cover {position:absolute;inset:0;z-index:10;background:white}
        </style><div id="panel">${button('Save page')}<div class="cover"></div></div>
        <div id="embed"><iframe src="/form"></iframe><div class="cover"></div></div>`,
    );
  });
  const root = await mkdtemp(join(tmpdir(), 'horae-click-test-'));
  let app: ElectronApplication | undefined;
  try {
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    const address = web.address();
    if (!address || typeof address === 'string') throw Error('fixture server');
    const origin = 'http://127.0.0.1:' + address.port;
    const application = await startBrowserWorkspace(root);
    app = application;
    const call = (command: BrowserCommand) =>
      application.evaluate(
        (_e, arg) => (globalThis as any).fixture.command(arg.command, arg.origin),
        { command, origin },
      );
    const opened = await call({ command: 'open', url: origin });
    const tabId = opened.tabId;
    const raw = (script: string) =>
      application.evaluate(
        (_e, arg) =>
          (globalThis as any).fixture.runtime.pages
            .get(arg.tabId)
            .contents.executeJavaScript(arg.script),
        { tabId, script },
      );
    const snapshot = await call({ command: 'snapshot', tabId });
    const refOf = (label: string) => {
      const ref = new RegExp('\\[(e\\d+)\\] button "' + label + '"').exec(snapshot.text)?.[1];
      expect(ref, snapshot.text).toBeTruthy();
      return ref!;
    };
    const ref = refOf('Save page'),
      frame = refOf('Save frame');
    const click = (ref: string) => call({ command: 'click', ref, tabId });
    expect(await click(ref)).toMatchObject({
      status: 'ERROR',
      message: expect.stringContaining('遮挡'),
    });
    expect(
      await call({
        command: 'batch',
        tabId,
        actions: [
          { command: 'click', ref: frame },
          { command: 'click', ref },
        ],
      }),
    ).toMatchObject({
      status: 'ERROR',
      message: expect.stringContaining('遮挡'),
      text: '已执行 0 步',
    });
    expect(saved).toBe(0);
    await raw(
      "document.querySelector('#panel .cover').style.width='65%';document.querySelector('#save').disabled=true",
    );
    expect(await click(ref)).toMatchObject({
      status: 'ERROR',
      message: expect.stringContaining('禁用'),
    });
    expect(saved).toBe(0);
    await raw('document.querySelector("#save").disabled=false');
    expect((await click(ref)).status).toBe('OK');
    await expect.poll(() => saved).toBe(1);
    await raw('document.querySelector("#embed .cover").remove()');
    const clicked = await click(frame);
    expect(clicked.status, clicked.message).toBe('OK');
    await expect.poll(() => saved).toBe(2);
    await raw(
      'document.querySelector("#save").replaceWith(document.querySelector("#save").cloneNode(true))',
    );
    expect((await click(ref)).status).toBe('NOT_FOUND');
    expect(saved).toBe(2);
  } finally {
    await app?.close();
    web.closeAllConnections();
    await new Promise<void>((resolve) => web.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
});
