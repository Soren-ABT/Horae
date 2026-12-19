import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import { app, dialog, session, type WebContents, type DownloadItem, type Event } from 'electron';
import { browserOriginAllowed } from '../../../../../packages/contracts/src/browser.js';
import { sideBrowserUrl } from '../../../../../packages/contracts/src/side-browser.js';
import type {
  BrowserDownload,
  BrowserPageInfo,
} from '../../../../../packages/contracts/src/browser-workspace.js';
import { BrowserLibrary } from './browser-library.js';

export interface OwnedPage {
  id: string;
  profile: string;
  taskId: string | null;
  contents: WebContents;
  paused: boolean;
  origins: string[];
  show: () => void;
  close: () => void;
  active: () => boolean;
}
export class BrowserRuntime {
  readonly library: BrowserLibrary;
  onSession?: (id: string, ses: Electron.Session) => void;
  readonly pages = new Map<string, OwnedPage>();
  private readonly sessions = new Map<string, Electron.Session>();
  private readonly waits = new WeakMap<OwnedPage, AbortController>();
  private readonly media = new Map<number, Set<string>>();
  private readonly downloads = new Map<string, { item: DownloadItem; page: OwnedPage }>();
  private readonly pending = new Map<
    number,
    { url: string; resolve: (d: BrowserDownload | null) => void }
  >();
  constructor(
    root: string,
    readonly changed: () => void,
    readonly prepare: (task: string, path: string) => Promise<string | null>,
  ) {
    this.library = new BrowserLibrary(root);
  }
  partition(profile: string) {
    return (profile.startsWith('temp-') ? '' : 'persist:') + 'horae-work-' + profile;
  }
  session(profile: string) {
    const existing = this.sessions.get(profile);
    if (existing) return existing;
    const ses = session.fromPartition(this.partition(profile));
    ses.setPermissionCheckHandler((wc, permission, origin, details) => {
      if (permission !== 'media' || !wc) return false;
      const page = this.pageFor(wc);
      if (!page || !page.active() || (page.taskId && !page.paused)) return false;
      const requested = details.mediaType === 'video' ? 'camera' : 'microphone';
      return (
        this.media.get(wc.id)?.has(origin + '|' + requested) === true &&
        !this.library.blocked(profile, origin, requested)
      );
    });
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      const page = this.pageFor(wc);
      if (permission !== 'media' || !page || !page.active() || (page.taskId && !page.paused))
        return callback(false);
      const origin = sideBrowserUrl(details.requestingUrl);
      if (!origin || new URL(origin).origin !== new URL(wc.getURL()).origin) return callback(false);
      const kinds = ('mediaTypes' in details ? (details.mediaTypes ?? []) : []).map((t) =>
        t === 'video' ? ('camera' as const) : ('microphone' as const),
      );
      if (!kinds.length || kinds.some((kind) => this.library.blocked(profile, origin, kind)))
        return callback(false);
      const site = new URL(origin).origin;
      const grant = this.media.get(wc.id) ?? new Set<string>();
      for (const kind of kinds) {
        if (grant.has(site + '|' + kind)) continue;
        const choice = dialog.showMessageBoxSync({
          type: 'question',
          message: site + ' 请求使用' + (kind === 'camera' ? '摄像头' : '麦克风'),
          buttons: ['允许本页', '拒绝', '始终阻止'],
          cancelId: 1,
          defaultId: 1,
        });
        if (choice === 2)
          this.library.updateRule(profile, { pattern: site, permission: kind, decision: 'block' });
        if (choice !== 0) return callback(false);
        grant.add(site + '|' + kind);
      }
      this.media.set(wc.id, grant);
      callback(true);
    });
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler((_r, cb) => cb(null));
    ses.on('will-download', (event, item, wc) => this.onDownload(event, item, wc));
    this.sessions.set(profile, ses);
    this.onSession?.(profile, ses);
    return ses;
  }
  pageFor(wc: WebContents) {
    return [...this.pages.values()].find((p) => p.contents === wc);
  }
  register(page: OwnedPage) {
    this.pages.set(page.id, page);
    const wc = page.contents;
    const visit = () => {
      const url = sideBrowserUrl(wc.getURL());
      if (url && (!page.taskId || (!page.paused && browserOriginAllowed(url, page.origins))))
        this.library.recordVisit(page.profile, url, wc.getTitle(), page.taskId);
      this.changed();
    };
    wc.on('did-navigate', () => {
      this.media.delete(wc.id);
      visit();
    });
    wc.on('did-navigate-in-page', (_e, _url, main) => {
      if (main) visit();
    });
    wc.on('page-title-updated', visit);
    const contentsId = wc.id;
    wc.once('destroyed', () => this.release(page, contentsId));
    this.changed();
  }
  private release(page: OwnedPage, contentsId: number) {
    if (!this.pages.delete(page.id)) return;
    this.cancelWait(page);
    this.media.delete(contentsId);
    this.pending.get(contentsId)?.resolve(null);
    this.pending.delete(contentsId);
    for (const { page: owner, item } of this.downloads.values())
      if (owner === page && owner.taskId) item.cancel();
    if (
      page.profile.startsWith('temp-') &&
      ![...this.pages.values()].some((p) => p.profile === page.profile)
    ) {
      const ses = this.sessions.get(page.profile);
      this.sessions.delete(page.profile);
      void ses?.clearData().catch(() => {});
      this.library.release(page.profile);
    }
    this.changed();
  }
  pagesView(): BrowserPageInfo[] {
    return [...this.pages.values()]
      .filter((p) => !p.contents.isDestroyed())
      .map((p) => ({
        id: p.id,
        profile: p.profile,
        taskId: p.taskId,
        source: 'builtin',
        paused: p.paused,
        url: p.contents.getURL(),
        title: p.contents.getTitle(),
      }));
  }
  take(page: OwnedPage) {
    for (const owned of this.pages.values())
      if (
        (owned === page || (page.taskId && owned.taskId === page.taskId)) &&
        !owned.contents.isDestroyed()
      )
        this.pausePage(owned);
    this.changed();
  }
  private pausePage(page: OwnedPage) {
    page.paused = true;
    this.cancelWait(page);
    const pending = this.pending.get(page.contents.id);
    if (pending) {
      this.pending.delete(page.contents.id);
      pending.resolve(null);
    }
    if (page.contents.debugger.isAttached()) page.contents.debugger.detach();
    for (const { item, page: owner } of this.downloads.values())
      if (owner === page && owner.taskId) item.cancel();
  }
  waitSignal(page: OwnedPage): AbortSignal {
    if (page.paused || this.pages.get(page.id) !== page) return AbortSignal.abort();
    const current = this.waits.get(page) ?? new AbortController();
    this.waits.set(page, current);
    return current.signal;
  }
  private cancelWait(page: OwnedPage) {
    this.waits.get(page)?.abort();
    this.waits.delete(page);
  }
  async attachControls(page: OwnedPage) {
    const client = page.contents.debugger;
    if (!client.isAttached()) client.attach('1.3');
    await client.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
    if (!client.isAttached()) throw new Error('页面已由用户接管');
  }
  async resume(page: OwnedPage) {
    if (
      !this.library.preferences.control ||
      !browserOriginAllowed(page.contents.getURL(), page.origins) ||
      this.library.blocked(page.profile, page.contents.getURL(), 'browse')
    )
      throw new Error('请先为当前任务批准此站点');
    this.media.delete(page.contents.id);
    await this.attachControls(page);
    page.paused = false;
    this.changed();
  }
  private onDownload(event: Event, item: DownloadItem, wc: WebContents) {
    if (!wc || wc.isDestroyed()) return event.preventDefault();
    const page = this.pageFor(wc);
    if (!page) return event.preventDefault();
    const origin = sideBrowserUrl(wc.getURL()),
      url = sideBrowserUrl(item.getURL());
    const pending = this.pending.get(wc.id);
    const requested = pending && item.getURLChain().some((u) => u === pending.url);
    if (requested) this.pending.delete(wc.id);
    const deny = () => {
      event.preventDefault();
      if (requested) pending.resolve(null);
    };
    if (
      !origin ||
      !url ||
      this.library.blocked(page.profile, origin, 'download') ||
      (requested && page.paused)
    )
      return deny();
    const taskId = page.paused ? null : page.taskId;
    if (
      page.taskId &&
      page.paused &&
      dialog.showMessageBoxSync({
        message: '保存接管页面中的下载？',
        detail: new URL(url).origin + '\n' + item.getFilename(),
        buttons: ['保存', '取消'],
        defaultId: 1,
        cancelId: 1,
      }) !== 0
    )
      return deny();
    if (taskId) {
      if (
        !this.library.preferences.control ||
        !browserOriginAllowed(origin, page.origins) ||
        item
          .getURLChain()
          .some(
            (u) =>
              !browserOriginAllowed(u, page.origins) ||
              this.library.blocked(page.profile, u, 'download'),
          )
      )
        return deny();
      if (
        !requested &&
        dialog.showMessageBoxSync({
          type: 'question',
          message: '允许本任务下载这个文件？',
          detail: new URL(url).origin + '\n' + item.getFilename(),
          buttons: ['允许下载', '取消'],
          defaultId: 1,
          cancelId: 1,
        }) !== 0
      )
        return deny();
    }
    let name =
      basename(item.getFilename())
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/[. ]+$/, '') || 'download';
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])([.]|$)/i.test(name)) name = '_' + name;
    const directory = this.library.preferences.downloadDirectory || app.getPath('downloads');
    let path = join(directory, name);
    if (this.library.preferences.askSave) {
      const selected = dialog.showSaveDialogSync({ defaultPath: path });
      if (!selected) return deny();
      path = selected;
    } else if (
      existsSync(path) ||
      [...this.downloads.values()].some((v) => v.item.getSavePath() === path)
    )
      path = join(directory, randomUUID() + '-' + name);
    item.setSavePath(path);
    const d: BrowserDownload = {
      id: randomUUID(),
      url,
      name,
      path,
      at: new Date().toISOString(),
      taskId,
      state: 'progressing',
      received: 0,
      total: item.getTotalBytes(),
      attachment: null,
    };
    const identity = this.library.profile(page.profile);
    identity.downloads.unshift(d);
    this.library.save(page.profile);
    this.downloads.set(d.id, { item, page });
    this.changed();
    let lastUpdate = 0;
    item.on('updated', (_e, state) => {
      d.state = state;
      d.received = item.getReceivedBytes();
      d.total = item.getTotalBytes();
      if (Date.now() - lastUpdate >= 500) {
        lastUpdate = Date.now();
        this.changed();
      }
    });
    item.once('done', (_e, state) => {
      d.state = state;
      d.received = item.getReceivedBytes();
      this.downloads.delete(d.id);
      void (async () => {
        try {
          if (state === 'completed' && d.taskId && !page.paused)
            d.attachment = await this.prepare(d.taskId, path);
        } finally {
          if (!page.profile.startsWith('temp-')) this.library.save(page.profile);
          if (requested) pending.resolve(d);
          this.changed();
        }
      })().catch(() => {});
    });
  }
  async download(page: OwnedPage, url: string) {
    if (
      !browserOriginAllowed(url, page.origins) ||
      this.library.blocked(page.profile, url, 'download')
    )
      throw new Error('下载站点未获授权');
    const id = page.contents.id;
    if (this.pending.has(id)) throw new Error('此页已有下载等待处理');
    if (page.paused || !this.library.preferences.control) return null;
    const approval = dialog.showMessageBoxSync({
      type: 'question',
      message: '允许本任务下载这个文件？',
      detail: url,
      buttons: ['允许下载', '取消'],
      defaultId: 1,
      cancelId: 1,
    });
    if (approval !== 0 || page.paused || page.contents.isDestroyed()) return null;
    return new Promise<BrowserDownload | null>((resolve, reject) => {
      const wait = {
        url,
        resolve: (d: BrowserDownload | null) => {
          clearTimeout(timer);
          resolve(d);
        },
      };
      const timer = setTimeout(() => {
        if (this.pending.get(id) === wait) this.pending.delete(id);
        reject(new Error('下载尚未确认，请查看下载记录'));
      }, 60000);
      this.pending.set(id, wait);
      try {
        page.contents.downloadURL(url);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }
}
