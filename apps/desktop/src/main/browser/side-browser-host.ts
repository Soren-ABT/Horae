import type { BrowserWorkspace } from './browser-workspace.js';
import { WebContentsView, type BrowserWindow, type Rectangle } from 'electron';
import {
  sideBrowserUrl,
  sideTabShortcut,
  type SideTabShortcut,
  type SideBrowserInput,
  type SideBrowserState,
} from '../../../../../packages/contracts/src/side-browser.js';

interface SideBrowserTab {
  viewportId: string;
  view: WebContentsView;
  url: string;
  error: string | null;
  downloadBlocked: boolean;
  profile: string;
}

/** Each user-opened page owns its navigation history and an isolated in-memory session. */
export class SideBrowserHost {
  private readonly tabs = new Map<string, SideBrowserTab>();
  private visibleTab: SideBrowserTab | null = null;

  constructor(
    private readonly window: BrowserWindow,
    private readonly changed: (viewportId: string) => void,
    private readonly shortcut: (viewportId: string, shortcut: SideTabShortcut) => void,
    private readonly workspace: BrowserWorkspace,
  ) {}

  handle(input: SideBrowserInput): SideBrowserState | null {
    if (input.action === 'NAVIGATE') {
      const tab = this.tabs.get(input.viewportId) ?? this.open(input.viewportId, input.url);
      tab.error = null;
      tab.downloadBlocked = false;
      tab.url = input.url;
      // Main-frame load failures are reported by did-fail-load, including link navigation.
      void tab.view.webContents.loadURL(input.url).catch(() => {});
      return this.state(tab);
    }
    const tab = this.tabs.get(input.viewportId);
    if (!tab) return null;
    const contents = tab.view.webContents;
    switch (input.action) {
      case 'LAYOUT':
        this.layout(tab, input.bounds);
        break;
      case 'BACK':
        if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        break;
      case 'FORWARD':
        if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        break;
      case 'RELOAD':
        if (tab.error) return this.handle({ ...input, action: 'NAVIGATE', url: tab.url });
        contents.reload();
        break;
      case 'STOP':
        contents.stop();
        break;
      case 'CLOSE':
        this.closeTab(tab);
        return null;
    }
    return this.state(tab);
  }

  private open(viewportId: string, url: string): SideBrowserTab {
    const runtime = this.workspace.runtime,
      profile = runtime.library.openIdentity().id;
    const isolated = runtime.session(profile);
    const view = new WebContentsView({
      webPreferences: {
        session: isolated,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        devTools: true,
        enableBlinkFeatures: 'WebMCP',
      },
    });
    const { webContents } = view;
    const tab: SideBrowserTab = {
      viewportId,
      view,
      url,
      error: null,
      downloadBlocked: false,
      profile,
    };
    runtime.register({
      id: viewportId,
      profile,
      taskId: null,
      contents: webContents,
      origins: [],
      paused: false,
      active: () => this.visibleTab === tab && this.window.isFocused(),
      show: () => {
        this.window.show();
        this.changed(viewportId);
      },
      close: () => this.closeTab(tab),
    });
    const notify = () => {
      if (this.tabs.get(viewportId) === tab) this.changed(viewportId);
    };
    this.tabs.set(viewportId, tab);
    webContents.on('before-input-event', (event, input) => {
      if (
        input.type !== 'keyDown' ||
        input.isComposing ||
        input.alt ||
        !(input.control || input.meta) ||
        this.visibleTab !== tab ||
        !view.getVisible()
      )
        return;
      const shortcut = sideTabShortcut(input.key, input.shift);
      if (!shortcut) return;
      event.preventDefault();
      if (input.isAutoRepeat) return;
      this.window.webContents.focus();
      this.shortcut(viewportId, shortcut);
    });
    webContents.setWindowOpenHandler(({ url: next }) => {
      if (sideBrowserUrl(next)) this.workspace.userWindow(next, profile);
      return { action: 'deny' };
    });
    webContents.on('will-frame-navigate', (event) => {
      if (!sideBrowserUrl(event.url) && (event.isMainFrame || event.url !== 'about:blank'))
        event.preventDefault();
    });
    webContents.on('will-redirect', (event) => {
      if (!sideBrowserUrl(event.url)) event.preventDefault();
    });
    webContents.on('did-start-loading', () => {
      tab.error = null;
      tab.downloadBlocked = false;
      notify();
    });
    webContents.on('did-stop-loading', notify);
    webContents.on('page-title-updated', notify);
    webContents.on('did-navigate', (_event, next) => {
      tab.url = sideBrowserUrl(next) ?? tab.url;
      notify();
    });
    webContents.on('did-navigate-in-page', (_event, next, mainFrame) => {
      if (!mainFrame) return;
      tab.url = sideBrowserUrl(next) ?? tab.url;
      notify();
    });
    webContents.on('did-fail-load', (_event, code, description, next, mainFrame) => {
      if (!mainFrame || code === -3) return; // Chromium aborts the prior request during navigation.
      tab.url = sideBrowserUrl(next) ?? tab.url;
      tab.error = `无法加载网页（${description.slice(0, 100)}）`;
      view.setVisible(false);
      notify();
    });
    webContents.on('render-process-gone', () => {
      tab.error = '网页进程已退出。请重新加载。';
      view.setVisible(false);
      notify();
    });
    view.setVisible(false);
    this.window.contentView.addChildView(view);
    return tab;
  }

  private layout(tab: SideBrowserTab, bounds: Rectangle | null) {
    if (!bounds || tab.error) {
      if (this.visibleTab === tab) this.visibleTab = null;
      if (tab.view.webContents.isFocused()) this.window.webContents.focus();
      tab.view.setVisible(false);
      return;
    }
    const zoom = this.window.webContents.getZoomFactor();
    const x = Math.round(bounds.x * zoom);
    const y = Math.round(bounds.y * zoom);
    const content = this.window.getContentBounds();
    const width = Math.min(Math.floor(bounds.width * zoom), content.width - x);
    const height = Math.min(Math.floor(bounds.height * zoom), content.height - y);
    if (width <= 0 || height <= 0) return tab.view.setVisible(false);
    if (this.visibleTab && this.visibleTab !== tab) this.visibleTab.view.setVisible(false);
    this.visibleTab = tab;
    tab.view.setBounds({ x, y, width, height });
    tab.view.setVisible(true);
  }

  private state(tab: SideBrowserTab): SideBrowserState {
    const contents = tab.view.webContents;
    return {
      url: tab.url,
      title: contents.getURL() === tab.url ? contents.getTitle() : '',
      loading: contents.isLoadingMainFrame(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      error: tab.error,
      downloadBlocked: tab.downloadBlocked,
      fullAddress: this.workspace.runtime.library.preferences.fullAddress,
      profile: tab.profile,
    };
  }

  close() {
    for (const tab of this.tabs.values()) this.closeTab(tab);
  }

  private closeTab(tab: SideBrowserTab) {
    this.tabs.delete(tab.viewportId);
    if (this.visibleTab === tab) this.visibleTab = null;
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(tab.view);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
  }
}
