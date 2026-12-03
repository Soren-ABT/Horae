import { mkdir, writeFile } from 'node:fs/promises';
import { annotationPdf } from '../../../../../packages/documents/src/browser-annotation.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { app, BrowserWindow, Menu, dialog, safeStorage, shell, type Session } from 'electron';
import {
  browserLinkDestination,
  type BrowserPageInput,
  type BrowserPageReply,
  type BrowserWorkspaceInput,
  type BrowserWorkspaceView,
} from '../../../../../packages/contracts/src/browser-workspace.js';
import { sideBrowserUrl } from '../../../../../packages/contracts/src/side-browser.js';
import type { BrowserRuntime, OwnedPage } from './browser-runtime.js';
import type { ExternalBrowsers } from './external-browsers.js';
import { maskedCapture } from './page-references.js';
function fillFields(origin: string, kind: string, values: Record<string, string>) {
  if (location.origin !== origin) throw Error('页面站点已改变');
  const fields = [
    ...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea'),
  ].filter((e) => !e.disabled && !e.readOnly && e.getClientRects().length);
  let count = 0;
  const set = (
    el: HTMLInputElement | HTMLTextAreaElement | undefined,
    value: string | undefined,
  ) => {
    if (!el || !value) return;
    Object.getOwnPropertyDescriptor(
      el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype,
      'value',
    )?.set?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    count++;
  };
  const pick = (selector: string) => fields.find((e) => e.matches(selector));
  if (kind === 'passwords') {
    const password = pick(
      'input[autocomplete=current-password i], input[type=password i]:not([autocomplete=new-password i])',
    );
    if (!password) return 0;
    set(
      pick('input[autocomplete=username i],input[type=email i],input[name=username i]'),
      values.username,
    );
    set(password, values.password);
  } else {
    set(pick('[autocomplete=name i],input[name=name i]'), values.name);
    set(pick('[autocomplete=email i],input[type=email i]'), values.email);
    set(pick('[autocomplete=tel i],input[type=tel i]'), values.phone);
    set(
      pick('[autocomplete=street-address i],[autocomplete=address-line1 i],[name=address i]'),
      values.address,
    );
  }
  return count;
}
export class BrowserWorkspace {
  private captures = new Map<
    string,
    { image: Electron.NativeImage; expires: number; taskId: string }
  >();
  private extensions = new Map<string, { id: string; error: string | null }>();
  private extensionChanges = new Map<string, Promise<void>>();
  constructor(
    readonly runtime: BrowserRuntime,
    readonly external: ExternalBrowsers,
    private assets: string,
  ) {
    runtime.onSession = (id, ses) => this.restoreExtensions(id, ses);
  }
  private async extension(profile: string, ses: Session, enabled: boolean) {
    const prior = this.extensionChanges.get(profile) ?? Promise.resolve();
    const current = prior.catch(() => {}).then(() => this.setExtension(profile, ses, enabled));
    this.extensionChanges.set(profile, current);
    try {
      await current;
    } finally {
      if (this.extensionChanges.get(profile) === current) this.extensionChanges.delete(profile);
    }
  }
  private async setExtension(profile: string, ses: Session, enabled: boolean) {
    const p = this.runtime.library.profile(profile);
    if (profile.startsWith('temp-')) throw Error('扩展需要持久工作身份');
    const current = this.extensions.get(profile);
    if (enabled && !current?.id) {
      try {
        const e = await ses.extensions.loadExtension(join(this.assets, 'extensions', 'outline'));
        this.extensions.set(profile, { id: e.id, error: null });
      } catch (e) {
        this.extensions.set(profile, { id: '', error: String(e) });
        throw e;
      }
    } else if (!enabled && current?.id) {
      ses.extensions.removeExtension(current.id);
      this.extensions.delete(profile);
    }
    if (enabled && !p.installedExtensions.includes('outline'))
      p.installedExtensions.push('outline');
    p.extensions = enabled ? ['outline'] : [];
    this.runtime.library.save(profile);
  }
  private restoreExtensions(profile: string, ses: Session) {
    if (this.runtime.library.profile(profile).extensions.includes('outline'))
      void this.extension(profile, ses, true).catch(() => this.runtime.changed());
  }
  view(requested?: string): BrowserWorkspaceView {
    const lib = this.runtime.library,
      profile =
        requested ?? (lib.preferences.profile === 'temporary' ? 'work' : lib.preferences.profile),
      p = lib.profile(profile);
    const peers = this.external.view();
    for (const source of ['chrome', 'edge'] as const)
      if (!peers.some((c) => c.source === source))
        peers.push({
          source,
          profile: '',
          name: '',
          connected: false,
          enabled: this.external.isEnabled(source),
          tabs: [],
        });
    return {
      preferences: { ...lib.preferences },
      profiles: lib.profiles,
      profile,
      history: p.history,
      downloads: p.downloads,
      bookmarks: p.bookmarks,
      contacts: p.contacts,
      passwords: p.passwords.map(({ id, origin, username }) => ({ id, origin, username })),
      rules: p.rules,
      pages: this.runtime.pagesView(),
      connections: peers.map((p) => ({
        ...p,
        unavailable: this.external.availability(p.source),
        bridgeConfigured: this.external.bridgeConfigured(p.source),
      })),
      externalTasks: this.external.boundTasks(),
      extensions: [
        {
          id: 'outline',
          name: '页面目录',
          installed: p.installedExtensions.includes('outline'),
          enabled: p.extensions.includes('outline'),
          permissions: ['读取当前身份网页中的标题', '存储目录设置'],
          error: this.extensions.get(profile)?.error ?? null,
        },
      ],
    };
  }
  async manage(c: BrowserWorkspaceInput) {
    const lib = this.runtime.library;
    if (c.action === 'read') return this.view(c.profile);
    let profile = 'profile' in c ? c.profile : undefined;
    if (c.action === 'preferences') {
      lib.updatePreferences(c.values);
      if (c.values.control === false)
        for (const p of this.runtime.pages.values()) if (p.taskId) this.runtime.take(p);
    } else if (c.action === 'profile') {
      profile = lib.create(c.name).id;
      lib.updatePreferences({ profile });
    } else if (c.action === 'directory') {
      const selected = await dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory'],
        title: '选择浏览器下载目录',
      });
      if (selected.filePaths[0])
        lib.updatePreferences({ downloadDirectory: selected.filePaths[0] });
    } else if (c.action === 'page') {
      const page = this.runtime.pages.get(c.id);
      if (!page) throw Error('标签已关闭');
      if (c.operation === 'takeover') {
        this.runtime.take(page);
        page.show();
      }
      if (c.operation === 'resume') {
        if (page.taskId && this.external.boundTasks().includes(page.taskId))
          throw Error('请先结束外部共享，切回 Horae');
        await this.runtime.resume(page);
      }
      if (c.operation === 'show') {
        if (page.taskId) this.runtime.take(page);
        page.show();
      }
      if (c.operation === 'close') page.close();
      if (c.operation === 'devtools') {
        if (!lib.preferences.developer) throw Error('当前页诊断已关闭');
        if (page.taskId) this.runtime.take(page);
        page.show();
        page.contents.openDevTools({ mode: 'detach' });
      }
    } else if (c.action === 'connect') await this.external.configure(c.source, c.operation);
    else if (c.action === 'share') {
      await this.external.bind(c.source, c.profile, c.tab, c.task);
      profile = undefined;
    } else if (c.action === 'returnBuiltin') {
      await this.external.release(c.task, true);
    } else {
      const p = lib.profile(c.profile);
      if (c.action === 'clear') {
        if (c.kinds.includes('storage') || c.kinds.includes('cache')) {
          const ses = this.runtime.session(p.id);
          if (c.kinds.includes('storage')) {
            for (const page of this.runtime.pages.values())
              if (page.profile === p.id && page.taskId) this.runtime.take(page);
            await ses.clearStorageData();
          }
          if (c.kinds.includes('cache')) await ses.clearCache();
        }
        if (c.kinds.includes('history')) p.history = [];
        if (c.kinds.includes('downloads'))
          p.downloads = p.downloads.filter((d) => d.state === 'progressing');
      } else if (c.action === 'rule') lib.updateRule(p.id, c.rule, c.remove);
      else if (c.action === 'bookmarks') lib.import(p.id, c.items);
      else if (c.action === 'contact') {
        p.contacts = [...p.contacts.filter((v) => v.id !== c.contact.id), c.contact];
      } else if (c.action === 'password') {
        if (!(await safeStorage.isAsyncEncryptionAvailable())) throw Error('操作系统加密暂不可用');
        const id = c.id ?? randomUUID();
        const encrypted = (await safeStorage.encryptStringAsync(c.password)).toString('base64');
        p.passwords = [
          ...p.passwords.filter((v) => v.id !== id),
          { id, origin: new URL(c.origin).origin, username: c.username, encrypted },
        ];
      } else if (c.action === 'extension') {
        if (c.id !== 'outline') throw Error('扩展不在兼容清单中');
        await this.extension(p.id, this.runtime.session(p.id), c.enabled);
      } else if (c.action === 'locate') {
        const d = p.downloads.find((v) => v.id === c.id);
        if (d) shell.showItemInFolder(d.path);
      } else if (c.action === 'remove') {
        switch (c.kind) {
          case 'history':
            p.history = p.history.filter((v) => v.id !== c.id);
            break;
          case 'downloads':
            p.downloads = p.downloads.filter((v) => v.id !== c.id || v.state === 'progressing');
            break;
          case 'bookmarks':
            p.bookmarks = p.bookmarks.filter((v) => v.url !== c.id);
            break;
          case 'contacts':
            p.contacts = p.contacts.filter((v) => v.id !== c.id);
            break;
          case 'passwords':
            p.passwords = p.passwords.filter((v) => v.id !== c.id);
            break;
          case 'extensions':
            if (c.id !== 'outline') throw Error('未知扩展');
            await this.extension(p.id, this.runtime.session(p.id), false);
            p.installedExtensions = p.installedExtensions.filter((id) => id !== c.id);
            break;
        }
      }
      lib.save(p.id);
    }
    this.runtime.changed();
    return this.view(profile);
  }
  userWindow(url: string, profile?: string) {
    const lib = this.runtime.library,
      p = lib.openIdentity(profile),
      id = randomUUID();
    const w = new BrowserWindow({
      width: 1120,
      height: 780,
      title: 'Horae · 浏览器',
      autoHideMenuBar: true,
      webPreferences: {
        session: this.runtime.session(p.id),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        enableBlinkFeatures: 'WebMCP',
      },
    });
    const wc = w.webContents;
    const page: OwnedPage = {
      id,
      profile: p.id,
      taskId: null,
      contents: wc,
      paused: false,
      origins: [],
      active: () => w.isFocused(),
      show: () => w.show(),
      close: () => w.close(),
    };
    this.runtime.register(page);
    wc.setWindowOpenHandler(({ url: next }) => {
      if (sideBrowserUrl(next)) this.userWindow(next, p.id);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e) => {
      if (!sideBrowserUrl(e.url)) e.preventDefault();
    });
    wc.on('will-redirect', (e) => {
      if (!sideBrowserUrl(e.url)) e.preventDefault();
    });
    wc.on('will-attach-webview', (e) => e.preventDefault());
    void wc.loadURL(url).catch(() => {});
    return id;
  }
  async page(c: BrowserPageInput): Promise<BrowserPageReply> {
    const lib = this.runtime.library;
    if (c.action === 'linkMenu') {
      Menu.buildFromTemplate([
        { label: '在 Horae 打开', click: () => this.userWindow(c.url) },
        { label: '在系统浏览器打开', click: () => void shell.openExternal(c.url) },
      ]).popup();
      return {};
    }
    if (c.action === 'link') {
      if (c.system || browserLinkDestination(c.url, lib.preferences) === 'system')
        await shell.openExternal(c.url);
      else if (c.standalone) this.userWindow(c.url);
      else return { url: c.url };
      return {};
    }
    if (c.action === 'extensionOptions') {
      const id = this.extensions.get(c.profile)?.id;
      if (!id || c.id !== 'outline') throw Error('请先启用扩展');
      const w = new BrowserWindow({
        width: 480,
        height: 300,
        webPreferences: {
          session: this.runtime.session(c.profile),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      await w.loadURL('chrome-extension://' + id + '/options.html');
      return {};
    }
    if (c.action === 'discardCapture') {
      this.captures.delete(c.token);
      return {};
    }
    if (c.action === 'annotate') {
      const shot = this.captures.get(c.token);
      if (!shot || shot.taskId !== c.taskId || shot.expires < Date.now())
        throw Error('批注截图已失效或属于其他任务');
      this.captures.delete(c.token);
      const size = shot.image.getSize();
      const x = Math.min(size.width - 1, Math.floor(c.rect.x * size.width)),
        y = Math.min(size.height - 1, Math.floor(c.rect.y * size.height));
      let image = shot.image.crop({
        x,
        y,
        width: Math.max(1, Math.min(size.width - x, Math.round(c.rect.width * size.width))),
        height: Math.max(1, Math.min(size.height - y, Math.round(c.rect.height * size.height))),
      });
      let dim = image.getSize();
      if (Math.max(dim.width, dim.height) > 1400)
        image = image.resize(dim.width >= dim.height ? { width: 1400 } : { height: 1400 });
      let jpeg = image.toJPEG(72);
      if (jpeg.length > 1000000) {
        image = image.resize({ width: Math.max(1, Math.floor(image.getSize().width * 0.65)) });
        jpeg = image.toJPEG(55);
      }
      dim = image.getSize();
      const dir = join(app.getPath('userData'), 'browser', 'annotations');
      await mkdir(dir, { recursive: true });
      const file = join(dir, 'Horae-browser-selection-' + c.token + '.pdf');
      await writeFile(file, annotationPdf(jpeg, dim.width, dim.height));
      const attachment = await this.runtime.prepare(c.taskId, file);
      if (!attachment) throw Error('批注附件未准备好，请重新截取');
      return { attachment };
    }
    const page = this.runtime.pages.get(c.id);
    if (!page || page.contents.isDestroyed() || (page.taskId && !page.paused))
      throw Error('请先接管目标页面');
    const wc = page.contents,
      origin = new URL(wc.getURL()).origin;
    if (c.action === 'capture') {
      if (page.taskId && page.taskId !== c.taskId) throw Error('请选择当前任务的网页');
      const url = wc.getURL();
      const image = await maskedCapture(wc),
        size = image.getSize();
      if (wc.isDestroyed() || wc.getURL() !== url || (page.taskId && !page.paused))
        throw Error('截图期间网页或控制权已改变');
      const token = randomUUID();
      for (const [key, v] of this.captures)
        if (v.expires < Date.now() || this.captures.size >= 6) this.captures.delete(key);
      this.captures.set(token, { image, taskId: c.taskId, expires: Date.now() + 10 * 60_000 });
      return { image: image.toDataURL(), width: size.width, height: size.height, token };
    }
    const p = lib.profile(page.profile);
    let values: Record<string, string>;
    if (c.kind === 'passwords') {
      const entry = p.passwords.find((v) => v.id === c.entry && v.origin === origin);
      if (!entry) throw Error('站点与已保存账号不匹配');
      values = {
        username: entry.username,
        password: (await safeStorage.decryptStringAsync(Buffer.from(entry.encrypted, 'base64')))
          .result,
      };
    } else {
      const contact = p.contacts.find((v) => v.id === c.entry);
      if (!contact) throw Error('联系人已删除');
      const answer = await dialog.showMessageBox({
        message: '将选定字段填入 ' + origin + '？',
        detail: [contact.name, contact.email, contact.phone, contact.address]
          .filter(Boolean)
          .join('\n'),
        buttons: ['填入页面', '取消'],
        defaultId: 1,
        cancelId: 1,
      });
      if (answer.response !== 0) return { filled: 0 };
      values = { ...contact };
    }
    if (page.taskId && !page.paused) throw Error('控制权已移交');
    const code =
      '(' +
      fillFields.toString() +
      ')(' +
      [origin, c.kind, values].map((v) => JSON.stringify(v)).join(',') +
      ')';
    return { filled: (await wc.executeJavaScriptInIsolatedWorld(801, [{ code }])) as number };
  }
}
