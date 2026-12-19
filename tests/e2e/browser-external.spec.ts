import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type ElectronApplication,
} from '@playwright/test';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { startBrowserWorkspace } from './fixtures/start-browser-workspace.js';
import type { BrowserCommand, BrowserToolResult } from '../../packages/contracts/src/browser.js';
const exec = promisify(execFile);
const extension = 'ancdnimanklbgaoncfnnjffilpojagnn';

for (const source of ['chrome', 'edge'] as const) {
  test('shares and revokes exactly one tab in installed ' + source, async () => {
    test.skip(
      process.platform !== 'win32' || process.env.HORAE_TEST_BROWSER_CONNECTOR !== '1',
      'Opt in to isolated native messaging registration on Windows',
    );
    test.setTimeout(90000);
    const root = await mkdtemp(join(tmpdir(), 'horae-browser-connection-'));
    const hostName = 'com.horae.acceptance_' + randomUUID().replaceAll('-', '') + '.' + source;
    const vendor = source === 'chrome' ? 'Google\\Chrome' : 'Microsoft\\Edge';
    const key = 'HKCU\\Software\\' + vendor + '\\NativeMessagingHosts\\' + hostName;
    const registry = join(process.env.SystemRoot!, 'System32', 'reg.exe');
    const appAssets = resolve('apps/desktop/browser-assets');
    const web = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<title>Selected fixture</title><button onclick="document.title=this.textContent">Fixture button</button><div>' +
          (req.url === '/other' ? 'Other tab marker' : 'Shared tab marker') +
          '</div>',
      );
    });
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    const address = web.address();
    if (!address || typeof address === 'string') throw Error('fixture server');
    const origin = 'http://127.0.0.1:' + address.port;
    let app: ElectronApplication | undefined,
      ctx: BrowserContext | undefined,
      registered = false;
    try {
      app = await startBrowserWorkspace(root, true);
      const service = app;
      const dir = join(root, 'profile', source),
        manifest = join(dir, 'test-host.json'),
        exe = join(dir, 'bridge.exe');
      await exec(
        join(process.env.SystemRoot!, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
        ['/nologo', '/target:exe', '/out:' + exe, join(appAssets, 'native/BrowserBridge.cs')],
        { windowsHide: true },
      );
      await writeFile(
        manifest,
        JSON.stringify({
          name: hostName,
          description: 'Temporary Horae acceptance host',
          path: exe,
          type: 'stdio',
          allowed_origins: ['chrome-extension://' + extension + '/'],
        }),
      );
      const extDir = join(root, 'extension');
      await cp(join(appAssets, 'connector'), extDir, { recursive: true });
      const worker = join(extDir, 'worker.js'),
        original = await readFile(worker, 'utf8');
      expect(original.split("'com.horae.' + source")).toHaveLength(2);
      await writeFile(worker, original.replace("'com.horae.' + source", JSON.stringify(hostName)));
      await exec(registry, ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifest], {
        windowsHide: true,
      });
      registered = true;
      ctx = await chromium.launchPersistentContext(join(root, 'browser'), {
        channel: source === 'edge' ? 'msedge' : 'chrome',
        headless: true,
        chromiumSandbox: true,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: ['--enable-unsafe-extension-debugging'],
      });
      const browser = ctx.browser()!;
      const protocol = await browser.newBrowserCDPSession();
      const { id } = await protocol.send('Extensions.loadUnpacked', { path: extDir });
      expect(id).toBe(extension);
      const target = ctx.pages()[0] ?? (await ctx.newPage());
      await target.goto(origin + '/target');
      const others = await ctx.newPage();
      await others.goto(origin + '/other');
      const popup = await ctx.newPage();
      await popup.goto('chrome-extension://' + extension + '/popup.html');
      await target.bringToFront();
      const targets = await protocol.send('Target.getTargets', { filter: [{ type: 'tab' }] });
      const pageSession = await ctx.newCDPSession(target);
      const current = (await pageSession.send('Target.getTargetInfo')).targetInfo;
      const tabTarget =
        targets.targetInfos.find((t) => t.url === target.url()) ??
        targets.targetInfos.find((t) => t.targetId === current.parentId);
      if (!tabTarget)
        throw Error(
          'Missing isolated tab target: ' +
            JSON.stringify(targets.targetInfos.map((t) => [t.type, t.url, t.targetId])) +
            ' page ' +
            JSON.stringify(current),
        );
      await protocol.send('Extensions.triggerAction', {
        id: extension,
        targetId: tabTarget.targetId,
      });
      await popup.evaluate(() => document.querySelector<HTMLButtonElement>('#share')!.click());
      const read = () =>
        service.evaluate(() => (globalThis as any).fixture.workspace.view().connections);
      await expect
        .poll(async () =>
          (await read())
            .filter((c: any) => c.source === source)
            .flatMap((c: any) => c.tabs)
            .map((t: any) => t.url),
        )
        .toEqual([origin + '/target']);
      const peer = (await read()).find((c: any) => c.source === source && c.tabs.length);
      await service.evaluate((_e, c) => (globalThis as any).fixture.workspace.manage(c), {
        action: 'share',
        source,
        profile: peer.profile,
        tab: peer.tabs[0].id,
        task: 'fixture',
      });
      const call = (cmd: BrowserCommand): Promise<BrowserToolResult> =>
        service.evaluate(
          (_e, { cmd, origin }) => (globalThis as any).fixture.command(cmd, origin),
          { cmd, origin },
        );
      const opened = await call({ command: 'open', url: origin + '/target', source });
      expect(opened.status, opened.message ?? '').toBe('OK');
      const tabId = opened.tabId!,
        snapshot = await call({ command: 'snapshot', tabId });
      expect(snapshot.text).toContain('Shared tab marker');
      expect(snapshot.text).not.toContain('Other tab marker');
      const ref = /\[(e\d+)\] button "Fixture button"/.exec(snapshot.text!)![1]!;
      await target.evaluate(() => {
        const cover = document.createElement('div');
        cover.id = 'fixture-cover';
        cover.style.cssText = 'position:fixed;inset:0;background:white';
        document.body.append(cover);
      });
      const blocked = await call({ command: 'click', tabId, ref });
      expect(blocked.status, blocked.message ?? '').not.toBe('OK');
      expect(blocked.message).toContain('遮挡');
      await expect(target).toHaveTitle('Selected fixture');
      await target.locator('#fixture-cover').evaluate((cover) => cover.remove());
      expect((await call({ command: 'click', tabId, ref })).status).toBe('OK');
      await expect(target).toHaveTitle('Fixture button');
      const waited = await call({
        command: 'wait',
        tabId,
        condition: { kind: 'element', role: 'button', name: 'Fixture button', state: 'enabled' },
        timeoutMs: 3500,
        stableForMs: 120,
      });
      expect(waited.status, waited.message ?? '').toBe('OK');
      expect(
        (
          await call({
            command: 'wait',
            tabId,
            condition: { kind: 'text', text: 'Other tab marker', state: 'present' },
            timeoutMs: 600,
          })
        ).status,
      ).toBe('TIMEOUT');
      await expect(others).toHaveTitle('Selected fixture');
      await popup.evaluate(() => document.querySelector<HTMLButtonElement>('#release')!.click());
      await expect.poll(async () => (await read()).flatMap((c: any) => c.tabs).length).toBe(0);
      expect((await call({ command: 'snapshot', tabId })).status).toBe('DENIED');
    } finally {
      try {
        await ctx?.close();
        await app?.close();
      } finally {
        if (registered) {
          const current = await exec(registry, ['query', key, '/ve'], { windowsHide: true });
          if (current.stdout.includes(join(root, 'profile', source, 'test-host.json')))
            await exec(registry, ['delete', key, '/f'], { windowsHide: true });
        }
        web.closeAllConnections();
        await new Promise<void>((r) => web.close(() => r()));
        await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
      }
    }
  });
}
