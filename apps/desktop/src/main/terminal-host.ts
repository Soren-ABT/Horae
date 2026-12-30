import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { HoraeError } from '../../../../packages/contracts/src/index.js';
import type { NavigationProject } from '../../../../packages/contracts/src/navigation.js';
import type {
  TerminalSessionInput,
  TerminalSessionView,
} from '../../../../packages/contracts/src/terminal-session.js';
import { launchPty } from '../../../../packages/host/src/pty.js';
import type { DesktopController } from './ipc-types.js';

const OUTPUT_LIMIT = 64 * 1024;
const SESSION_LIMIT = 4;
type Open = Extract<TerminalSessionInput, { action: 'OPEN' }>;
type Scope = {
  rootPath: string;
  identity: string;
  projectRoot?: true;
  grantVersion?: number;
};
interface TerminalController extends Pick<DesktopController, 'getUserHostExec' | 'onChange'> {
  readDesktop(input: { taskId: string; limit: number }): Promise<{
    selectedConversation: { taskId: string; projectId: string | null } | null;
    navigation: {
      projects: Pick<NavigationProject, 'id' | 'primaryRootId' | 'roots' | 'deletedAt'>[] | null;
    };
  }>;
}
interface TerminalSession {
  child: Awaited<ReturnType<typeof launchPty>>;
  closed: Promise<void>;
  view: TerminalSessionView;
  scope: Scope;
  verifiedChange: number;
  checking?: Promise<boolean>;
  listeners: Set<() => void>;
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

// node-pty's Windows sessions share native ConPTY state across windows. Wait for
// the previous exit notification before closing another console. A queued shell
// can also exit on its own while we wait.
let lastWindowsExit = Promise.resolve();
function stopShell(session: TerminalSession): Promise<void> {
  const stop = async () => {
    if (session.view.state === 'RUNNING') session.child.kill();
    await session.closed;
  };
  if (process.platform !== 'win32' || session.view.state !== 'RUNNING') return stop();
  const done = lastWindowsExit.then(stop);
  // A failure belongs to this caller and must not prevent subsequent closes.
  lastWindowsExit = done.catch(() => {});
  return done;
}

/** This window owns the user-typed shell. Opening it never grants model tools host access. */
export class TerminalHost {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly opening = new Map<string, Promise<TerminalSessionView>>();
  private readonly stopping = new Map<string, { sessionId: string; done: Promise<void> }>();
  private change = 0;
  private launching = 0;
  private closed = false;
  private readonly stopObserving: () => void;

  constructor(
    private readonly controller: TerminalController,
    private readonly defaultDirectory = homedir(),
  ) {
    this.stopObserving = controller.onChange(() => {
      this.change++;
      for (const session of this.sessions.values()) void this.verify(session).catch(() => {});
    });
  }

  async handle(input: TerminalSessionInput): Promise<TerminalSessionView | null> {
    if (this.closed) throw new HoraeError('TERMINAL_CLOSED', '终端已关闭。');
    const { taskId } = input;
    if (input.action === 'OPEN') {
      const pending = this.opening.get(taskId);
      if (pending) return pending;
      const ready = this.open(input).finally(() => this.opening.delete(taskId));
      this.opening.set(taskId, ready);
      return ready;
    }
    const session = this.sessions.get(taskId);
    if (input.action === 'READ') {
      if (!session || !(await this.verify(session))) return null;
      if (
        input.waitMs &&
        input.after === session.view.outputEnd &&
        this.sessions.get(taskId) === session &&
        session.view.state === 'RUNNING'
      )
        await this.waitForOutput(session, input.waitMs);
      if (this.sessions.get(taskId) !== session || !(await this.verify(session, true))) return null;
      if (session.verifiedChange !== this.change) return this.handle(input);
      return this.snapshot(session, input.after);
    }
    if (input.action === 'CLOSE') {
      const retiring = this.stopping.get(taskId);
      if (retiring?.sessionId === input.sessionId) {
        await retiring.done;
        return null;
      }
    }
    if (session?.view.sessionId !== input.sessionId)
      throw new HoraeError('TERMINAL_NOT_FOUND', '终端会话已更换。');
    if (input.action === 'CLOSE') {
      await this.remove(session);
      return null;
    }
    if (
      !(await this.verify(session, true)) ||
      this.sessions.get(taskId) !== session ||
      session.view.state !== 'RUNNING'
    )
      throw new HoraeError('TERMINAL_CLOSED', '终端已关闭。');
    if (session.verifiedChange !== this.change) return this.handle(input);
    if (input.action === 'INPUT') session.child.write(input.text);
    else session.child.resize(input.cols, input.rows);
    return this.snapshot(session, session.view.outputEnd);
  }

  private async scope(taskId: string): Promise<Scope> {
    const { selectedConversation, navigation } = await this.controller.readDesktop({
      taskId,
      limit: 1,
    });
    if (selectedConversation?.taskId !== taskId)
      throw new HoraeError('TERMINAL_TASK_NOT_FOUND', '此聊天已不可用。');
    const projectId = selectedConversation.projectId;
    if (projectId) {
      const project = navigation.projects?.find(
        (entry) => entry.id === projectId && !entry.deletedAt,
      );
      if (!project) throw new HoraeError('TERMINAL_PROJECT_NOT_FOUND', '当前项目已不可用。');
      if (project.primaryRootId) {
        const root = project.roots.find((entry) => entry.id === project.primaryRootId);
        if (!root || !isAbsolute(root.path))
          throw new HoraeError('TERMINAL_ROOT_UNAVAILABLE', '项目主要文件夹路径无效。');
        if (root.remoteLocation)
          throw new HoraeError(
            'TERMINAL_REMOTE_ROOT',
            '项目主要文件夹位于远程设备，无法打开本机终端。',
          );
        return {
          rootPath: root.path,
          identity: JSON.stringify(['project', projectId, root.id]),
          projectRoot: true,
        };
      }
    }
    const grant = await this.grant(taskId);
    if (grant)
      return {
        rootPath: grant.rootPath,
        identity: JSON.stringify(['grant', grant.authorizationVersion]),
        grantVersion: grant.authorizationVersion,
      };
    return { rootPath: this.defaultDirectory, identity: 'default' };
  }

  private async grant(taskId: string) {
    const { taskId: owner, grant } = await this.controller.getUserHostExec({ taskId, limit: 1 });
    if (owner !== taskId || (grant && grant.taskId !== taskId))
      throw new HoraeError('TERMINAL_TASK_NOT_FOUND', '无法确认当前聊天的终端目录。');
    return grant?.state === 'ACTIVE' ? grant : null;
  }

  private async currentScope(taskId: string) {
    while (!this.closed) {
      const version = this.change;
      const scope = await this.scope(taskId);
      if (version === this.change) return { scope, version };
    }
    throw new HoraeError('TERMINAL_CLOSED', '终端已关闭。');
  }

  private verify(session: TerminalSession, recheckGrant = false): Promise<boolean> {
    if (this.closed || this.sessions.get(session.view.taskId) !== session)
      return Promise.resolve(false);
    if (session.verifiedChange === this.change) {
      if (recheckGrant && session.scope.grantVersion !== undefined)
        return this.verifyFallbackGrant(session);
      return Promise.resolve(true);
    }
    return (session.checking ??= this.check(session).finally(() => {
      delete session.checking;
    }));
  }

  private async verifyFallbackGrant(session: TerminalSession) {
    const { taskId } = session.view;
    try {
      const grant = await this.grant(taskId);
      if (
        grant &&
        grant.authorizationVersion === session.scope.grantVersion &&
        grant.rootPath === session.scope.rootPath
      )
        return this.sessions.get(taskId) === session;
    } catch (error) {
      await this.remove(session);
      throw error;
    }
    await this.remove(session);
    return false;
  }

  private async check(session: TerminalSession): Promise<boolean> {
    try {
      const { scope, version } = await this.currentScope(session.view.taskId);
      if (this.sessions.get(session.view.taskId) !== session) return false;
      if (scope.rootPath === session.scope.rootPath && scope.identity === session.scope.identity) {
        session.verifiedChange = version;
        return true;
      }
    } catch (error) {
      await this.remove(session);
      throw error;
    }
    await this.remove(session);
    return false;
  }

  private async resolveStartupDirectory(scope: Scope) {
    // A fallback changes this shell's starting directory, while its project binding stays intact.
    if (await isDirectory(scope.rootPath)) return { rootPath: scope.rootPath };
    if (scope.grantVersion === undefined) {
      for (const rootPath of new Set([this.defaultDirectory, homedir()])) {
        if (rootPath === scope.rootPath || !(await isDirectory(rootPath))) continue;
        return scope.projectRoot
          ? { rootPath, unavailablePrimaryRoot: scope.rootPath }
          : { rootPath };
      }
    }
    throw new HoraeError('TERMINAL_ROOT_UNAVAILABLE', '无法打开终端目录：' + scope.rootPath);
  }

  private async open(input: Open): Promise<TerminalSessionView> {
    const { taskId } = input;
    const retiring = this.stopping.get(taskId);
    if (retiring) await retiring.done;
    const { scope, version } = await this.currentScope(taskId);
    const prior = this.sessions.get(taskId);
    if (prior) {
      if (
        prior.view.state === 'RUNNING' &&
        prior.scope.rootPath === scope.rootPath &&
        prior.scope.identity === scope.identity
      )
        return this.snapshot(prior);
      await this.remove(prior);
      return this.open(input);
    }
    for (const session of this.sessions.values()) {
      if (session.view.state !== 'RUNNING') void this.remove(session);
    }
    if (this.sessions.size + this.launching >= SESSION_LIMIT)
      throw new HoraeError('TERMINAL_LIMIT', '请先关闭一个本机终端。');
    if (this.sessions.size + this.launching + this.stopping.size >= SESSION_LIMIT) {
      await Promise.race([...this.stopping.values()].map((entry) => entry.done));
      return this.open(input);
    }
    this.launching++;
    let child: TerminalSession['child'];
    let directory: Pick<TerminalSessionView, 'rootPath' | 'unavailablePrimaryRoot'>;
    try {
      directory = await this.resolveStartupDirectory(scope);
      if (this.closed) throw new HoraeError('TERMINAL_CLOSED', '终端已关闭。');
      child = await launchPty(
        directory.rootPath,
        { columns: input.cols ?? 80, rows: input.rows ?? 24 },
        { showBanner: true, useConptyDll: true },
      );
    } finally {
      this.launching--;
    }
    const view: TerminalSessionView = {
      taskId,
      sessionId: randomUUID(),
      ...directory,
      state: 'RUNNING',
      exitCode: null,
      output: '',
      outputStart: 0,
      outputEnd: 0,
    };
    let acknowledge!: () => void;
    const closed = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const session: TerminalSession = {
      child,
      closed,
      view,
      scope,
      verifiedChange: version,
      listeners: new Set(),
    };
    this.sessions.set(taskId, session);
    const decoder = new StringDecoder('utf8');
    const data = child.onData((chunk) => {
      this.append(session, typeof chunk === 'string' ? chunk : decoder.write(chunk));
    });
    const exit = child.onExit(({ exitCode }) => {
      view.state = 'EXITED';
      view.exitCode = exitCode;
      this.append(session, decoder.end());
      data.dispose();
      exit.dispose();
      acknowledge();
    });
    if (this.closed || !(await this.verify(session))) {
      await this.remove(session);
      if (this.closed) throw new HoraeError('TERMINAL_CLOSED', '终端已关闭。');
      return this.open(input);
    }
    return this.snapshot(session);
  }

  private append(session: TerminalSession, text: string) {
    const view = session.view;
    view.outputEnd += text.length;
    view.output = (view.output + text).slice(-OUTPUT_LIMIT);
    if (/^[\uDC00-\uDFFF]/u.test(view.output)) view.output = view.output.slice(1);
    view.outputStart = view.outputEnd - view.output.length;
    for (const wake of session.listeners) wake();
  }

  private waitForOutput(session: TerminalSession, timeout: number) {
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        session.listeners.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, timeout);
      session.listeners.add(wake);
    });
  }

  private snapshot({ view }: TerminalSession, after = 0): TerminalSessionView {
    const start = after > view.outputEnd ? view.outputStart : Math.max(after, view.outputStart);
    return { ...view, outputStart: start, output: view.output.slice(start - view.outputStart) };
  }

  private async remove(session: TerminalSession) {
    const { taskId, sessionId } = session.view;
    if (this.sessions.get(taskId) !== session) return this.stopping.get(taskId)?.done;
    this.sessions.delete(taskId);
    for (const wake of session.listeners) wake();
    const done = stopShell(session).finally(() => this.stopping.delete(taskId));
    this.stopping.set(taskId, { sessionId, done });
    return done;
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      this.stopObserving();
    }
    for (const session of this.sessions.values()) void this.remove(session);
    await Promise.allSettled(this.opening.values());
    await Promise.all([...this.stopping.values()].map((entry) => entry.done));
  }
}
