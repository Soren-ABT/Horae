import { setTimeout as delay } from 'node:timers/promises';
import { HoraeError, JsonValueSchema, type JsonValue } from '../../contracts/src/index.js';
import type { WorkflowCommand, WorkflowRun, WorkflowStep } from '../../contracts/src/workflow.js';
import type { SessionInfo } from '../../contracts/src/session-api.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { WorkflowRelease } from '../../kernel/src/workflow-execution.js';
import { renderWorkflowPrompt } from '../../kernel/src/workflow-definition.js';
import { executeIsolatedModule } from './extension-sandbox.js';
import { SessionCommands } from './session-commands.js';

type Observation = {
  state: 'SUCCEEDED' | 'FAILED' | 'PAUSED' | 'CANCELLED';
  reason?: string;
  output?: JsonValue;
};
type WorkRef = { runId: string; nodeId: string; leaseId: string };
type WorkState = { run: WorkflowRun; step: WorkflowStep; desired: WorkflowRelease['desired'] };
type Work = {
  runId: string;
  kind: WorkflowStep['kind'];
  abort: AbortController;
  done: Promise<void>;
  ref: WorkRef;
};

const terminal = (child: SessionInfo) =>
  ['DELIVERED', 'NEEDS_INPUT', 'CANCELLED', 'FAILED'].includes(child.run?.outcome ?? '');
const readOnly = new Set(['definitions', 'definition', 'get', 'list', 'result', 'schedules']);
function errorCode(error: unknown) {
  const code =
    error instanceof HoraeError ? error.code : error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{1,80}$/u.test(code) && code !== 'HARNESS_ERROR'
    ? code
    : 'WORKFLOW_STEP_FAILED';
}

export class WorkflowCoordinator {
  private readonly active = new Map<string, Work>();
  private readonly sessions: SessionCommands;
  private stopping = false;

  constructor(
    private readonly client: Pick<KernelClient, 'request'>,
    desktop: (method: string, input?: unknown, requestId?: string) => Promise<unknown>,
    private readonly changed: () => void,
  ) {
    this.sessions = new SessionCommands({
      request: <T>(method: string, input?: unknown, requestId?: string) =>
        desktop(method, input, requestId) as Promise<T>,
    });
  }

  async manage(command: WorkflowCommand) {
    const result = await this.client.request('orchestration.workflow', command);
    if (command.action === 'pause' || command.action === 'cancel') {
      for (const work of this.active.values())
        if (work.runId === command.runId && work.kind === 'script')
          work.abort.abort(command.action);
    }
    if (!readOnly.has(command.action)) this.changed();
    return result;
  }

  async tick(): Promise<void> {
    if (this.stopping) return;
    await Promise.allSettled(
      [...this.active.values()]
        .filter(({ kind }) => kind === 'script')
        .map(async (work) => {
          const current = await this.inspect(work.ref);
          if (current.desired !== 'RUN')
            work.abort.abort(current.desired === 'PAUSE' ? 'pause' : 'cancel');
        }),
    );
    const held = [...this.active.keys()];
    const claimed = await this.client.request<WorkflowRelease[]>('orchestration.workflowClaim', {
      held,
      limit: Math.max(0, 8 - held.length),
    });
    for (const release of claimed)
      if (!this.stopping && !this.active.has(release.key)) this.launch(release);
  }

  private inspect(ref: WorkRef) {
    return this.client.request<WorkState>('orchestration.workflowInspect', ref);
  }

  private launch(release: WorkflowRelease): void {
    const { runId, nodeId, leaseId } = release.step;
    const ref = { runId, nodeId, leaseId: leaseId! };
    const abort = new AbortController();
    const done = this.execute(release, ref, abort.signal)
      .catch(() => {})
      .finally(() => {
        this.active.delete(release.key);
        this.changed();
      });
    this.active.set(release.key, { runId, kind: release.step.kind, abort, done, ref });
  }

  private async execute(
    release: WorkflowRelease,
    ref: WorkRef,
    signal: AbortSignal,
  ): Promise<void> {
    let observed: Observation;
    try {
      observed =
        release.node.kind === 'script'
          ? await this.script(release, ref, signal)
          : await this.agent(release, ref, signal);
    } catch (error) {
      if (this.stopping || errorCode(error) === 'ACTOR_STOPPED') return;
      observed =
        signal.aborted && signal.reason === 'pause'
          ? { state: 'PAUSED' }
          : signal.aborted && signal.reason === 'cancel'
            ? { state: 'CANCELLED' }
            : { state: 'FAILED', reason: errorCode(error) };
    }
    if (this.stopping) return;
    try {
      await this.client.request('orchestration.workflowObserve', { ...ref, ...observed });
    } catch (error) {
      if (errorCode(error) !== 'WORKFLOW_STEP_OUTPUT_LIMIT') throw error;
      await this.client.request('orchestration.workflowObserve', {
        ...ref,
        state: 'FAILED',
        reason: 'WORKFLOW_STEP_OUTPUT_LIMIT',
      });
    }
  }

  private async script(
    release: WorkflowRelease,
    ref: WorkRef,
    signal: AbortSignal,
  ): Promise<Observation> {
    const current = await this.inspect(ref);
    if (current.desired !== 'RUN')
      return { state: current.desired === 'PAUSE' ? 'PAUSED' : 'CANCELLED' };
    const timeoutMs = release.deadlineAt - Date.now();
    if (timeoutMs <= 0) return { state: 'FAILED', reason: 'WORKFLOW_STEP_DEADLINE' };
    if (release.node.kind !== 'script' || !release.input)
      throw new Error('WORKFLOW_SCRIPT_INPUT_UNAVAILABLE');
    const output = await executeIsolatedModule(
      { 'step.mjs': release.node.source },
      'step.mjs',
      release.input,
      { timeoutMs, signal },
    );
    signal.throwIfAborted();
    return { state: 'SUCCEEDED', output: JsonValueSchema.parse(output) };
  }

  private async agent(
    release: WorkflowRelease,
    ref: WorkRef,
    signal: AbortSignal,
  ): Promise<Observation> {
    if (release.node.kind !== 'agent' || !release.step.childTaskId)
      throw new Error('WORKFLOW_AGENT_MISMATCH');
    const taskId = release.step.childTaskId;
    const initial = await this.inspect(ref);
    let runId = initial.step.childRunId;
    if (!runId) {
      if (initial.desired !== 'RUN') {
        const known = await this.sessions.session(taskId).catch((error: unknown) => {
          if (!(error instanceof HoraeError) || error.code !== 'SESSION_NOT_FOUND') throw error;
          return null;
        });
        runId = known?.run?.id ?? null;
        if (!runId) return { state: initial.desired === 'PAUSE' ? 'PAUSED' : 'CANCELLED' };
      } else {
        if (Date.now() >= release.deadlineAt)
          return { state: 'FAILED', reason: 'WORKFLOW_STEP_DEADLINE' };
        if (!release.input) throw new Error('WORKFLOW_AGENT_INPUT_UNAVAILABLE');
        signal.throwIfAborted();
        const started = await this.sessions.start({
          ...release.node.options,
          requestId: taskId,
          sessionId: taskId,
          strategy: 'SINGLE',
          autoReasoning: false,
          extraReview: false,
          prompt: renderWorkflowPrompt(release.node.prompt, release.input),
        });
        runId = started.runId;
      }
      await this.client.request('orchestration.workflowBindAgent', { ...ref, childRunId: runId });
    }
    while (!signal.aborted) {
      const current = await this.inspect(ref);
      const child = await this.sessions.session(taskId);
      if (child.run?.id !== runId) throw new Error('WORKFLOW_AGENT_MISMATCH');
      const outcome = await this.agentProgress(release, current, child, runId);
      if (outcome) return outcome;
      await delay(250, undefined, { signal });
    }
    signal.throwIfAborted();
    throw new Error('WORKFLOW_AGENT_STOPPED');
  }

  private async agentProgress(
    release: WorkflowRelease,
    current: WorkState,
    child: SessionInfo,
    runId: string,
  ): Promise<Observation | null> {
    const expired = current.desired === 'RUN' && Date.now() >= release.deadlineAt;
    if (current.desired === 'STOP' || expired) {
      if (!terminal(child))
        await this.sessions.stop(child.id, runId, {
          action: 'INTERRUPT',
          ownerEpoch: child.fence.ownerEpoch,
          requestId: 'workflow-stop-' + release.step.leaseId,
        });
      return expired
        ? { state: 'FAILED', reason: 'WORKFLOW_STEP_DEADLINE' }
        : { state: 'CANCELLED' };
    }
    const result = child.run!.outcome;
    if (result === 'DELIVERED') return { state: 'SUCCEEDED' };
    if (terminal(child)) return { state: 'FAILED', reason: 'WORKFLOW_AGENT_' + result };
    if (current.desired === 'PAUSE') {
      if (result === 'PAUSED') return { state: 'PAUSED' };
      await this.sessions.stop(child.id, runId, {
        action: 'PAUSE',
        ownerEpoch: child.fence.ownerEpoch,
        requestId: 'workflow-pause-' + release.step.leaseId,
      });
      return null;
    }
    if (result === 'PAUSED') {
      if (!release.resumeChild && child.run!.reason !== 'PROCESS_RESTART')
        return { state: 'FAILED', reason: 'WORKFLOW_AGENT_PAUSED' };
      await this.sessions.resume(child.id, runId, {
        requestId: 'workflow-resume-' + release.step.leaseId,
        revision: child.revision,
      });
    }
    return null;
  }

  stop(): void {
    this.stopping = true;
    for (const work of this.active.values()) work.abort.abort('shutdown');
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map((work) => work.done));
  }
}
