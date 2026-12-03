import { expect, it, vi } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { BrowserCommand, BrowserCommandEnvelope } from '../packages/contracts/src/browser.js';
vi.mock('electron', () => ({ dialog: {}, nativeImage: {}, shell: {} }));
import { ExternalBrowsers } from '../apps/desktop/src/main/browser/external-browsers.js';
import { BrowserRuntime } from '../apps/desktop/src/main/browser/browser-runtime.js';

const compiler = join(
  process.env.SystemRoot ?? 'C:/Windows',
  'Microsoft.NET/Framework64/v4.0.30319/csc.exe',
);
const assets = resolve('apps/desktop/browser-assets');
const origin = 'https://work.example';
const extension = 'chrome-extension://ancdnimanklbgaoncfnnjffilpojagnn/';
function command(args: BrowserCommand): BrowserCommandEnvelope {
  return {
    id: 'test',
    taskId: 'task',
    call: { name: 'browser.control', arguments: args },
    origins: [origin],
    authorizationVersion: 2,
    deadlineAt: new Date(Date.now() + 45000).toISOString(),
  };
}
function frame(value: object) {
  const content = Buffer.from(JSON.stringify(value)),
    len = Buffer.alloc(4);
  len.writeUInt32LE(content.length);
  return Buffer.concat([len, content]);
}

it.skipIf(process.platform !== 'win32' || !existsSync(compiler))(
  'transports selected-tab commands through the compiled Windows native host and stops on unshare',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-native-'));
    const runtime = new BrowserRuntime(
      root,
      () => {},
      async () => null,
    );
    const external = new ExternalBrowsers(runtime, root, assets);
    let proc: ReturnType<typeof spawn> | undefined;
    try {
      await external.start();
      const exe = join(root, 'edge/HoraeBrowserBridge.exe');
      await promisify(execFile)(
        compiler,
        ['/nologo', '/target:exe', '/out:' + exe, join(assets, 'native/BrowserBridge.cs')],
        { windowsHide: true },
      );
      const peer = spawn(exe, [extension], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      proc = peer;
      let buffer = Buffer.alloc(0);
      peer.stdout.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
          const length = buffer.readUInt32LE(0);
          const m = JSON.parse(buffer.subarray(4, 4 + length).toString());
          buffer = buffer.subarray(4 + length);
          peer.stdin.write(
            frame({
              type: 'result',
              id: m.id,
              ok: true,
              value: {
                url: origin + '/',
                text: m.command.command === 'snapshot' ? 'Selected page only' : 'Bound',
              },
            }),
          );
        }
      });
      peer.stdin.write(
        frame({ type: 'hello', source: 'edge', profile: 'isolated', name: 'Work profile' }),
      );
      peer.stdin.write(
        frame({ type: 'tabs', tabs: [{ id: '7', title: 'Selected', url: origin + '/' }] }),
      );
      await vi.waitFor(() => expect(external.view()[0]?.tabs).toHaveLength(1), { timeout: 5000 });
      await external.bind('edge', 'isolated', '7', 'task');
      await expect(external.bind('edge', 'isolated', '7', 'other')).rejects.toThrow();
      const opened = await external.execute(command({ command: 'open', url: origin + '/' }));
      expect(opened?.status).toBe('OK');
      const tabId = opened!.tabId!;
      expect((await external.execute(command({ command: 'snapshot', tabId })))?.text).toBe(
        'Selected page only',
      );
      expect(
        (await external.execute(command({ command: 'open', source: 'builtin', url: origin + '/' })))
          ?.status,
      ).toBe('DENIED');
      expect(
        (await external.execute(command({ command: 'download', url: origin + '/file', tabId })))
          ?.status,
      ).toBe('DENIED');
      peer.stdin.write(frame({ type: 'tabs', tabs: [] }));
      await vi.waitFor(() => expect(external.view()[0]?.tabs).toHaveLength(0));
      expect((await external.execute(command({ command: 'snapshot', tabId })))?.status).toBe(
        'DENIED',
      );
      const restarted = new ExternalBrowsers(
        new BrowserRuntime(
          root,
          () => {},
          async () => null,
        ),
        root,
        assets,
      );
      expect(restarted.boundTasks()).toEqual(['task']);
      expect(restarted.activeTasks()).toEqual([]);
      expect(
        (await restarted.execute(command({ command: 'open', url: origin + '/' })))?.status,
      ).toBe('DENIED');
      await restarted.release('task', true);
      expect(await restarted.execute(command({ command: 'open', url: origin + '/' }))).toBeNull();
      await external.release('task', true);
      expect(await external.execute(command({ command: 'open', url: origin + '/' }))).toBeNull();
    } finally {
      if (proc && proc.exitCode === null) {
        const closed = once(proc, 'exit');
        proc.stdin?.end();
        await closed;
      }
      external.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    }
  },
  20000,
);
