import { createServer, type Socket, type Server } from 'node:net';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { dialog, nativeImage, shell } from 'electron';
import {
  browserOriginAllowed,
  type BrowserCommand,
  type BrowserCommandEnvelope,
  type BrowserToolResult,
} from '../../../../../packages/contracts/src/browser.js';
import type { BrowserConnection } from '../../../../../packages/contracts/src/browser-workspace.js';
import { sideBrowserUrl } from '../../../../../packages/contracts/src/side-browser.js';
import { browserResult, truncateUtf8 } from './browser-result.js';
import type { BrowserRuntime } from './browser-runtime.js';
import { sharedTabObservation, waitForCondition } from './browser-wait.js';
type Source = 'chrome' | 'edge';
type Peer = BrowserConnection & { socket: Socket | null; capabilities: Set<string> };
type Binding = {
  peer: Peer;
  tab: string;
  alias: string;
  origin: string;
  ruleProfile: string;
  active: boolean;
  lifetime: AbortController;
  version?: number;
};
function revokeBinding(binding: Binding) {
  binding.active = false;
  binding.lifetime.abort();
}
const run = promisify(execFile);
const extensionId = 'ancdnimanklbgaoncfnnjffilpojagnn';
function writeFrame(socket: Socket, data: object) {
  const body = Buffer.from(JSON.stringify(data)),
    size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  socket.write(Buffer.concat([size, body]));
}
function reply(
  envelope: BrowserCommandEnvelope,
  status: BrowserToolResult['status'],
  text: string,
  tabId: string | null = null,
  url: string | null = null,
  shot: string | null = null,
) {
  const bounded = truncateUtf8(text, 20000);
  return browserResult(envelope.call.arguments, {
    status,
    tabId,
    url,
    text: bounded.text,
    truncated: bounded.truncated,
    screenshotPath: shot,
    message: status === 'OK' ? null : bounded.text.slice(0, 1800),
  });
}
export class ExternalBrowsers {
  private peers = new Map<string, Peer>();
  private bindings = new Map<string, Binding>();
  private bindingTasks = new Set<string>();
  private bindingTabs = new Set<string>();
  private pending = new Map<
    string,
    { socket: Socket; done: (msg: Record<string, unknown>) => void }
  >();
  private servers: Server[] = [];
  private sockets = new Set<Socket>();
  private disabled = new Set<Source>();
  private failures = new Map<Source, string>();
  bridgeConfigured(source: Source) {
    return existsSync(join(this.root, source, 'manifest.json'));
  }
  availability(source: Source) {
    return process.platform === 'win32'
      ? (this.failures.get(source) ?? null)
      : '原生连接当前支持 Windows';
  }
  constructor(
    private runtime: BrowserRuntime,
    private root: string,
    private assets: string,
  ) {
    if (existsSync(join(root, 'disabled.json')))
      this.disabled = new Set(JSON.parse(readFileSync(join(root, 'disabled.json'), 'utf8')));
  }
  async start() {
    if (process.platform !== 'win32') return;
    for (const source of ['chrome', 'edge'] as const) {
      try {
        const directory = join(this.root, source);
        await mkdir(directory, { recursive: true });
        const config = join(directory, 'connection.txt');
        const pipe =
          'horae-browser-' + createHash('sha256').update(directory).digest('hex').slice(0, 24);
        const token = existsSync(config)
          ? readFileSync(config, 'utf8').split(/\r?\n/)[1]!
          : randomBytes(32).toString('hex');
        await writeFile(config, [pipe, token, 'chrome-extension://' + extensionId].join('\n'), {
          mode: 0o600,
        });
        const server = createServer((socket) => this.accept(source, token, socket));
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen('\\\\.\\pipe\\' + pipe, resolve);
        });
        this.servers.push(server);
      } catch (error) {
        this.failures.set(
          source,
          '外部连接未就绪，' + (error instanceof Error ? error.message : '无法开启本机通道'),
        );
      }
    }
  }
  private accept(source: Source, token: string, socket: Socket) {
    let buffer = Buffer.alloc(0);
    let authenticated = false;
    let peer: Peer | undefined;
    this.sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('data', (chunk: Buffer) => {
      try {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const size = buffer.readUInt32LE(0);
          if (!size || size > 1048576) throw Error('frame');
          if (buffer.length < 4 + size) break;
          const m = JSON.parse(buffer.subarray(4, 4 + size).toString());
          buffer = buffer.subarray(4 + size);
          if (!authenticated) {
            if (m.auth !== token || this.disabled.has(source)) throw Error('auth');
            authenticated = true;
            continue;
          }
          if (m.type === 'hello') {
            if (
              m.source !== source ||
              typeof m.profile !== 'string' ||
              !/^[a-z0-9-]{1,80}$/i.test(m.profile)
            )
              throw Error('profile');
            if (peer && peer.profile !== m.profile) throw Error('profile changed');
            const key = source + '/' + m.profile;
            const old = this.peers.get(key);
            if (old?.socket && old.socket !== socket) {
              this.revokePeer(old);
              old.socket.destroy();
            }
            peer = old ?? {
              source,
              profile: m.profile,
              name: '',
              connected: true,
              enabled: true,
              capabilities: new Set<string>(),
              socket,
              tabs: [],
            };
            peer.socket = socket;
            peer.capabilities = new Set(
              ['observe', 'guardedClick'].filter(
                (capability) =>
                  Array.isArray(m.capabilities) && m.capabilities.includes(capability),
              ),
            );
            peer.connected = true;
            peer.name = String(m.name).slice(0, 100);
            this.peers.set(key, peer);
            socket.setTimeout(0);
          } else if (peer?.socket === socket && m.type === 'tabs' && Array.isArray(m.tabs)) {
            const p = peer;
            const tabs: BrowserConnection['tabs'] = [];
            for (const t of m.tabs.slice(0, 32)) {
              const url = typeof t.url === 'string' && sideBrowserUrl(t.url);
              if (!url || !/^\d{1,12}$/.test(t.id)) continue;
              const binding = [...this.bindings].find(
                ([, b]) => b.active && b.peer === p && b.tab === t.id,
              );
              tabs.push({
                id: t.id,
                title: String(t.title).slice(0, 250),
                url,
                taskId: binding?.[0] ?? null,
              });
            }
            for (const b of this.bindings.values())
              if (
                b.peer === p &&
                !tabs.some((t) => t.id === b.tab && new URL(t.url).origin === b.origin)
              )
                revokeBinding(b);
            peer.tabs = tabs;
          } else if (peer?.socket === socket && m.type === 'result') {
            const pending = this.pending.get(m.id);
            if (pending?.socket === socket) pending.done(m);
            continue;
          }
          this.runtime.changed();
        }
      } catch {
        socket.destroy();
      }
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
      if (peer?.socket === socket) {
        peer.socket = null;
        peer.connected = false;
        this.revokePeer(peer);
      }
      for (const p of this.pending.values())
        if (p.socket === socket) p.done({ error: '连接已断开，操作结果待核实' });
      this.runtime.changed();
    });
  }
  private revokePeer(peer: Peer) {
    peer.tabs = [];
    for (const b of this.bindings.values()) if (b.peer === peer) revokeBinding(b);
  }
  boundTasks() {
    return this.runtime.library.externalTasks.map(({ task }) => task);
  }
  async reconcile(task: string, version: number | null) {
    const b = this.bindings.get(task);
    if (b?.active && (version === null || (b.version !== undefined && b.version !== version)))
      await this.release(task);
  }
  view(): BrowserConnection[] {
    return [...this.peers.values()].map(({ socket, capabilities, ...peer }) => ({
      ...peer,
      enabled: !this.disabled.has(peer.source),
    }));
  }
  isEnabled(source: Source) {
    return !this.disabled.has(source);
  }
  private async request(
    peer: Peer,
    tab: string,
    task: string,
    command: object,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const conn = peer.socket;
    if (!conn || !peer.connected || this.disabled.has(peer.source)) throw Error('浏览器连接已断开');
    const id = randomUUID();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const done = (msg: Record<string, unknown>) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.pending.delete(id);
        if (msg.ok === true) resolve((msg.value ?? {}) as Record<string, unknown>);
        else reject(Error(String(msg.error ?? '操作失败')));
      };
      const abort = () => done({ error: '浏览器等待已取消' });
      const timer = setTimeout(() => done({ error: '外部浏览器未确认操作结果' }), 15000);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { socket: conn, done });
      writeFrame(conn, { type: 'request', id, tab, task, command });
    });
  }
  activeTasks() {
    return [...this.bindings].filter(([, b]) => b.active).map(([task]) => task);
  }
  async bind(source: Source, profile: string, tab: string, task: string) {
    const tasks = new Set(
      [...this.runtime.pages.values()]
        .flatMap((p) => (p.taskId ? [p.taskId] : []))
        .concat(this.activeTasks(), [...this.bindingTasks]),
    );
    if (!tasks.has(task) && tasks.size >= 3) throw Error('已达到三个活动浏览器任务的上限');
    const peer = this.peers.get(source + '/' + profile);
    const page = peer?.tabs.find((t) => t.id === tab);
    const key = source + '/' + profile + '/' + tab;
    if (
      !peer ||
      !page ||
      !peer.connected ||
      this.disabled.has(source) ||
      this.bindingTasks.has(task) ||
      this.bindingTabs.has(key) ||
      [...this.bindings].some(
        ([other, b]) => other !== task && b.active && b.peer === peer && b.tab === tab,
      )
    )
      throw Error('请从外部浏览器共享可用的目标标签');
    this.bindingTasks.add(task);
    this.bindingTabs.add(key);
    try {
      const checked = await this.request(peer, tab, task, { command: 'bind' });
      if (
        peer.socket === null ||
        !peer.tabs.some((t) => t.id === tab) ||
        !sideBrowserUrl(String(checked.url)) ||
        new URL(String(checked.url)).origin !== new URL(page.url).origin
      )
        throw Error('所选标签已经改变');
      this.runtime.library.setTaskSource(task, source);
      const old = this.bindings.get(task);
      if (old?.active) {
        revokeBinding(old);
        if (old.peer !== peer || old.tab !== tab)
          await this.request(old.peer, old.tab, task, { command: 'release' }).catch(() => {});
      }
      for (const p of this.runtime.pages.values()) if (p.taskId === task) this.runtime.take(p);
      this.bindings.set(task, {
        peer,
        tab,
        origin: new URL(page.url).origin,
        ruleProfile:
          [...this.runtime.pages.values()].find((p) => p.taskId === task)?.profile ??
          this.runtime.library.preferences.profile,
        alias: 'tab-' + randomBytes(8).toString('hex'),
        active: true,
        lifetime: new AbortController(),
      });
      page.taskId = task;
      this.runtime.changed();
    } finally {
      this.bindingTasks.delete(task);
      this.bindingTabs.delete(key);
    }
  }
  async release(task: string, backToBuiltin = false) {
    if (this.bindingTasks.has(task)) throw Error('正在移交标签，请稍后再试');
    const b = this.bindings.get(task);
    if (backToBuiltin) {
      this.runtime.library.setTaskSource(task, 'builtin');
      this.bindings.delete(task);
    }
    if (!b) {
      this.runtime.changed();
      return;
    }
    revokeBinding(b);
    await this.request(b.peer, b.tab, task, { command: 'release' }).catch(() => {});
    this.runtime.changed();
  }
  private siteBlocked(b: Binding, action: 'browse' | 'tools') {
    return (
      b.ruleProfile !== 'temporary' && this.runtime.library.blocked(b.ruleProfile, b.origin, action)
    );
  }
  private waitOnTab(
    env: BrowserCommandEnvelope,
    cmd: Extract<BrowserCommand, { command: 'wait' }>,
    b: Binding,
    valid: () => Promise<boolean>,
    signal?: AbortSignal,
  ) {
    if (!b.peer.capabilities.has('observe'))
      return reply(env, 'ERROR', '请更新并重新加载浏览器连接扩展以使用条件等待', b.alias);
    const lifetime = signal ? AbortSignal.any([signal, b.lifetime.signal]) : b.lifetime.signal;
    const bound = () =>
      b.active &&
      this.bindings.get(env.taskId) === b &&
      !this.siteBlocked(b, 'browse') &&
      !this.disabled.has(b.peer.source);
    return waitForCondition(
      cmd,
      Date.parse(env.deadlineAt),
      async (stop) => {
        const current = () => !stop.aborted && bound();
        const allowed = async () => current() && (await valid()) && current();
        if (!(await allowed())) return null;
        try {
          const value = await this.request(
            b.peer,
            b.tab,
            env.taskId,
            { command: 'observe', condition: cmd.condition },
            stop,
          );
          return (await allowed()) ? sharedTabObservation(value, b.origin) : null;
        } catch (error) {
          if (!current()) return null;
          throw error;
        }
      },
      lifetime,
    );
  }
  async execute(
    env: BrowserCommandEnvelope,
    valid: () => Promise<boolean> = async () => true,
    signal?: AbortSignal,
  ): Promise<BrowserToolResult | null> {
    const cmd = env.call.arguments;
    try {
      if (this.bindingTasks.has(env.taskId)) return reply(env, 'DENIED', '正在移交标签');
      const current = this.bindings.get(env.taskId);
      const preferred = this.runtime.library.externalTasks.find((item) => item.task === env.taskId);
      if (cmd.command === 'open' && cmd.source === 'builtin' && preferred)
        return reply(env, 'DENIED', '请在任务中结束外部共享，切回 Horae');
      if (
        cmd.command === 'open' &&
        cmd.source &&
        cmd.source !== 'builtin' &&
        (!current?.active || current.peer.source !== cmd.source)
      ) {
        const source = cmd.source;
        const options = this.view()
          .filter((p) => p.source === source && p.enabled && p.connected)
          .flatMap((p) =>
            p.tabs
              .filter((t) => !t.taskId && new URL(t.url).origin === new URL(cmd.url).origin)
              .map((t) => ({ p, t })),
          )
          .slice(0, 8);
        if (!options.length)
          return reply(env, 'DENIED', '请在指定浏览器中共享目标标签，再从任务中选择该页');
        const { response } = await dialog.showMessageBox({
          message: '选择交给本任务的标签',
          buttons: [...options.map((o) => o.p.name + ' · ' + o.t.title), '取消'],
          cancelId: options.length,
          defaultId: options.length,
        });
        const choice = options[response];
        if (!choice) return reply(env, 'DENIED', '已取消选页');
        await this.bind(source, choice.p.profile, choice.t.id, env.taskId);
      }
      const b = this.bindings.get(env.taskId);
      if (!b && !preferred) return null;
      if (!b?.active) return reply(env, 'DENIED', '外部共享已暂停，请重新选页或由用户切回内置');
      if (cmd.command === 'open' && cmd.newTab)
        return reply(env, 'DENIED', '请从外部浏览器共享新标签');
      if ('tabId' in cmd && cmd.tabId !== b.alias) return reply(env, 'NOT_FOUND', '标签已移交');
      if (cmd.command === 'close' || cmd.command === 'handoff') {
        await this.release(env.taskId);
        return reply(env, 'OK', '已结束本次共享', b.alias);
      }
      if (
        !env.origins.includes(b.origin) ||
        ('url' in cmd && !browserOriginAllowed(cmd.url, [b.origin]))
      )
        return reply(env, 'DENIED', '所选标签来源未获本任务批准');
      if (b.version !== undefined && b.version !== env.authorizationVersion) {
        await this.release(env.taskId);
        return reply(env, 'DENIED', '任务授权已变更，请重新共享');
      }
      if (env.authorizationVersion !== undefined) b.version = env.authorizationVersion;
      if (this.siteBlocked(b, 'browse')) return reply(env, 'DENIED', '此站点已被阻止');
      if (
        (cmd.command === 'click' ||
          (cmd.command === 'batch' && cmd.actions.some((step) => step.command === 'click'))) &&
        !b.peer.capabilities.has('guardedClick')
      )
        return reply(env, 'ERROR', '请更新并重新加载浏览器连接扩展以使用点击操作', b.alias);
      if (cmd.command === 'wait') return this.waitOnTab(env, cmd, b, valid, signal);
      if (cmd.command === 'download' || cmd.command === 'upload' || cmd.command === 'history')
        return reply(env, 'DENIED', '请在外部浏览器中手动完成文件或历史操作');
      if (cmd.command === 'diagnose' && !this.runtime.library.preferences.developer)
        return reply(env, 'DENIED', '当前页诊断已关闭');
      if (
        (cmd.command === 'tools' || cmd.command === 'invoke') &&
        (!this.runtime.library.preferences.siteTools || this.siteBlocked(b, 'tools'))
      )
        return reply(env, 'DENIED', '网站工具已关闭');
      const document =
        cmd.command === 'invoke'
          ? (await this.request(b.peer, b.tab, env.taskId, { command: 'info' })).document
          : undefined;
      if (
        cmd.command === 'invoke' &&
        (
          await dialog.showMessageBox({
            message: '调用 ' + b.origin + ' 的 ' + cmd.name + '？',
            detail: cmd.input,
            buttons: ['执行', '取消'],
            defaultId: 1,
            cancelId: 1,
          })
        ).response !== 0
      )
        return reply(env, 'DENIED', '已取消');
      if (!b.active) return reply(env, 'DENIED', '共享已撤销');
      if (
        Date.parse(env.deadlineAt) <= Date.now() ||
        this.bindings.get(env.taskId) !== b ||
        this.siteBlocked(b, 'browse') ||
        (cmd.command === 'invoke' &&
          (!this.runtime.library.preferences.siteTools || this.siteBlocked(b, 'tools')))
      )
        return reply(env, 'DENIED', '站点或任务授权已改变');
      const value = await this.request(b.peer, b.tab, env.taskId, {
        ...cmd,
        ...(document ? { document } : {}),
      });
      if (!b.active) return reply(env, 'DENIED', '共享已撤销');
      const url = String(value.url ?? b.origin);
      if (!browserOriginAllowed(url, [b.origin])) return reply(env, 'DENIED', '页面来源已改变');
      let shot: string | null = null;
      if (cmd.command === 'screenshot' && typeof value.image === 'string') {
        shot = join(this.root, randomUUID() + '.png');
        await writeFile(
          shot,
          nativeImage.createFromDataURL('data:image/jpeg;base64,' + value.image).toPNG(),
        );
      }
      return reply(
        env,
        'OK',
        typeof value.text === 'string' ? value.text : url,
        b.alias,
        url,
        shot,
      );
    } catch (error) {
      return reply(env, 'ERROR', String(error));
    }
  }
  private openExtensionManager(source: Source, installed: boolean) {
    const relative =
      source === 'chrome'
        ? 'Google/Chrome/Application/chrome.exe'
        : 'Microsoft/Edge/Application/msedge.exe';
    const binary = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA,
    ]
      .filter((v): v is string => !!v)
      .map((base) => join(base, relative))
      .find(existsSync);
    if (!binary) throw Error('未找到该浏览器的安装位置，请手动打开扩展管理页');
    const child = spawn(
      binary,
      [source + '://extensions/' + (installed ? '?id=' + extensionId : '')],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();
  }
  async configure(source: Source, operation: 'setup' | 'manage' | 'enable' | 'disable') {
    const unavailable = this.availability(source);
    if (unavailable) throw Error(unavailable);
    if (operation === 'manage') {
      this.openExtensionManager(source, true);
      return;
    }
    if (operation !== 'setup') {
      if (operation === 'disable') {
        this.disabled.add(source);
        for (const p of this.peers.values())
          if (p.source === source) {
            this.revokePeer(p);
            p.socket?.destroy();
          }
      } else this.disabled.delete(source);
      await writeFile(join(this.root, 'disabled.json'), JSON.stringify([...this.disabled]));
      this.runtime.changed();
      return;
    }
    if (process.platform !== 'win32') throw Error('原生浏览器连接当前支持 Windows');
    const sourceFile = join(this.assets, 'native', 'BrowserBridge.cs');
    const version = createHash('sha256')
      .update(readFileSync(sourceFile))
      .digest('hex')
      .slice(0, 16);
    const dir = join(this.root, source),
      exe = join(dir, 'HoraeBrowserBridge-' + version + '.exe');
    const compiler = join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'Microsoft.NET',
      'Framework64',
      'v4.0.30319',
      'csc.exe',
    );
    if (!existsSync(exe)) {
      await run(compiler, ['/nologo', '/target:exe', '/out:' + exe, sourceFile], {
        windowsHide: true,
      });
    }
    const manifest = join(dir, 'manifest.json');
    await writeFile(
      manifest,
      JSON.stringify({
        name: 'com.horae.' + source,
        description: 'Horae browser connection',
        path: exe,
        type: 'stdio',
        allowed_origins: ['chrome-extension://' + extensionId + '/'],
      }),
    );
    const vendor = source === 'chrome' ? 'Google\\Chrome' : 'Microsoft\\Edge';
    await run(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'),
      [
        'add',
        'HKCU\\Software\\' + vendor + '\\NativeMessagingHosts\\com.horae.' + source,
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        manifest,
        '/f',
      ],
      { windowsHide: true },
    );
    this.runtime.changed();
    this.openExtensionManager(source, false);
    const folder = join(this.assets, 'connector');
    await shell.openPath(folder);
    await dialog.showMessageBox({
      message: '在扩展管理页启用开发者模式，选择“加载已解压的扩展”',
      detail: folder + '\n打开目标网页，点击 Horae 扩展并选择“交给 Horae”。',
    });
  }
  async close(): Promise<void> {
    for (const p of this.peers.values()) this.revokePeer(p);
    const servers = this.servers.splice(0);
    const closed = servers.map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    for (const socket of this.sockets) socket.destroy();
    await Promise.all(closed);
  }
}
