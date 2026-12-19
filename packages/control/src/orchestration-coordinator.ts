import type { GoalCommand, SessionGoal } from '../../contracts/src/session-goal.js';
import {
  IdleCapacitySchema,
  type IdleTicket,
  type IdleTicketCommand,
} from '../../contracts/src/idle-ticket.js';
import { OrchestrationCommandSchema } from '../../contracts/src/orchestration.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { UserTaskView } from '../../contracts/src/user-task.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { OrchestrationRun } from '../../kernel/src/orchestration-session.js';
import type { IdleTicketDispatch } from '../../kernel/src/idle-ticket.js';
import { WorkflowCoordinator } from './workflow-coordinator.js';

interface OrchestrationPorts {
  busy(taskId: string): boolean;
  localJobs(): number;
  desktop(method: string, input?: unknown, requestId?: string): Promise<unknown>;
  preflight(current: UserTaskView): Promise<void>;
  launch(view: TaskView, runId: string): void;
  reconcileGoalExecutions(taskId: string): void;
  changed(): void;
}

function codeOf(error: unknown): string {
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  const fallback = error instanceof Error ? (error.message.split(/\W/u)[0] ?? '') : '';
  const stable = /^[A-Z][A-Z0-9_]{1,80}$/u;
  return stable.test(code) && code !== 'HARNESS_ERROR'
    ? code
    : stable.test(fallback)
      ? fallback
      : 'MODEL_PREFLIGHT_FAILED';
}

export class OrchestrationCoordinator {
  private timer?: ReturnType<typeof setInterval>;
  private pass: Promise<void> | undefined;
  private unsubscribe?: () => void;
  private admitting = false;
  private closed = false;
  private foreground?: Set<string>;
  private readonly workflows: WorkflowCoordinator;
  private readonly idleCapacity = IdleCapacitySchema.shape.capacity.parse(
    Number(process.env.HORAE_IDLE_CAPACITY ?? '1'),
  );

  constructor(
    private readonly client: Pick<KernelClient, 'request' | 'onStopped'>,
    private readonly ports: OrchestrationPorts,
  ) {
    this.workflows = new WorkflowCoordinator(client, ports.desktop, ports.changed);
  }

  start(background = true): void {
    // A stdio desktop owns only the goals explicitly started in this process.
    if (!background) {
      this.foreground = new Set();
      return;
    }
    this.admitting = true;
    this.unsubscribe = this.client.onStopped(() => this.stopAdmitting());
    this.timer = setInterval(() => void this.wake(), 1_000);
    this.timer.unref();
    void this.wake();
  }

  handle(raw: unknown) {
    const input = OrchestrationCommandSchema.parse(raw);
    if (input.resource === 'goal') return this.manageGoal(input.command);
    if (input.resource === 'idle') return this.manageIdle(input.command);
    if (input.resource === 'board') return this.manageBoard(input.command);
    if (input.resource === 'team') return this.manageTeam(input.command);
    if (!this.admitting) throw new Error('SERVICE_STOPPING');
    return this.workflows.manage(input.command).finally(() => void this.wake());
  }

  private async manageTeam(
    command: Extract<
      ReturnType<typeof OrchestrationCommandSchema.parse>,
      { resource: 'team' }
    >['command'],
  ) {
    if (command.action === 'get') return this.client.request('control.userCluster', command.input);
    if (command.action === 'inbox')
      return this.client.request('orchestration.teamInbox', command.input);
    if (!this.admitting) throw new Error('SERVICE_STOPPING');
    const { taskId } = command.input;
    if (command.action === 'configure') {
      await this.ports.desktop('desktop.configureUserCluster', command.input, command.requestId);
      await this.client.request('orchestration.teamTrack', { taskId });
      return this.client.request('control.userCluster', { taskId });
    }
    const { action, expectedTargetEpoch } = command.input;
    if (
      ('target' in action || (action.kind === 'send' && action.to !== 'root')) &&
      expectedTargetEpoch === undefined
    )
      throw new Error('EXPECTED_TARGET_EPOCH_REQUIRED');
    const result = await this.ports.desktop(
      'desktop.userClusterAction',
      command.input,
      command.input.id,
    );
    await this.client.request('orchestration.teamTrack', { taskId });
    return result;
  }

  private async manageBoard(
    input: Extract<
      ReturnType<typeof OrchestrationCommandSchema.parse>,
      { resource: 'board' }
    >['command'],
  ) {
    if (!this.admitting) throw new Error('SERVICE_STOPPING');
    const result = await this.client.request('orchestration.board', input);
    this.ports.changed();
    return result;
  }

  private async manageGoal(input: GoalCommand) {
    if (input.action === 'get' || input.action === 'list')
      return this.client.request('orchestration.goal', input);
    if (this.closed || (!this.admitting && !this.foreground)) throw new Error('SERVICE_STOPPING');
    const before = input.action === 'cancel' ? await this.task(input.taskId) : null;
    if (this.closed) throw new Error('SERVICE_STOPPING');
    const result = await this.client.request<SessionGoal>('orchestration.goal', input);
    if (
      result.state === 'CANCELLED' &&
      before?.run &&
      before.run.id === result.managedRunId &&
      before.run.state !== 'STOPPED'
    )
      // The kernel already revoked admission for this run. Leave a dispatched
      // model request connected until it reports its outcome and actual usage.
      this.ports.reconcileGoalExecutions(input.taskId);
    if (this.foreground) {
      if (result.state === 'ACTIVE') this.foreground.add(input.taskId);
      else this.foreground.delete(input.taskId);
      if (!this.closed && this.foreground.size && !this.timer) {
        this.timer = setInterval(() => void this.wake(), 1_000);
        this.timer.unref();
      }
    }
    this.ports.changed();
    void this.wake();
    return result;
  }

  private async manageIdle(input: IdleTicketCommand) {
    if (input.action === 'get' || input.action === 'list')
      return this.client.request('orchestration.idleTicket', input);
    if (!this.admitting) throw new Error('SERVICE_STOPPING');
    if (input.action === 'consume') {
      const ticket = await this.client.request<IdleTicket>('orchestration.idleTicket', {
        action: 'get',
        ticketId: input.ticketId,
      });
      return this.consume(ticket, input.expectedRevision);
    }
    const result = await this.client.request('orchestration.idleTicket', input);
    this.ports.changed();
    void this.wake();
    return result;
  }

  private capacity() {
    return { capacity: this.idleCapacity, localJobs: this.ports.localJobs() };
  }

  private task(taskId: string) {
    return this.client.request<UserTaskView | null>('control.userTask', { taskId, limit: 1 });
  }

  private async consume(ticket: IdleTicket, expectedRevision: number) {
    const current = ticket.state === 'READY' ? await this.task(ticket.taskId) : null;
    const preflightError = current
      ? await this.ports.preflight(current).then(() => undefined, codeOf)
      : undefined;
    if (!this.admitting) throw new Error('SERVICE_STOPPING');
    const result = await this.client.request<IdleTicketDispatch>('orchestration.idleConsume', {
      ticketId: ticket.id,
      expectedRevision,
      ...this.capacity(),
      ...(preflightError ? { preflightError } : {}),
    });
    if (result.run && this.admitting) this.ports.launch(result.run.view, result.run.runId);
    this.ports.changed();
    return result.ticket;
  }

  private async recoverIdle(ticket: IdleTicket) {
    if (this.ports.busy(ticket.taskId)) return;
    const current = await this.task(ticket.taskId);
    if (!current || !this.admitting) return;
    await this.ports.preflight(current);
    if (!this.admitting || this.ports.busy(ticket.taskId)) return;
    const started = await this.client.request<OrchestrationRun | null>(
      'orchestration.idleRecover',
      {
        ticketId: ticket.id,
        expectedTaskRevision: current.view.task.revision,
      },
    );
    if (started && this.admitting) this.ports.launch(started.view, started.runId);
  }

  wake(): Promise<void> {
    if (this.closed || (!this.admitting && !this.foreground?.size)) return Promise.resolve();
    this.pass ??= this.scan()
      .catch(() => {})
      .finally(() => {
        this.pass = undefined;
      });
    return this.pass;
  }

  private async scan(): Promise<void> {
    if (this.foreground) {
      for (const taskId of this.foreground) {
        if (this.closed) return;
        if (this.ports.busy(taskId)) continue;
        const goal = await this.currentGoal(taskId);
        if (goal?.state === 'ACTIVE') await this.advanceGoal(goal).catch(() => {});
        else this.foreground.delete(taskId);
      }
      return;
    }
    await this.workflows.tick().catch(() => {});
    const idle = await this.client.request<{ offers: IdleTicket[]; recovery: IdleTicket[] }>(
      'orchestration.idleTick',
      this.capacity(),
    );
    for (const ticket of idle.recovery) await this.recoverIdle(ticket).catch(() => {});
    for (const ticket of idle.offers) {
      if (!this.admitting) return;
      await this.consume(ticket, ticket.revision).catch(() => {});
    }
    const goals = await this.client.request<SessionGoal[]>('orchestration.goal', {
      action: 'list',
    });
    for (const goal of goals) {
      if (!this.admitting) break;
      if (goal.state !== 'ACTIVE' || this.ports.busy(goal.taskId)) continue;
      await this.advanceGoal(goal).catch(() => {});
    }
  }

  private currentGoal(taskId: string) {
    return this.client.request<SessionGoal | null>('orchestration.goal', { action: 'get', taskId });
  }

  private tracks(taskId: string) {
    return !this.closed && (this.admitting || this.foreground?.has(taskId));
  }

  private async advanceGoal(goal: SessionGoal): Promise<void> {
    const current = await this.task(goal.taskId);
    if (!current || !this.tracks(goal.taskId) || this.ports.busy(goal.taskId)) return;
    const preflightError = await this.ports.preflight(current).then(() => undefined, codeOf);
    if (!this.tracks(goal.taskId) || this.ports.busy(goal.taskId)) return;
    const started = await this.client.request<OrchestrationRun | null>(
      'orchestration.goalAdvance',
      {
        taskId: goal.taskId,
        expectedRevision: goal.revision,
        expectedTaskRevision: current.view.task.revision,
        ...(preflightError ? { preflightError } : {}),
      },
    );
    if (started && this.tracks(goal.taskId)) this.ports.launch(started.view, started.runId);
    this.ports.changed();
  }

  stopAdmitting(): void {
    this.admitting = false;
    this.closed = true;
    clearInterval(this.timer);
    this.unsubscribe?.();
    this.workflows.stop();
  }

  async suspend(): Promise<Set<string>> {
    await this.pass;
    if (this.foreground) {
      for (const taskId of this.foreground) {
        const goal = await this.currentGoal(taskId).catch(() => null);
        if (goal?.state === 'ACTIVE')
          await this.client
            .request('orchestration.goal', {
              action: 'pause',
              taskId,
              expectedRevision: goal.revision,
            })
            .catch(() => {});
      }
      return new Set();
    }
    await this.workflows.drain();
    return new Set(await this.client.request<string[]>('orchestration.suspend'));
  }
}
