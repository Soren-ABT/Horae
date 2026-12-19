import { expect, test, type ElectronApplication } from '@playwright/test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startBrowserWorkspace } from './fixtures/start-browser-workspace.js';
import type { BrowserCommand, BrowserToolResult } from '../../packages/contracts/src/browser.js';

test('waits for a rendered result without repeating a submission, and reports incomplete scans', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-wait-'));
  let submissions = 0;
  const server = createServer((req, res) => {
    if (req.url === '/submit' && req.method === 'POST') {
      submissions++;
      setTimeout(() => res.end('done'), 400);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<button id="save">Save</button><div id="status">Editing</div>
      <button id="report" disabled>Report</button>
      <details><summary>Summary text</summary><div>Collapsed content</div></details>
      <div id="group" aria-disabled="true"><span id="draftHost"></span></div>
      <script>
      draftHost.attachShadow({mode:'open'}).innerHTML = '<button>Draft</button>';
      save.onclick = async () => {
        await fetch('/submit', {method:'POST'});
        document.getElementById('status').innerHTML = '<span>Sa</span><span>ved</span>';
        report.disabled = false;
        group.removeAttribute('aria-disabled');
        history.replaceState(null, '', '/done');
      };
      </script>`);
  });
  let app: ElectronApplication | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('No fixture address');
    const origin = 'http://127.0.0.1:' + addr.port;
    app = await startBrowserWorkspace(root);
    const client = app;
    const call = (cmd: BrowserCommand): Promise<BrowserToolResult> =>
      client.evaluate((_e, { cmd, origin }) => (globalThis as any).fixture.command(cmd, origin), {
        cmd,
        origin,
      });
    const open = await call({ command: 'open', url: origin + '/' });
    const tabId = open.tabId!;
    // The address bar canonicalizes the root slash; a different port is a different origin.
    expect(
      (
        await call({
          command: 'wait',
          tabId,
          condition: { kind: 'url', match: 'exact', url: origin },
        })
      ).status,
    ).toBe('OK');
    expect(
      (
        await call({
          command: 'wait',
          tabId,
          timeoutMs: 250,
          condition: { kind: 'url', match: 'prefix', url: 'http://127.0.0.1' },
        })
      ).status,
    ).toBe('TIMEOUT');
    for (const condition of [
      { kind: 'text', text: 'Summary text', state: 'present' },
      { kind: 'text', text: 'Collapsed content', state: 'absent' },
      { kind: 'element', role: 'button', name: 'Draft', state: 'visible' },
    ] as const) {
      const result = await call({ command: 'wait', tabId, condition, timeoutMs: 1000 });
      expect(result.status, result.message ?? '').toBe('OK');
    }
    const draftEnabled = {
      kind: 'element',
      role: 'button',
      name: 'Draft',
      state: 'enabled',
    } as const;
    expect(
      await call({ command: 'wait', tabId, condition: draftEnabled, timeoutMs: 400 }),
    ).toMatchObject({ status: 'TIMEOUT' });
    const snapshot = await call({ command: 'snapshot', tabId });
    const ref = /\[(e\d+)\] button "Save"/.exec(snapshot.text!)![1]!;
    expect((await call({ command: 'click', tabId, ref })).status).toBe('OK');
    for (const condition of [
      { kind: 'text', text: 'Saved', state: 'present' },
      { kind: 'element', role: 'button', name: 'Report', state: 'enabled' },
      draftEnabled,
      { kind: 'url', url: origin + '/done', match: 'exact' },
    ] as const) {
      const result = await call({
        command: 'wait',
        tabId,
        condition,
        timeoutMs: 3500,
        stableForMs: 120,
      });
      expect(result.status, result.message ?? '').toBe('OK');
    }
    expect(submissions).toBe(1);
    await client.evaluate(
      (_e, id) =>
        (globalThis as any).fixture.runtime.pages
          .get(id)
          .contents.executeJavaScript("document.body.append('x'.repeat(25000))"),
      tabId,
    );
    const incomplete = await call({
      command: 'wait',
      tabId,
      condition: { kind: 'text', text: 'Missing', state: 'absent' },
      timeoutMs: 800,
    });
    expect(incomplete).toMatchObject({
      status: 'TIMEOUT',
      message: expect.stringContaining('扫描达到上限'),
    });
    const pending = call({
      command: 'wait',
      tabId,
      condition: { kind: 'text', text: 'Never', state: 'present' },
      timeoutMs: 5000,
    });
    await client.evaluate((_e, id) => {
      const f = (globalThis as any).fixture;
      f.runtime.take(f.runtime.pages.get(id));
    }, tabId);
    expect((await pending).status).toBe('DENIED');
  } finally {
    await app?.close();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
});
