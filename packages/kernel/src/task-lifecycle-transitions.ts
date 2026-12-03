import { type Command, type Task } from '../../contracts/src/index.js';

import type { Store } from '../../storage/src/index.js';

import { type UserTaskState } from '../../contracts/src/user-task.js';

import type { TaskTransitionPort } from './task-transition-types.js';
/** lifecycle rules, invoked synchronously inside the caller's authority transaction. */
export class TaskLifecycleTransitions {
  constructor(
    private store: Store,
    private host: Pick<
      TaskTransitionPort,
      | 'executions'
      | 'operations'
      | 'save'
      | 'stopUserRun'
      | 'invalidateTools'
      | 'syncKnowledgeAuthorization'
      | 'projectGrant'
      | 'workspace'
      | 'active'
      | 'clusters'
      | 'fail'
    >,
  ) {}
  revise(task: Task, command: Extract<Command, { type: 'task.revise' }>): void {
    this.host.executions().stop(task.id, 'CONTRACT_REVISED');
    const p = command.payload;
    if (p.title !== undefined) task.title = p.title;
    if (p.criteria !== undefined) task.criteria = p.criteria;
    task.contractVersion += 1;
    if (p.inputChanged) task.inputVersion += 1;
    if (task.status !== 'CANCELLED') {
      task.status = 'READY';
      task.stopReason = null;
    }
    for (const op of this.host.operations(task.id)) {
      if (op.status === 'ADMITTED') {
        op.status = 'CANCELLED';
        op.actualCost = 0;
        this.store.putRecord('operation', op.id, op);
        this.store.putRecord('outbox', op.id, {
          operationId: op.id,
          taskId: task.id,
          status: 'CANCELLED',
        });
      }
    }
    task.frontier.unresolved = task.criteria.map((c) => c.id);
    this.host.save(task, 'ContractRevised', { source: 'trusted-cli', priorEvidenceRetained: true });
    return;
  }
  authorize(task: Task, command: Extract<Command, { type: 'task.authorize' }>): void {
    const userState = this.store.getRecord<UserTaskState>('user-state', task.id);
    if (userState) {
      this.host.stopUserRun(task, 'AUTHORIZATION_CHANGED', true);
      this.host.invalidateTools(task.id, 'AUTHORIZATION_CHANGED');
      userState.candidate = null;
      userState.recallMessageIds = [];
      delete userState.recallSources;
      delete userState.recallStages;
      delete userState.recallToolRequestIds;
      delete userState.recallKnowledge;
      delete userState.history;
      this.store.putRecord('user-state', task.id, userState);
    }
    task.allowedCapabilities = command.payload.allowedCapabilities;
    task.authorizationVersion += 1;
    this.host.syncKnowledgeAuthorization(task);
    this.host.executions().authorize(task);
    const grant = this.host.projectGrant(task.id);
    if (grant) {
      grant.authorizationVersion = task.authorizationVersion;
      this.store.putRecord('user-project-grant', task.id, grant);
    }
    const workspace = this.host.workspace(task.id);
    if (workspace) {
      workspace.authorizationVersion = task.authorizationVersion;
      workspace.review = null;
      this.store.putRecord('user-workspace', task.id, workspace);
    }
    if (userState && !['CANCELLED', 'ACCEPTED'].includes(task.status)) {
      task.status = 'READY';
      task.stopReason = null;
    }
    this.host.save(task, 'AuthorizationChanged', { source: 'trusted-cli' });
    return;
  }
  checkpoint(task: Task, command: Extract<Command, { type: 'task.checkpoint' }>): void {
    this.host.active(task);
    task.frontier = command.payload.frontier;
    this.host.save(task, 'CheckpointSaved', { frontier: task.frontier });
    this.store.putRecord('checkpoint', task.id, {
      task,
      eventCursor: this.store.lastTaskEventSequence(task.id),
    });
    return;
  }
  cancel(task: Task): void {
    this.host.clusters().controlTree(task, 'CANCEL', 'USER_CANCELLED');
    this.host.stopUserRun(task, 'USER_CANCELLED', true);
    this.host.invalidateTools(task.id, 'USER_CANCELLED');
    const userState = this.store.getRecord<UserTaskState>('user-state', task.id);
    if (userState) {
      userState.candidate = null;
      this.store.putRecord('user-state', task.id, userState);
    }
    task.ownerEpoch += 1;
    task.status = 'CANCELLED';
    task.stopReason = 'USER_CANCELLED';
    for (const op of this.host.operations(task.id)) {
      if (op.status === 'ADMITTED') {
        op.status = 'CANCELLED';
        op.actualCost = 0;
      } else if (op.status === 'DISPATCHED') {
        op.status = 'UNKNOWN';
        op.effectOutcome = 'UNKNOWN';
      }
      this.store.putRecord('operation', op.id, op);
    }
    this.host.save(task, 'CancellationRequested', {
      externalQuiescence: !this.host.operations(task.id).some((op) => op.status === 'UNKNOWN'),
    });
    return;
  }
  create(command: Extract<Command, { type: 'task.create' }>): void {
    const p = command.payload;
    if (this.store.getRecord('task', p.taskId))
      this.host.fail('ID_CONFLICT', 'Task already exists');
    const now = new Date().toISOString();
    if (
      (p.modelBinding.provider === 'mock' &&
        p.budgetUnit !== undefined &&
        p.budgetUnit !== 'fixture') ||
      (p.modelBinding.provider !== 'mock' &&
        p.budgetUnit !== 'microUSD' &&
        p.budgetUnit !== 'modelCalls')
    )
      this.host.fail(
        'BUDGET_UNIT_MISMATCH',
        'Fixture units and model currency budgets cannot be interchanged',
      );
    const task: Task = {
      id: p.taskId,
      title: p.title,
      mode: p.mode,
      revision: 0,
      contractVersion: 1,
      inputVersion: 1,
      ownerEpoch: 1,
      authorizationVersion: 1,
      allowedCapabilities: p.allowedCapabilities,
      status: 'READY',
      stopReason: null,
      budgetLimit: p.budgetLimit,
      ...(p.budgetUnit === undefined ? {} : { budgetUnit: p.budgetUnit }),
      spent: 0,
      criteria: p.criteria,
      frontier: {
        summary: p.title,
        nextSteps: [
          p.modelBinding.provider === 'mock'
            ? 'Produce a candidate with the fixture adapter'
            : 'Prepare a budgeted model proposal',
        ],
        unresolved: p.criteria.map((c) => c.id),
      },
      modelBinding: p.modelBinding,
      createdAt: now,
      updatedAt: now,
    };
    this.host.save(task, 'TaskCreated', { source: 'trusted-cli', mode: task.mode });
    return;
  }
  claim(task: Task): void {
    this.host.executions().stop(task.id, 'CONTROL_CHANGED');
    if (this.store.getRecord('user-root', task.id))
      this.host.stopUserRun(task, 'CONTROL_CHANGED', true);
    task.ownerEpoch += 1;
    for (const op of this.host.operations(task.id)) {
      if (op.status === 'DISPATCHED') {
        op.status = 'UNKNOWN';
        op.effectOutcome = 'UNKNOWN';
        this.store.putRecord('operation', op.id, op);
      }
    }
    if (task.status !== 'CANCELLED' && task.status !== 'ACCEPTED') {
      const unknown = this.host.operations(task.id).some((op) => op.status === 'UNKNOWN');
      task.status = unknown ? 'BLOCKED' : 'READY';
      task.stopReason = unknown ? 'UNKNOWN_EFFECT' : null;
    }
    this.host.save(task, 'OwnerClaimed', { source: 'trusted-cli' });
    return;
  }
}
