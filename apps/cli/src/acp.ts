import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  createDesktopController,
  type DesktopController,
} from '../../../packages/control/src/index.js';
import type { UserRunRecord, UserTaskView } from '../../../packages/contracts/src/user-task.js';
import {
  assistantPreviewAdvanced,
  clearsAssistantPreview,
} from '../../../packages/contracts/src/assistant-preview.js';
import { IdentifierSchema } from '../../../packages/contracts/src/index.js';
import { AcpError, AcpTransport, acpParams, invalidParams } from './acp-transport.js';
import { AcpApprovals } from './acp-approvals.js';
import {
  acpIntegrations,
  applyAcpGrants,
  clientCapabilities,
  clientMcpServers,
  type AcpMcpServer,
} from './acp-integrations.js';
import { acpVideoInput, readAcpPrompt } from './acp-media.js';
import type { InitialMcpGrant } from '../../../packages/contracts/src/mcp-registry.js';

type Control = Pick<
  DesktopController,
  | 'attemptCreateAndStartResourceTask'
  | 'backendTasks'
  | 'decideUserApproval'
  | 'getArtifact'
  | 'getUserApprovals'
  | 'getUserTask'
  | 'integrations'
  | 'listNavigation'
  | 'stopUserTask'
  | 'submitUserMessage'
>;
type StopReason = 'end_turn' | 'max_turn_requests' | 'cancelled' | 'refusal';
interface Session {
  cwd: string;
  after: number;
  requestedMcp: AcpMcpServer[];
  integrations?: Awaited<ReturnType<typeof acpIntegrations>>;
  active?: Turn;
}
interface Turn {
  cancel: AbortController;
  preview?: { operationId: string; nextSequence: number };
}

const MAX_SESSIONS = 64;
const POLL_MS = 350;
const whenApproval = ['WAITING_APPROVAL', 'APPROVAL_REQUIRED'];

function stopReason(run: UserRunRecord | null, cancelled: boolean): StopReason | undefined {
  if (!run || ['USER_CANCELLED', 'USER_INTERRUPTED'].includes(run.reason ?? '')) return 'cancelled';
  if (run.state === 'ACTIVE' || run.state === 'PAUSING') return;
  if (!cancelled && whenApproval.includes(run.reason ?? '')) return;
  if (cancelled) return 'cancelled';
  if (run.reason === 'STEP_LIMIT') return 'max_turn_requests';
  if (['DELIVERED', 'NEEDS_INPUT'].includes(run.reason ?? '')) return 'end_turn';
  return 'refusal';
}

function hasLiveOperation(view: UserTaskView, runId: string): boolean {
  const operations = new Set(
    view.turns.filter((turn) => turn.runId === runId).map((turn) => turn.operationId),
  );
  return view.view.operations.some(
    (item) =>
      operations.has(item.id) && (item.status === 'ADMITTED' || item.status === 'DISPATCHED'),
  );
}

function canFollow(view: UserTaskView): boolean {
  const run = view.run;
  if (!run) return false;
  if (!stopReason(run, false)) return true;
  if (run.reason !== 'STEP_LIMIT') return false;
  const turns = new Set(view.turns.filter((turn) => turn.runId === run.id).map((turn) => turn.id));
  return view.toolRequests.some(
    (tool) =>
      turns.has(tool.sourceTurnId) && (tool.state === 'QUEUED' || tool.state === 'DISPATCHED'),
  );
}

async function canonicalFolder(value: unknown): Promise<string> {
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    !isAbsolute(value) ||
    value.includes('\0')
  )
    invalidParams('Expected an absolute workspace directory.');
  const folder = await realpath(value).catch(() => undefined);
  if (!folder || !(await stat(folder).catch(() => undefined))?.isDirectory())
    invalidParams('Workspace directory is unavailable.');
  return folder;
}

export class AcpSessions {
  private readonly sessions = new Map<string, Session>();
  private initialized = false;
  private preview = false;
  private capabilities = clientCapabilities(undefined);

  constructor(
    private readonly peer: Pick<AcpTransport, 'notify' | 'request'>,
    private readonly getControl: () => Promise<Control>,
    private readonly projectId?: string,
  ) {}

  async close(): Promise<void> {
    for (const session of this.sessions.values()) session.active?.cancel.abort();
    await Promise.allSettled(
      [...this.sessions.values()].map((session) => session.integrations?.close()),
    );
    this.sessions.clear();
  }

  async dispatch(method: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    if (method === 'initialize') {
      const input = acpParams(raw);
      if (typeof input.protocolVersion !== 'number' || !Number.isSafeInteger(input.protocolVersion))
        invalidParams('Expected an ACP protocol version.');
      if (this.initialized) throw new AcpError(-32600, 'ACP is already initialized.');
      this.capabilities = clientCapabilities(input.clientCapabilities);
      this.initialized = true;
      this.preview =
        (input._meta as Record<string, unknown> | undefined)?.['horae.assistantPreview'] === true;
      return {
        protocolVersion: 1,
        agentInfo: { name: 'horae', title: 'Horae' },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: { embeddedContext: true },
        },
        authMethods: [],
        _meta: { 'horae.video': true, ...(this.preview ? { 'horae.assistantPreview': true } : {}) },
      };
    }
    if (!this.initialized) throw new AcpError(-32000, 'Initialize the ACP connection first.');
    switch (method) {
      case 'session/new':
      case 'session/load':
        return this.open(method, raw, signal);
      case 'session/prompt':
        return this.prompt(raw, signal);
      case 'session/cancel': {
        const { sessionId } = acpParams(raw);
        if (typeof sessionId === 'string') this.sessions.get(sessionId)?.active?.cancel.abort();
        return {};
      }
      default:
        throw new AcpError(-32601, 'ACP method is unavailable.');
    }
  }

  private sessionPrefix(cwd: string): string {
    const path = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
    const digest = createHash('sha256')
      .update(JSON.stringify([path, this.projectId ?? null]))
      .digest('hex');
    return `acp-${digest.slice(0, 20)}-`;
  }

  private async resolveProject(control: Control, cwd: string) {
    if (!this.projectId) return {};
    const navigation = await control.listNavigation({});
    const project = navigation.projects.find(
      (item) => item.id === this.projectId && !item.deletedAt,
    );
    const root = project?.roots.find((item) => item.id === project.primaryRootId);
    if (project && root?.snapshotId) {
      const physical = await realpath(root.path).catch(() => undefined);
      if (!physical)
        throw new AcpError(-32602, 'The configured Horae project directory is unavailable.');
      const child = relative(physical, cwd);
      if (child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child))
        return { projectId: project.id, projectRevision: project.revision };
    }
    throw new AcpError(-32602, 'The directory must be inside the project’s prepared primary root.');
  }

  private async open(method: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    const input = acpParams(raw);
    const requestedMcp = clientMcpServers(input.mcpServers);
    if (this.sessions.size >= MAX_SESSIONS) throw new AcpError(-32000, 'Session limit reached.');
    const cwd = await canonicalFolder(input.cwd);
    const control = await this.getControl();
    await this.resolveProject(control, cwd);
    const prefix = this.sessionPrefix(cwd);
    const session: Session = { cwd, after: 0, requestedMcp };
    if (method === 'session/new') {
      const sessionId = prefix + randomUUID();
      this.sessions.set(sessionId, session);
      return { sessionId };
    }
    const { sessionId } = input;
    if (
      typeof sessionId !== 'string' ||
      !sessionId.startsWith(prefix) ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId.slice(prefix.length))
    )
      invalidParams('Session ID does not belong to this workspace.');
    if (this.sessions.has(sessionId)) throw new AcpError(-32000, 'Session is already open.');
    const first = await this.read(control, sessionId, 0);
    if (!first) throw new AcpError(-32000, 'Saved session is unavailable.');
    if (this.sessions.has(sessionId) || this.sessions.size >= MAX_SESSIONS)
      throw new AcpError(-32000, 'Session is already open or the session limit was reached.');
    // Lock the session while replaying so another request cannot advance its cursor.
    const idle: Turn = { cancel: new AbortController() };
    session.active = idle;
    this.sessions.set(sessionId, session);
    try {
      await this.writeText(sessionId, 'user_message_chunk', first.root.goal);
      const current = await this.drain(control, sessionId, session, first, null, signal);
      if (current?.run && canFollow(current)) {
        const runId = current.run.id;
        // Deliver the load response before following new updates from the existing turn.
        setImmediate(() => {
          void this.follow(control, sessionId, session, idle, runId, signal)
            .catch(() => {})
            .finally(() => {
              delete session.active;
            });
        });
      } else delete session.active;
      return {};
    } catch (error) {
      this.sessions.delete(sessionId);
      throw error;
    }
  }

  private async prompt(raw: unknown, signal: AbortSignal): Promise<{ stopReason: StopReason }> {
    const input = acpParams(raw);
    const { sessionId } = input;
    if (typeof sessionId !== 'string') invalidParams('Expected a session ID.');
    const session = this.sessions.get(sessionId);
    if (!session) invalidParams('Open this session before prompting.');
    const prompt = readAcpPrompt(input.prompt);
    if (session.active) throw new AcpError(-32000, 'A turn is already active in this session.');
    const turn: Turn = { cancel: new AbortController() };
    session.active = turn;
    try {
      const control = await this.getControl();
      const project = await this.resolveProject(control, session.cwd);
      const current = await this.read(control, sessionId, session.after);
      if (current) {
        if (canFollow(current))
          throw new AcpError(
            -32000,
            'The previous Horae turn is still active. Reconnect to follow it.',
          );
        await this.drain(control, sessionId, session, current, null, signal);
      }
      signal.throwIfAborted();
      if (turn.cancel.signal.aborted) return { stopReason: 'cancelled' };
      session.integrations ??= await acpIntegrations(
        control.integrations,
        this.peer,
        sessionId,
        session.cwd,
        this.capabilities,
        session.requestedMcp,
      );
      const grants = session.integrations.grants;
      if (current) await applyAcpGrants(control.integrations, sessionId, grants);
      const video = acpVideoInput(sessionId, (current?.view.task.inputVersion ?? 0) + 1, prompt);
      if (video) await control.integrations.stageVideo(video);
      if (turn.cancel.signal.aborted) return { stopReason: 'cancelled' };
      const runId = current
        ? await this.advance(control, sessionId, current, prompt.message)
        : await this.start(control, sessionId, project, prompt.message, grants);
      return { stopReason: await this.follow(control, sessionId, session, turn, runId, signal) };
    } finally {
      delete session.active;
    }
  }

  private async start(
    control: Control,
    taskId: string,
    project: { projectId?: string; projectRevision?: number },
    goal: string,
    grants: InitialMcpGrant[],
  ): Promise<string> {
    const input = {
      requestId: randomUUID(),
      taskId,
      goal,
      ...(grants.length ? { initialMcpGrants: grants } : {}),
      ...project,
      mode: project.projectId ? ('coding' as const) : ('general' as const),
    };
    const opened = await control
      .attemptCreateAndStartResourceTask(input)
      .catch(() => control.attemptCreateAndStartResourceTask(input));
    if (opened.outcome !== 'OPENED')
      throw new AcpError(-32000, 'Horae refused to start the session: ' + opened.code);
    if (!opened.runId) throw new AcpError(-32000, 'The first Horae run could not be confirmed.');
    return opened.runId;
  }

  private async advance(control: Control, taskId: string, current: UserTaskView, message: string) {
    const task = current.view.task;
    const input = {
      submissionId: randomUUID(),
      taskId,
      message,
      intent: 'ADVANCE' as const,
      expectedInputVersion: task.inputVersion,
      expectedContractVersion: task.contractVersion,
      expectedAuthorizationVersion: task.authorizationVersion,
      expectedOwnerEpoch: task.ownerEpoch,
      expectedRunId: current.run?.id ?? null,
      runPolicy: { maxSteps: current.run?.maxSteps ?? 1 },
    };
    const { receipt } = await control
      .submitUserMessage(input)
      .catch(() => control.submitUserMessage(input));
    if (!receipt.applied?.runId)
      throw new AcpError(-32000, 'Horae did not start a new run for this message.');
    return receipt.applied.runId;
  }

  private async follow(
    control: Control,
    taskId: string,
    session: Session,
    turn: Turn,
    runId: string,
    signal: AbortSignal,
  ): Promise<StopReason> {
    const approvals = new AcpApprovals(this.peer, control, taskId);
    try {
      for (;;) {
        signal.throwIfAborted();
        const first = await this.read(control, taskId, session.after);
        if (first?.run?.id !== runId) return 'cancelled';
        const cancelled = turn.cancel.signal.aborted;
        if (cancelled && canFollow(first)) {
          approvals.close();
          await this.interrupt(control, taskId, first);
        } else {
          const current = await this.drain(control, taskId, session, first, runId, signal, turn);
          if (current?.run?.id !== runId) return 'cancelled';
          const reason =
            cancelled || !canFollow(current) ? stopReason(current.run, cancelled) : undefined;
          if (reason && !(cancelled && hasLiveOperation(current, runId))) return reason;
          if (!cancelled) {
            await approvals.refresh(current.run, turn.cancel.signal, signal);
            if (this.preview) await this.readPreview(control, taskId, runId, turn);
          }
        }
        await delay(POLL_MS, undefined, { signal });
      }
    } finally {
      approvals.close();
      if (!signal.aborted) await this.clearPreview(taskId, runId, turn);
    }
  }

  private async interrupt(control: Control, taskId: string, current: UserTaskView) {
    const runId = current.run!.id;
    try {
      await control.stopUserTask({
        taskId,
        expectedRunId: runId,
        expectedOwnerEpoch: current.view.task.ownerEpoch,
        action: 'INTERRUPT',
      });
    } catch (error) {
      const next = await this.read(control, taskId, 0);
      if (next?.run?.id === runId && canFollow(next)) throw error;
    }
  }

  private read(control: Control, taskId: string, afterSequence: number) {
    return control.getUserTask({ taskId, afterSequence, limit: 10 });
  }

  private async drain(
    control: Control,
    taskId: string,
    session: Session,
    first: UserTaskView,
    runId: string | null,
    signal: AbortSignal,
    turn?: Turn,
  ): Promise<UserTaskView | null> {
    let page: UserTaskView | null = first;
    while (page && (!runId || page.run?.id === runId)) {
      signal.throwIfAborted();
      for (const message of page.messages) {
        if (runId && message.role === 'user') continue;
        if (turn && runId) await this.clearPreview(taskId, runId, turn);
        const text = message.truncated
          ? (await control.getArtifact(message.artifactHash)).content
          : message.excerpt;
        await this.writeText(
          taskId,
          message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
          text,
        );
      }
      session.after = page.nextSequence;
      if (!page.hasMore) return page;
      page = await this.read(control, taskId, session.after);
    }
    return null;
  }

  private async writeText(
    sessionId: string,
    sessionUpdate: 'agent_message_chunk' | 'user_message_chunk',
    text: string,
  ) {
    let start = 0;
    while (start < text.length) {
      let end = Math.min(start + 4096, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
      await this.peer.notify('session/update', {
        sessionId,
        update: { sessionUpdate, content: { type: 'text', text: text.slice(start, end) } },
      });
      start = end;
    }
  }

  private async readPreview(control: Control, taskId: string, runId: string, turn: Turn) {
    const page = await control.backendTasks.readAssistantPreview({
      taskId,
      runId,
      ...(turn.preview && { operationId: turn.preview.operationId }),
      afterSequence: turn.preview?.nextSequence ?? 0,
    });
    if (!page || !assistantPreviewAdvanced(page, turn.preview)) return;
    if (clearsAssistantPreview(page)) return this.clearPreview(taskId, runId, turn);
    turn.preview = { operationId: page.operationId, nextSequence: page.nextSequence };
    await this.peer.notify('_horae/assistant_preview', { sessionId: taskId, runId, ...page });
  }

  private async clearPreview(sessionId: string, runId: string, turn: Turn) {
    if (!turn.preview) return;
    const previous = turn.preview;
    delete turn.preview;
    await this.peer.notify('_horae/assistant_preview', {
      sessionId,
      runId,
      ...previous,
      fromSequence: 0,
      reset: true,
      truncated: false,
      text: '',
    });
  }
}

export async function runAcpCli(args: string[]): Promise<void> {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = args.slice(index, index + 2);
    if (
      !flag ||
      !['--data-dir', '--project', '--node', '--daemon'].includes(flag) ||
      !value ||
      value.startsWith('--') ||
      options.has(flag)
    )
      throw new Error(
        'Usage: acp [--data-dir <directory>] [--project <id>] [--node <path>] [--daemon <path>]',
      );
    options.set(flag, value);
  }
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const packagedNode = join(root, 'node/node.exe');
  const nodePath = resolve(
    options.get('--node') ?? (existsSync(packagedNode) ? packagedNode : process.execPath),
  );
  const daemonPath = resolve(options.get('--daemon') ?? join(root, 'dist/apps/daemon/src/main.js'));
  const defaultDirectory = process.env.APPDATA
    ? join(process.env.APPDATA, 'Horae', 'runtime')
    : '.horae/desktop';
  const dataDir = resolve(
    options.get('--data-dir') ?? process.env.HORAE_DATA_DIR ?? defaultDirectory,
  );
  const projectId = options.has('--project')
    ? IdentifierSchema.parse(options.get('--project'))
    : undefined;
  let controller: Promise<DesktopController> | undefined;
  const peer = new AcpTransport(process.stdout);
  const bridge = new AcpSessions(
    peer,
    () => {
      controller ??= createDesktopController({ dataDir, nodePath, daemonPath }).catch(
        (error: unknown) => {
          controller = undefined;
          process.stderr.write('Horae could not connect to the local runtime.\n');
          throw error;
        },
      );
      return controller;
    },
    projectId,
  );
  try {
    await peer.serve(process.stdin, (method, params, signal) =>
      bridge.dispatch(method, params, signal),
    );
  } finally {
    await bridge.close();
    await controller?.then(
      (control) => control.close(),
      () => {},
    );
  }
}
