import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCommand, BrowserCommandEnvelope } from '../packages/contracts/src/browser.js';

import { browserResult, truncateUtf8 } from '../apps/desktop/src/main/browser/browser-result.js';
import { BROWSER_LIMITS } from '../packages/contracts/src/browser.js';

it('returns a successful bounded snapshot when JSON escaping expands page text on the wire', () => {
  const source = '界\u0001"🌍'.repeat(3000);
  const result = browserResult(
    { command: 'snapshot', tabId: 't1' },
    { status: 'OK', text: source },
  );
  expect(result.status).toBe('OK');
  expect(result.truncated).toBe(true);
  expect(source.startsWith(result.text!)).toBe(true);
  expect(result.bytes).toBe(Buffer.byteLength(result.text!));
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(BROWSER_LIMITS.resultBytes);
});

it('keeps complete UTF-8 characters within every browser result byte limit', () => {
  const source = 'A中🌍B';
  for (let limit = 0; limit <= Buffer.byteLength(source); limit++) {
    const bounded = truncateUtf8(source, limit);
    expect(Buffer.byteLength(bounded.text)).toBeLessThanOrEqual(limit);
    expect(source.startsWith(bounded.text)).toBe(true);
    expect(bounded.truncated).toBe(bounded.text !== source);
  }
});

const state = vi.hoisted(() => ({ sessions: [] as Array<Record<string, unknown>> }));

vi.mock('electron', () => {
  class FakeWebContents {
    id = 1;
    url = '';
    title = '';
    destroyed = false;
    handlers = new Map<string, Array<(...args: any[]) => void>>();
    debugger = {
      attached: false,
      commands: [] as Array<{ method: string; params: unknown }>,
      isAttached: () => this.debugger.attached,
      detach: () => {
        this.debugger.attached = false;
      },
      attach: () => {
        this.debugger.attached = true;
      },
      sendCommand: async (method: string, params: unknown) => {
        this.debugger.commands.push({ method, params });
        if (method === 'Page.getFrameTree')
          return { frameTree: { frame: { id: 'frame', url: this.url, loaderId: 'doc' } } };
        if (method === 'Accessibility.getFullAXTree')
          return {
            nodes: [{ role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 3 }],
          };
        if (method === 'DOM.describeNode') return { node: { attributes: [] } };
        if (method === 'Runtime.evaluate') return { result: { value: 'Hello page' } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 2 };
        return {};
      },
    };
    on(event: string, listener: (...args: any[]) => void) {
      const list = this.handlers.get(event) ?? [];
      list.push(listener);
      this.handlers.set(event, list);
    }
    once(event: string, fn: (...args: any[]) => void) {
      this.on(event, fn);
    }
    close() {
      this.destroyed = true;
      for (const cb of this.handlers.get('destroyed') ?? []) cb();
    }
    async insertCSS() {
      return 'test-css';
    }
    async removeInsertedCSS() {}
    async executeJavaScriptInIsolatedWorld() {
      return false;
    }
    setWindowOpenHandler() {}
    setUserAgent() {}
    isDestroyed() {
      return this.destroyed;
    }
    getURL() {
      return this.url;
    }
    getTitle() {
      return this.title;
    }
    async loadURL(url: string) {
      this.url = url;
      this.title = 'Example';
    }
    async executeJavaScript(script: string) {
      if (script.includes('document.body')) {
        return {
          url: this.url,
          title: this.title,
          elements: ['[e1] button "Go"'],
          text: 'Hello page',
        };
      }
      if (script.includes('window.scrollBy')) return { scrollY: 120, height: 1000 };
      return { ok: true };
    }
    async capturePage() {
      return { toPNG: () => Buffer.from('fake-png') };
    }
  }
  class FakeView {
    webContents = new FakeWebContents();
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      this.bounds = bounds;
    }
  }
  class FakeWindow {
    contentView = { addChildView: () => {} };
    handlers = new Map<string, Array<(...args: any[]) => void>>();
    destroyed = false;
    title = '';
    show = vi.fn();
    constructor(public options: Record<string, unknown>) {}
    on(event: string, listener: (...args: any[]) => void) {
      const list = this.handlers.get(event) ?? [];
      list.push(listener);
      this.handlers.set(event, list);
    }
    getContentSize() {
      return [1180, 820];
    }
    setTitle(title: string) {
      this.title = title;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      for (const listener of this.handlers.get('closed') ?? []) listener();
    }
  }
  return {
    BaseWindow: FakeWindow,
    WebContentsView: FakeView,
    session: {
      fromPartition: () => {
        const record: Record<string, unknown> = {
          permission: null,
          check: null,
          device: null,
          display: null,
          downloads: 0,
        };
        state.sessions.push(record);
        return {
          setPermissionRequestHandler: (handler: unknown) => {
            record.permission = handler;
          },
          setPermissionCheckHandler: (handler: unknown) => {
            record.check = handler;
          },
          setDevicePermissionHandler: (handler: unknown) => {
            record.device = handler;
          },
          setDisplayMediaRequestHandler: (handler: unknown) => {
            record.display = handler;
          },
          on: (event: string, listener: (...args: any[]) => void) => {
            if (event === 'will-download') record.downloadListener = listener;
          },
        };
      },
    },
  };
});

const { BrowserHost } = await import('../apps/desktop/src/main/browser/browser-host.js');

const roots: string[] = [];
afterEach(() => {
  state.sessions.splice(0);
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function envelope(
  command: BrowserCommand,
  origins = ['https://example.com'],
): BrowserCommandEnvelope {
  return {
    id: 'request-' + Math.random().toString(36).slice(2),
    taskId: 'task-1',
    call: { name: 'browser.control', arguments: command },
    origins,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

function host() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-browser-host-'));
  roots.push(directory);
  const settle = vi.fn();
  const controller = { browserClaim: vi.fn(), browserSettle: settle };
  return { instance: new BrowserHost(controller as any, directory), settle, directory };
}

function execute(
  instance: InstanceType<typeof BrowserHost>,
  command: BrowserCommand,
  origins?: string[],
) {
  return (instance as any).execute(envelope(command, origins));
}

describe('detached browser host', () => {
  it('opens one window and returns a stable tab identity', async () => {
    const { instance } = host();
    const opened = await execute(instance, { command: 'open', url: 'https://example.com' });
    expect(opened.status).toBe('OK');
    expect(opened.tabId).toMatch(/^tab-[a-f0-9]{16}$/);
    expect(opened.url).toBe('https://example.com');
    expect(state.sessions[0]?.permission).toBeTypeOf('function');
    expect(state.sessions[0]?.check).toBeTypeOf('function');
    expect(state.sessions[0]?.device).toBeTypeOf('function');
    expect(state.sessions[0]?.display).toBeTypeOf('function');
    await instance.stop();
  });

  it('returns bounded snapshot text with refs', async () => {
    const { instance } = host();
    const opened = await execute(instance, { command: 'open', url: 'https://example.com' });
    const snapshot = await execute(instance, {
      command: 'snapshot',
      tabId: opened.tabId!,
    });
    expect(snapshot.status).toBe('OK');
    expect(snapshot.text).toContain('[e1] button');
    expect(snapshot.scannedBytes).toBeGreaterThan(0);
    expect(snapshot.text!.length).toBeLessThanOrEqual(24 * 1024);
    await instance.stop();
  });

  it('denies an agent command after the window leaves the granted origin', async () => {
    const { instance } = host();
    const opened = await execute(instance, { command: 'open', url: 'https://example.com' });
    const tab = (instance as any).tabs.get(opened.tabId);
    tab.view.webContents.url = 'https://evil.example/';
    const snapshot = await execute(instance, {
      command: 'snapshot',
      tabId: opened.tabId!,
    });
    expect(snapshot.status).toBe('DENIED');
    await instance.stop();
  });

  it('writes a screenshot and returns its absolute path', async () => {
    const { instance, directory } = host();
    const opened = await execute(instance, { command: 'open', url: 'https://example.com' });
    const shot = await execute(instance, {
      command: 'screenshot',
      tabId: opened.tabId!,
    });
    expect(shot.status).toBe('OK');
    expect(shot.screenshotPath).toContain(directory);
    expect(shot.screenshotPath).toMatch(/\.png$/);
    await instance.stop();
  });

  it('claims commands, executes them, and settles each result', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-browser-loop-'));
    roots.push(directory);
    const settled: any[] = [];
    let tabId: string | null = null;
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const controller = {
      browserClaim: async () => {
        if (settled.length === 0) return envelope({ command: 'open', url: 'https://example.com' });
        if (settled.length === 1 && tabId) return envelope({ command: 'close', tabId });
        return null;
      },
      browserSettle: async (input: any) => {
        settled.push(input);
        if (settled.length === 1) tabId = input.result.tabId;
        if (settled.length === 2) done();
      },
    };
    const instance = new BrowserHost(controller as any, directory);
    instance.start();
    await finished;
    await instance.stop();
    expect(settled[0].result.status).toBe('OK');
    expect(settled[0].result.tabId).toMatch(/^tab-/);
    expect(settled[1].result.status).toBe('OK');
  });

  it('closes the owned window and rejects an unknown tab', async () => {
    const { instance } = host();
    const opened = await execute(instance, { command: 'open', url: 'https://example.com' });
    const closed = await execute(instance, { command: 'close', tabId: opened.tabId! });
    expect(closed.status).toBe('OK');
    const after = await execute(instance, { command: 'snapshot', tabId: opened.tabId! });
    expect(after.status).toBe('NOT_FOUND');
    await instance.stop();
  });

  it('settles a late claim without opening a tab and drains the old host before restarting', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-browser-loop-'));
    roots.push(directory);
    const firstClaim = Promise.withResolvers<BrowserCommandEnvelope | null>();
    const secondClaim = Promise.withResolvers<BrowserCommandEnvelope | null>();
    const controller = {
      browserClaim: vi
        .fn()
        .mockReturnValueOnce(firstClaim.promise)
        .mockReturnValue(secondClaim.promise),
      browserSettle: vi.fn().mockResolvedValue(undefined),
    };
    const instance = new BrowserHost(controller, directory);
    instance.start();
    await Promise.resolve();
    const stopped = instance.stop();
    instance.start();
    await Promise.resolve();
    const claimsBeforeRelease = controller.browserClaim.mock.calls.length;
    const command = envelope({ command: 'open', url: 'https://example.com' });
    firstClaim.resolve(command);
    try {
      await stopped;
      await Promise.resolve();
      expect(claimsBeforeRelease).toBe(1);
      expect(controller.browserSettle).toHaveBeenCalledWith({
        id: command.id,
        taskId: command.taskId,
        result: expect.objectContaining({ command: 'open', status: 'DENIED' }),
      });
      expect(state.sessions).toHaveLength(0);
    } finally {
      const closing = instance.stop();
      secondClaim.resolve(null);
      await closing;
    }
  });
});
