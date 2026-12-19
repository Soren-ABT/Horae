import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BaseWindow, dialog, WebContentsView } from 'electron';
import type { DesktopController } from '../../../../../packages/control/src/index.js';
import {
  BROWSER_LIMITS,
  browserOriginAllowed,
  type BrowserCommand,
  type BrowserCommandEnvelope,
  type BrowserKey,
  type BrowserToolResult,
} from '../../../../../packages/contracts/src/browser.js';

import { sideBrowserUrl } from '../../../../../packages/contracts/src/side-browser.js';
import { browserResult as result, truncateUtf8 } from './browser-result.js';
import { BrowserRuntime, type OwnedPage } from './browser-runtime.js';
import { waitInBuiltin } from './browser-wait.js';
import { PageReferences, maskedCapture } from './page-references.js';
import { documentKey, githubRead, selectHistory, siteTool } from './page-tools.js';
import type { ExternalBrowsers } from './external-browsers.js';

const WINDOW_WIDTH = 1180;
const WINDOW_HEIGHT = 820;

type BrowserHostController = Pick<DesktopController, 'browserClaim' | 'browserSettle'> &
  Partial<Pick<DesktopController, 'getUserTask'>>;

interface TabRecord extends OwnedPage {
  refs: PageReferences;
  errors: string[];
  version: number;
  id: string;
  taskId: string;
  window: BaseWindow;
  view: WebContentsView;
  origins: string[];
}

function withTimeout<T>(work: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function scrollPage(delta: number) {
  window.scrollBy(0, delta);
  return { scrollY: window.scrollY, height: document.documentElement.scrollHeight };
}

const SCROLL_SCRIPT = (delta: number) => '(' + scrollPage.toString() + ')(' + String(delta) + ')';
const PLATFORM_TOKEN =
  process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64';
const CHROME_UA =
  'Mozilla/5.0 (' +
  PLATFORM_TOKEN +
  ') AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
  process.versions.chrome +
  ' Safari/537.36';

const KEY_CODES: Record<BrowserKey, { key: string; code: string; windowsVirtualKeyCode: number }> =
  {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
    Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  };

/**
 * Owns the detached browser windows for one desktop process.
 *
 * The renderer never sees these objects. The daemon releases a command, this
 * host claims it over the same authenticated pipe used by every other desktop
 * call, and settles a validated result. A page navigation therefore has one
 * authority (the task grant) and one executor (this process).
 */
export class BrowserHost {
  private readonly tabs = new Map<string, TabRecord>();
  private readonly screenshots: string;
  readonly runtime: BrowserRuntime;
  external?: ExternalBrowsers;
  private lifecycle: AbortController | undefined;
  private loop: Promise<void> = Promise.resolve();
  private refreshing = false;
  private refreshAgain = false;

  private async authorized(task: string, version: number) {
    if (!this.controller.getUserTask) return true;
    const current = await this.controller
      .getUserTask({ taskId: task, limit: 1, latest: true })
      .catch(() => null);
    return (
      !!current &&
      current.view.task.authorizationVersion === version &&
      current.view.task.allowedCapabilities.includes('browser.control')
    );
  }
  async reconcile() {
    if (!this.controller.getUserTask) return;
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.refreshAgain = false;
        const tasks = new Set(
          [...this.tabs.values()].filter((t) => t.origins.length).map((t) => t.taskId),
        );
        for (const id of this.external?.activeTasks() ?? []) tasks.add(id);
        await Promise.all(
          [...tasks].map(async (task) => {
            const current = await this.controller.getUserTask!({
              taskId: task,
              limit: 1,
              latest: true,
            }).catch(() => null);
            const v = current?.view.task;
            const version = v?.allowedCapabilities.includes('browser.control')
              ? v.authorizationVersion
              : null;
            for (const t of this.tabs.values())
              if (t.taskId === task && t.origins.length && t.version !== version)
                this.invalidate(t);
            await this.external?.reconcile(task, version);
          }),
        );
      } while (this.refreshAgain);
    } finally {
      this.refreshing = false;
    }
  }

  constructor(
    private readonly controller: BrowserHostController,
    userData: string,
    runtime?: BrowserRuntime,
  ) {
    this.screenshots = join(userData, 'browser-screenshots');
    this.runtime =
      runtime ??
      new BrowserRuntime(
        join(userData, 'browser'),
        () => {},
        async () => null,
      );
  }

  start(): void {
    if (this.lifecycle) return;
    const lifecycle = new AbortController();
    this.lifecycle = lifecycle;
    const begin = async () => {
      try {
        await this.claimLoop(lifecycle.signal);
      } finally {
        this.closeTabs();
        if (this.lifecycle === lifecycle) this.lifecycle = undefined;
      }
    };
    this.loop = this.loop.then(begin, begin);
    void this.loop.catch(() => {});
  }

  stop(): Promise<void> {
    this.lifecycle?.abort();
    this.lifecycle = undefined;
    this.closeTabs();
    return this.loop;
  }

  private closeTabs(): void {
    for (const tab of [...this.tabs.values()]) {
      this.tabs.delete(tab.id);
      if (!tab.window.isDestroyed()) tab.window.destroy();
    }
  }

  private async claimLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let command: BrowserCommandEnvelope | null = null;
      try {
        command = await this.controller.browserClaim({ waitMs: 6_000 });
      } catch {
        if (signal.aborted) return;
        await delay(1_000);
        continue;
      }
      if (!command) {
        if (signal.aborted) return;
        await delay(15);
        continue;
      }
      const settled = signal.aborted
        ? result(command.call.arguments, { status: 'DENIED', message: '浏览器窗口正在关闭' })
        : await this.execute(command, signal);
      try {
        await this.controller.browserSettle({
          id: command.id,
          taskId: command.taskId,
          result: settled,
        });
      } catch {
        // The runner may already have timed out. A late settlement must not
        // resurrect the command or crash the host loop.
      }
    }
  }

  private tabFor(taskId: string, tabId: string): TabRecord | null {
    const tab = this.tabs.get(tabId);
    return tab && tab.taskId === taskId ? tab : null;
  }

  private tabForTask(taskId: string): TabRecord | null {
    const owned = [...this.tabs.values()].filter((tab) => tab.taskId === taskId);
    return owned.findLast((tab) => !tab.paused) ?? owned.at(-1) ?? null;
  }

  private async createTab(taskId: string, origins: string[], version: number): Promise<TabRecord> {
    const prior = this.tabForTask(taskId);
    if (
      [...this.tabs.values()].filter((p) => p.taskId === taskId).length >= 4 ||
      (!prior &&
        new Set(
          [...this.tabs.values()].map((p) => p.taskId).concat(this.external?.activeTasks() ?? []),
        ).size >= 3)
    )
      throw new Error('已达到活动浏览器任务或标签上限');
    const profile = this.runtime.library.openIdentity(prior?.profile).id;
    const ses = this.runtime.session(profile);
    const id = 'tab-' + randomHex();
    const window = new BaseWindow({
      width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT,
      minWidth: 520,
      minHeight: 360,
      title: 'Horae · 浏览器',
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
    });
    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        session: ses,
        enableBlinkFeatures: 'WebMCP',
        backgroundThrottling: false,
      },
    });
    window.contentView.addChildView(view);
    view.webContents.setUserAgent(CHROME_UA);
    const wc = view.webContents;
    const tab: TabRecord = {
      id,
      taskId,
      profile,
      version,
      window,
      view,
      contents: wc,
      origins: [...origins],
      paused: false,
      refs: new PageReferences(wc),
      errors: [],
      show: () => window.show(),
      close: () => window.destroy(),
      active: () => !window.isDestroyed() && window.isFocused(),
    };
    this.runtime.register(tab);
    wc.on('did-navigate', () => {
      tab.refs.invalidate();
      tab.errors = [];
    });
    wc.on('console-message', (event) => {
      if (!tab.paused && event.level === 'error')
        tab.errors = [...tab.errors.slice(-19), '脚本错误 · 行 ' + String(event.lineNumber)];
    });
    this.watchForVerification(tab);
    this.tabs.set(id, tab);
    const fit = () => {
      if (window.isDestroyed()) return;
      const size = window.getContentSize();
      view.setBounds({
        x: 0,
        y: 0,
        width: size[0] ?? WINDOW_WIDTH,
        height: size[1] ?? WINDOW_HEIGHT,
      });
    };
    fit();
    window.on('resize', fit);
    window.on('closed', () => {
      this.tabs.delete(id);
      if (!wc.isDestroyed()) wc.close();
    });
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (tab.paused && sideBrowserUrl(url)) void wc.loadURL(url).catch(() => {});
      else if (
        browserOriginAllowed(url, tab.origins) &&
        !this.runtime.library.blocked(profile, url, 'browse')
      )
        void this.createTab(taskId, tab.origins, tab.version)
          .then((child) => this.load(child, url))
          .catch(() => {});
      return { action: 'deny' };
    });
    view.webContents.on('will-navigate', (event, url) => {
      if (!sideBrowserUrl(url)) event.preventDefault();
      else if (
        !tab.paused &&
        (!browserOriginAllowed(url, tab.origins) ||
          this.runtime.library.blocked(profile, url, 'browse'))
      )
        event.preventDefault();
    });
    view.webContents.on('will-redirect', (event, url) => {
      if (!sideBrowserUrl(url)) event.preventDefault();
      else if (
        !tab.paused &&
        (!browserOriginAllowed(url, tab.origins) ||
          this.runtime.library.blocked(profile, url, 'browse'))
      )
        event.preventDefault();
    });
    view.webContents.on('will-attach-webview', (event) => event.preventDefault());
    view.webContents.on('page-title-updated', (_event, title) => {
      if (!window.isDestroyed()) window.setTitle('Horae · ' + (title || '浏览器'));
    });
    view.webContents.on('render-process-gone', () => {
      this.tabs.delete(id);
      if (!window.isDestroyed()) window.destroy();
    });
    view.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) {
        event.preventDefault();
        view.webContents.reload();
      } else if (input.alt && input.key === 'ArrowLeft') {
        event.preventDefault();
        if (view.webContents.navigationHistory.canGoBack())
          view.webContents.navigationHistory.goBack();
      } else if (input.alt && input.key === 'ArrowRight') {
        event.preventDefault();
        if (view.webContents.navigationHistory.canGoForward())
          view.webContents.navigationHistory.goForward();
      }
    });
    try {
      // Chromium creates a renderer on the first load; DevTools page commands need that target.
      await withTimeout(wc.loadURL('about:blank'), 5000, 'BROWSER_INITIALIZATION_TIMEOUT');
      if (tab.paused) throw new Error('页面已由用户接管');
      await withTimeout(this.runtime.attachControls(tab), 5000, 'BROWSER_INITIALIZATION_TIMEOUT');
    } catch (error) {
      if (!tab.paused) tab.close();
      throw error;
    }
    return tab;
  }

  private watchForVerification(tab: TabRecord) {
    tab.contents.on('did-finish-load', () => {
      void this.checkForHandoff(tab).catch(() => {});
    });
  }

  private async checkForHandoff(tab: TabRecord) {
    if (tab.paused || !this.ownsCurrentPage(tab, tab.origins)) return tab.paused;
    const wc = tab.contents,
      url = wc.getURL();
    const selector =
      'iframe[src*="recaptcha/api2/bframe"],iframe[src*="hcaptcha.com"][title*="challenge"],input[autocomplete="one-time-code"],form input[autocomplete="current-password"]';
    const blocked = await wc.executeJavaScriptInIsolatedWorld(801, [
      {
        code:
          'Array.from(document.querySelectorAll(' +
          JSON.stringify(selector) +
          ')).some(el=>el.getClientRects().length>0)',
      },
    ]);
    if (blocked && !wc.isDestroyed() && wc.getURL() === url && !tab.paused) {
      this.runtime.take(tab);
      tab.show();
    }
    return tab.paused;
  }

  private async execute(
    envelope: BrowserCommandEnvelope,
    signal?: AbortSignal,
  ): Promise<BrowserToolResult> {
    const started = Date.now();
    const command = envelope.call.arguments;
    try {
      if (Date.parse(envelope.deadlineAt) < Date.now())
        return result(command, { status: 'TIMEOUT', message: '命令已过期' });
      const valid = async () =>
        (await this.authorized(envelope.taskId, envelope.authorizationVersion ?? 0)) &&
        !signal?.aborted;
      if (command.command !== 'close' && !(await valid()))
        return result(command, { status: 'DENIED', message: '任务浏览器授权已撤销' });
      const ext = await this.external?.execute(envelope, valid, signal);
      if (ext) return ext;
      if (!this.runtime.library.preferences.control && command.command !== 'close')
        return result(command, { status: 'DENIED', message: '内置浏览器控制已关闭' });
      if (command.command === 'history') {
        const profile =
          this.tabForTask(envelope.taskId)?.profile ?? this.runtime.library.preferences.profile;
        if (profile === 'temporary') return result(command, { status: 'OK', text: '[]' });
        const text = await selectHistory(this.runtime, profile, command);
        return (await valid())
          ? result(command, { status: 'OK', text })
          : result(command, { status: 'DENIED' });
      }
      if (command.command === 'open') return await this.open(envelope, command, started);
      const tab = this.tabFor(envelope.taskId, command.tabId);
      if (!tab)
        return result(command, {
          status: 'NOT_FOUND',
          message: 'This tab is not open for the task.',
        });
      if (tab.version !== (envelope.authorizationVersion ?? 0)) this.invalidate(tab);
      if (
        command.command !== 'close' &&
        (tab.paused ||
          tab.version !== (envelope.authorizationVersion ?? 0) ||
          !this.ownsCurrentPage(tab, envelope.origins) ||
          this.runtime.library.blocked(tab.profile, this.currentUrl(tab), 'browse'))
      )
        return result(command, {
          status: 'DENIED',
          message: 'The page left the task browser grant; approve the new origin first.',
        });
      if (tab.paused || (command.command !== 'close' && (await this.checkForHandoff(tab))))
        return result(command, { status: 'DENIED', message: '页面由用户控制' });
      tab.origins = [...envelope.origins];
      if (command.command === 'navigate') {
        if (
          !browserOriginAllowed(command.url, envelope.origins) ||
          this.runtime.library.blocked(tab.profile, command.url, 'browse')
        )
          return result(command, { status: 'DENIED' });
        await this.load(tab, command.url);
        return this.stateResult(command, tab, started);
      }
      if (command.command === 'wait')
        return await waitInBuiltin(
          this.runtime,
          tab,
          envelope,
          command,
          async () => (await valid()) && !(await this.checkForHandoff(tab)),
          signal,
        );
      if (command.command === 'snapshot') return await this.snapshot(command, tab, started);
      if (command.command === 'click') {
        const clicked = await tab.refs.act(command.ref, tab.origins, 'click');
        if (!clicked)
          return result(command, {
            status: 'NOT_FOUND',
            message: 'The ref is not on the current page.',
          });
        return this.stateResult(command, tab, started);
      }
      if (command.command === 'type') {
        const typed = await tab.refs.act(command.ref, tab.origins, 'type', command.text);
        if (!typed)
          return result(command, { status: 'NOT_FOUND', message: '引用已失效或字段需人工填写' });
        if (command.submit) await this.press(tab, 'Enter');
        return this.stateResult(command, tab, started);
      }
      if (command.command === 'press') {
        await this.press(tab, command.key);
        return this.stateResult(command, tab, started);
      }
      if (command.command === 'scroll') {
        const delta = command.direction === 'down' ? command.pages * 600 : -command.pages * 600;
        const scrolled = (await tab.contents.executeJavaScriptInIsolatedWorld(
          801,
          [{ code: SCROLL_SCRIPT(delta) }],
          true,
        )) as {
          scrollY?: number;
        };
        return result(command, {
          status: 'OK',
          tabId: tab.id,
          url: this.currentUrl(tab),
          title: this.currentTitle(tab),
          text: 'scrollY=' + String(scrolled?.scrollY ?? 0),
          elapsedMs: Date.now() - started,
        });
      }
      if (command.command === 'handoff') {
        this.runtime.take(tab);
        tab.show();
        return result(command, { status: 'OK', tabId: tab.id, text: '等待用户交还助手' });
      }
      if (command.command === 'batch') return this.batch(envelope, tab, command);
      if (['download', 'upload', 'diagnose', 'tools', 'invoke', 'site'].includes(command.command)) {
        const text = await this.extraCommand(tab, command);
        if (tab.paused || !this.ownsCurrentPage(tab, tab.origins))
          return result(command, { status: 'DENIED' });
        const bounded = truncateUtf8(text, BROWSER_LIMITS.snapshotBytes);
        return result(command, {
          status: 'OK',
          tabId: tab.id,
          url: this.currentUrl(tab),
          text: bounded.text,
          truncated: bounded.truncated,
        });
      }
      if (command.command === 'screenshot') return await this.screenshot(command, tab, started);
      if (command.command === 'close') {
        this.tabs.delete(tab.id);
        if (!tab.window.isDestroyed()) tab.window.destroy();
        return result(command, {
          status: 'OK',
          tabId: tab.id,
          url: this.currentUrl(tab),
          title: this.currentTitle(tab),
          text: 'The browser window was closed.',
          elapsedMs: Date.now() - started,
        });
      }
      return result(command, { status: 'INVALID_REQUEST', message: 'Unknown browser command.' });
    } catch (error) {
      return result(command, {
        status: 'ERROR',
        message: (error instanceof Error ? error.message : String(error)).slice(0, 2_048),
        elapsedMs: Date.now() - started,
      });
    }
  }

  private async open(
    envelope: BrowserCommandEnvelope,
    command: Extract<BrowserCommand, { command: 'open' }>,
    started: number,
  ) {
    let tab = this.tabForTask(envelope.taskId);
    if (!browserOriginAllowed(command.url, envelope.origins))
      return result(command, { status: 'DENIED' });
    const intendedProfile = tab?.profile ?? this.runtime.library.preferences.profile;
    if (
      intendedProfile !== 'temporary' &&
      this.runtime.library.blocked(intendedProfile, command.url, 'browse')
    )
      return result(command, { status: 'DENIED', message: '此站点已阻止浏览' });
    if (tab && tab.version !== (envelope.authorizationVersion ?? 0)) this.invalidate(tab);
    if (tab?.paused) {
      for (const owned of this.tabs.values()) {
        if (
          owned.taskId !== envelope.taskId ||
          !browserOriginAllowed(this.currentUrl(owned), envelope.origins)
        )
          continue;
        owned.version = envelope.authorizationVersion ?? 0;
        owned.origins = [...envelope.origins];
      }
      this.runtime.changed();
      return result(command, {
        status: 'DENIED',
        tabId: tab.id,
        message: '站点已获任务批准，等待用户交还浏览器',
      });
    }
    if (!tab || command.newTab)
      tab = await this.createTab(
        envelope.taskId,
        envelope.origins,
        envelope.authorizationVersion ?? 0,
      );
    if (tab.paused || this.runtime.library.blocked(tab.profile, command.url, 'browse'))
      return result(command, { status: 'DENIED', message: '网页未交给助手或已被阻止' });
    tab.origins = [...envelope.origins];
    await this.load(tab, command.url);
    return this.stateResult(command, tab, started);
  }

  private invalidate(tab: TabRecord) {
    tab.origins = [];
    tab.refs.invalidate();
    this.runtime.take(tab);
  }

  private ownsCurrentPage(tab: TabRecord, origins: string[]): boolean {
    const url = this.currentUrl(tab);
    if (!url) return false;
    return browserOriginAllowed(url, origins);
  }

  private currentUrl(tab: TabRecord): string {
    return tab.view.webContents.isDestroyed() ? '' : tab.view.webContents.getURL();
  }

  private currentTitle(tab: TabRecord): string {
    return tab.view.webContents.isDestroyed() ? '' : tab.view.webContents.getTitle();
  }

  private stateResult(command: BrowserCommand, tab: TabRecord, started: number): BrowserToolResult {
    if (tab.paused)
      return result(command, { status: 'DENIED', tabId: tab.id, message: '页面正在等待人工操作' });
    if (!this.ownsCurrentPage(tab, tab.origins)) return result(command, { status: 'DENIED' });
    return result(command, {
      status: 'OK',
      tabId: tab.id,
      url: this.currentUrl(tab) || null,
      title: this.currentTitle(tab) || null,
      text: 'url=' + this.currentUrl(tab),
      elapsedMs: Date.now() - started,
    });
  }

  private async load(tab: TabRecord, url: string) {
    await withTimeout(tab.contents.loadURL(url), 30000, 'BROWSER_NAVIGATION_TIMEOUT');
    await delay(250);
  }

  private async snapshot(
    command: BrowserCommand,
    tab: TabRecord,
    started: number,
  ): Promise<BrowserToolResult> {
    const snapshot = await tab.refs.snapshot(tab.origins);
    if (tab.paused || !this.ownsCurrentPage(tab, tab.origins))
      return result(command, { status: 'DENIED' });
    const body =
      'URL: ' +
      (snapshot?.url ?? this.currentUrl(tab)) +
      '\nTITLE: ' +
      (snapshot?.title ?? this.currentTitle(tab)) +
      '\n\nInteractive elements:\n' +
      (snapshot?.elements ?? []).join('\n') +
      '\n\nPage text:\n' +
      (snapshot?.text ?? '');
    const bounded = truncateUtf8(body, BROWSER_LIMITS.snapshotBytes);
    return result(command, {
      status: 'OK',
      tabId: tab.id,
      url: snapshot?.url ?? this.currentUrl(tab),
      title: snapshot?.title ?? this.currentTitle(tab),
      text: bounded.text,
      truncated: bounded.truncated,
      scannedBytes: Math.min(Buffer.byteLength(snapshot?.text ?? ''), BROWSER_LIMITS.snapshotBytes),
      bytes: Buffer.byteLength(bounded.text),
      elapsedMs: Date.now() - started,
    });
  }

  private async screenshot(
    command: BrowserCommand,
    tab: TabRecord,
    started: number,
  ): Promise<BrowserToolResult> {
    const document = await documentKey(tab.contents);
    const image = await maskedCapture(tab.contents);
    if (
      tab.paused ||
      !this.ownsCurrentPage(tab, tab.origins) ||
      (await documentKey(tab.contents)) !== document
    )
      return result(command, { status: 'DENIED' });
    const png = image.toPNG();
    await mkdir(this.screenshots, { recursive: true });
    const path = join(this.screenshots, tab.id + '-' + Date.now() + '.png');
    await writeFile(path, png);
    return result(command, {
      status: 'OK',
      tabId: tab.id,
      url: this.currentUrl(tab),
      title: this.currentTitle(tab),
      text: 'Screenshot saved for the user.',
      screenshotPath: path,
      elapsedMs: Date.now() - started,
    });
  }

  private async batch(
    envelope: BrowserCommandEnvelope,
    tab: TabRecord,
    command: Extract<BrowserCommand, { command: 'batch' }>,
  ) {
    const version = await documentKey(tab.contents);
    const results: string[] = [];
    for (const action of command.actions) {
      if (tab.paused || (await documentKey(tab.contents)) !== version)
        return result(command, {
          status: 'DENIED',
          tabId: tab.id,
          text: '已执行 ' + results.length + ' 步，网页或控制权已改变',
        });
      const step = await this.execute({
        ...envelope,
        call: { name: 'browser.control', arguments: { ...action, tabId: tab.id } },
      });
      if (step.status !== 'OK')
        return result(command, {
          status: step.status,
          tabId: tab.id,
          message: step.message,
          text: '已执行 ' + results.length + ' 步',
        });
      results.push(step.text ?? 'OK');
    }
    const bounded = truncateUtf8(JSON.stringify(results), BROWSER_LIMITS.snapshotBytes);
    return result(command, {
      status: 'OK',
      tabId: tab.id,
      text: bounded.text,
      truncated: bounded.truncated,
    });
  }
  private async extraCommand(tab: TabRecord, command: BrowserCommand) {
    if (command.command === 'tools' || command.command === 'invoke')
      return siteTool(this.runtime, tab, command);
    if (command.command === 'site') return githubRead(tab, command.operation, command.query ?? '');
    if (command.command === 'diagnose') {
      if (!this.runtime.library.preferences.developer) throw new Error('当前页诊断已关闭');
      const snapshot = await tab.refs.snapshot(tab.origins);
      return JSON.stringify({ url: snapshot.url, controls: snapshot.elements, errors: tab.errors });
    }
    if (command.command === 'download') {
      const d = await this.runtime.download(tab, command.url);
      if (!d || d.state !== 'completed') throw new Error('下载未完成');
      return JSON.stringify({ id: d.id, name: d.name, attachment: d.attachment });
    }
    if (command.command === 'upload') {
      const url = this.currentUrl(tab),
        version = await documentKey(tab.contents);
      if (this.runtime.library.blocked(tab.profile, url, 'upload'))
        throw new Error('站点上传已阻止');
      const file = await dialog.showOpenDialog({
        title: '为 ' + new URL(url).origin + ' 选择上传文件',
        properties: ['openFile'],
      });
      if (file.canceled || !file.filePaths[0]) throw new Error('上传已取消');
      if (
        !this.runtime.library.preferences.control ||
        tab.paused ||
        (await documentKey(tab.contents)) !== version ||
        this.runtime.library.blocked(tab.profile, url, 'upload')
      )
        throw new Error('页面或授权已改变');
      if (!(await tab.refs.act(command.ref, tab.origins, 'upload', '', file.filePaths[0])))
        throw new Error('文件输入框已失效');
      return '已将选定文件填入上传框';
    }
    throw new Error('未知网页操作');
  }
  private async press(tab: TabRecord, key: BrowserKey): Promise<void> {
    const code = KEY_CODES[key];
    const base = {
      key: code.key,
      code: code.code,
      windowsVirtualKeyCode: code.windowsVirtualKeyCode,
      nativeVirtualKeyCode: code.windowsVirtualKeyCode,
    };
    await tab.view.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyDown',
      ...base,
      ...(key === 'Enter' ? { text: '\r' } : {}),
    });
    await tab.view.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp',
      ...base,
    });
  }
}

function randomHex(): string {
  return randomBytes(8).toString('hex');
}
