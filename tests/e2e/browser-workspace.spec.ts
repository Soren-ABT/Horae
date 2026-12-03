import { expect, test, type ElectronApplication } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { annotationImage } from '../../packages/documents/src/browser-annotation.js';
import { startBrowserWorkspace } from './fixtures/start-browser-workspace.js';
import type { BrowserCommand, BrowserToolResult } from '../../packages/contracts/src/browser.js';

test('the first-party browser retains its own login and fences element, file and human actions', async () => {
  test.setTimeout(120000);
  const root = await mkdtemp(join(tmpdir(), 'horae-work-browser-'));
  let reportRequests = 0;
  const web = createServer((req, res) => {
    if (req.url === '/report') {
      reportRequests++;
      res.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'attachment; filename="report.txt"',
      });
      res.end('fixture report');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<html><title>Workspace fixture</title><body><h1>Reading room</h1><button id="target" onclick="document.body.dataset.clicked=this.id">Select this report</button><input type="email" autocomplete="username"><input type="password" value="fixture-password"><input type="file" aria-label="Choose a report"><div id="later"></div><script>if(document.modelContext?.registerTool)document.modelContext.registerTool({name:"read_title",description:"Read fixture title",inputSchema:{type:"object",properties:{}},execute:()=>({content:[{type:"text",text:document.title}]})});</script></body></html>',
    );
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const address = web.address();
  if (!address || typeof address === 'string') throw Error('fixture server');
  const origin = 'http://127.0.0.1:' + address.port;
  let application: ElectronApplication | undefined;
  try {
    application = await startBrowserWorkspace(root);
    const app = application;
    const call = (command: BrowserCommand): Promise<BrowserToolResult> =>
      app.evaluate(
        (_e, { command, origin }) => (globalThis as any).fixture.command(command, origin),
        { command, origin },
      );
    const opened = await call({ command: 'open', url: origin + '/' });
    expect(opened.status, opened.message ?? '').toBe('OK');
    const tabId = opened.tabId!;
    const raw = (script: string) =>
      app.evaluate(
        (_e, { tabId, script }) =>
          (globalThis as any).fixture.runtime.pages.get(tabId).contents.executeJavaScript(script),
        { tabId, script },
      );
    const snapshot = await call({ command: 'snapshot', tabId });
    expect(snapshot.text, snapshot.message ?? '').toContain('Reading room');
    expect(snapshot.text).not.toContain('fixture-password');
    const ref = /\[(e\d+)\] button "Select this report"/.exec(snapshot.text!)![1]!;
    const fileRef = /\[(e\d+)\] button "Choose a report"/.exec(snapshot.text!)?.[1];
    expect(fileRef, snapshot.text!).toBeTruthy();
    expect((await call({ command: 'click', tabId, ref: fileRef! })).status).not.toBe('OK');
    const upload = await call({ command: 'upload', tabId, ref: fileRef! });
    expect(upload.status, upload.message ?? '').toBe('OK');
    expect(await raw('document.querySelector("input[type=file]").files[0].name')).toBe(
      'selected-report.txt',
    );
    await raw(
      'let first=document.createElement("button");first.textContent="Earlier button";document.body.prepend(first);document.cookie="session=work; Max-Age=600"',
    );
    expect((await call({ command: 'click', tabId, ref })).status).toBe('OK');
    expect(await raw('document.body.dataset.clicked')).toBe('target');
    const tools = await call({ command: 'tools', tabId });
    expect(tools.status, tools.message ?? '').toBe('OK');
    expect(tools.text).toContain('read_title');
    const invoked = await call({ command: 'invoke', tabId, name: 'read_title', input: '{}' });
    expect(invoked.status, invoked.message ?? '').toBe('OK');
    expect(invoked.text).toContain('Workspace fixture');
    const shot = await call({ command: 'screenshot', tabId });
    expect(shot.status, shot.message ?? '').toBe('OK');
    expect((await readFile(shot.screenshotPath!)).readUInt32BE(0)).toBe(0x89504e47);
    await app.evaluate(() => {
      (globalThis as any).fixture.prompt.response = 1;
    });
    expect((await call({ command: 'download', tabId, url: origin + '/report' })).status).not.toBe(
      'OK',
    );
    expect(reportRequests).toBe(0);
    await app.evaluate(() => {
      (globalThis as any).fixture.prompt.response = 0;
    });
    const download = await call({ command: 'download', tabId, url: origin + '/report' });
    expect(download.status, download.message ?? '').toBe('OK');
    const path = await app.evaluate(() => (globalThis as any).fixture.attachments[0]);
    expect(await readFile(path, 'utf8')).toBe('fixture report');
    expect((await call({ command: 'navigate', tabId, url: origin + '/second' })).status).toBe('OK');
    expect((await call({ command: 'click', tabId, ref })).status).toBe('NOT_FOUND');
    const history = await call({ command: 'history', query: 'second', days: 1, site: origin });
    expect(JSON.parse(history.text!).map((h: { url: string }) => h.url)).toEqual([
      origin + '/second',
    ]);
    await app.evaluate(
      (_e, id) =>
        (globalThis as any).fixture.runtime.take((globalThis as any).fixture.runtime.pages.get(id)),
      tabId,
    );
    expect((await call({ command: 'snapshot', tabId })).status).toBe('DENIED');
    const crop = await app.evaluate(async (_e, id) => {
      const fixture = (globalThis as any).fixture;
      const shot = await fixture.workspace.page({ action: 'capture', id, taskId: 'fixture' });
      const crossTask = await fixture.workspace
        .page({
          action: 'annotate',
          token: shot.token,
          taskId: 'other',
          rect: { x: 0, y: 0, width: 1, height: 1 },
        })
        .then(
          () => true,
          () => false,
        );
      const result = await fixture.workspace.page({
        action: 'annotate',
        token: shot.token,
        taskId: 'fixture',
        rect: { x: 0, y: 0, width: 0.5, height: 0.5 },
      });
      return {
        crossTask,
        width: shot.width,
        height: shot.height,
        attachment: result.attachment,
        file: fixture.attachments.at(-1),
      };
    }, tabId);
    const filled = await app.evaluate(
      async (_e, { id, origin }) => {
        const { workspace, runtime } = (globalThis as any).fixture;
        const profile = runtime.pages.get(id).profile;
        const saved = await workspace.manage({
          action: 'password',
          profile,
          origin,
          username: 'fixture@example.test',
          password: 'saved-fixture-password',
        });
        const account = saved.passwords[0];
        const fill = await workspace.page({
          action: 'fill',
          kind: 'passwords',
          id,
          entry: account.id,
        });
        const contact = {
          id: 'test-contact',
          name: 'Fixture',
          email: 'contact@example.test',
          phone: '',
          address: '',
        };
        await workspace.manage({ action: 'contact', profile, contact });
        const contactFill = await workspace.page({
          action: 'fill',
          kind: 'contacts',
          id,
          entry: contact.id,
        });
        return { fill: fill.filled, contact: contactFill.filled, account };
      },
      { id: tabId, origin },
    );
    expect(filled).toMatchObject({
      fill: 2,
      contact: 1,
      account: { origin, username: 'fixture@example.test' },
    });
    expect(filled.account).not.toHaveProperty('password');
    expect(await raw('document.querySelector("input[type=password]").value')).toBe(
      'saved-fixture-password',
    );
    expect(await raw('document.querySelector("input[type=email]").value')).toBe(
      'contact@example.test',
    );
    expect(await readFile(join(root, 'profile', 'workspace.json'), 'utf8')).not.toContain(
      'saved-fixture-password',
    );
    expect(crop.crossTask).toBe(false);
    expect(crop.attachment).toBe('prepared');
    const image = annotationImage(await readFile(crop.file));
    expect(image).toMatchObject({
      width: Math.round(crop.width / 2),
      height: Math.round(crop.height / 2),
    });
    await app.evaluate(
      (_e, id) =>
        (globalThis as any).fixture.runtime.resume(
          (globalThis as any).fixture.runtime.pages.get(id),
        ),
      tabId,
    );
    expect((await call({ command: 'snapshot', tabId })).status).toBe('OK');
    await call({ command: 'close', tabId });
    const next = await call({ command: 'open', url: origin + '/' });
    const cookie = await app.evaluate(
      (_e, id) =>
        (globalThis as any).fixture.runtime.pages
          .get(id)
          .contents.executeJavaScript('document.cookie'),
      next.tabId,
    );
    expect(cookie).toContain('session=work');
    await call({ command: 'close', tabId: next.tabId! });
    await app.evaluate(() =>
      (globalThis as any).fixture.workspace.manage({
        action: 'preferences',
        values: { profile: 'temporary' },
      }),
    );
    const temp = await call({ command: 'open', url: origin + '/' });
    expect(
      await app.evaluate(
        (_e, id) =>
          (globalThis as any).fixture.runtime.pages
            .get(id)
            .contents.executeJavaScript('document.cookie'),
        temp.tabId,
      ),
    ).toBe('');
    await app.evaluate(
      (_e, id) =>
        (globalThis as any).fixture.runtime.pages
          .get(id)
          .contents.executeJavaScript(
            'const code = document.createElement("input"); code.autocomplete = "one-time-code"; document.body.append(code);',
          ),
      temp.tabId,
    );
    expect((await call({ command: 'snapshot', tabId: temp.tabId! })).status).toBe('DENIED');
    expect(
      await app.evaluate(
        (_e, id) => (globalThis as any).fixture.runtime.pages.get(id).paused,
        temp.tabId,
      ),
    ).toBe(true);
    await app.evaluate(
      (_e, id) =>
        (globalThis as any).fixture.workspace.manage({ action: 'page', operation: 'close', id }),
      temp.tabId,
    );
  } finally {
    try {
      await application?.close();
    } finally {
      web.closeAllConnections();
      await new Promise<void>((r) => web.close(() => r()));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
});
