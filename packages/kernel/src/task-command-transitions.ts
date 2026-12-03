import { type Command } from '../../contracts/src/index.js';

import { ArtifactStore, type Store } from '../../storage/src/index.js';

import type { TaskTransitionPort } from './task-transition-types.js';
import { TaskLifecycleTransitions } from './task-lifecycle-transitions.js';
import { OperationTransitions } from './operation-transitions.js';
import { EvidenceAcceptanceTransitions } from './evidence-acceptance-transitions.js';
/** Protocol dispatcher; lifecycle, effect accounting and acceptance keep separate rule owners. */
export class TaskCommandTransitions {
  private lifecycle: TaskLifecycleTransitions;
  private operation: OperationTransitions;
  private evidence: EvidenceAcceptanceTransitions;
  constructor(
    private store: Store,
    artifacts: ArtifactStore,
    private host: TaskTransitionPort,
  ) {
    this.lifecycle = new TaskLifecycleTransitions(store, host);
    this.operation = new OperationTransitions(store, artifacts, host);
    this.evidence = new EvidenceAcceptanceTransitions(store, artifacts, host);
  }
  apply(command: Command, modelAuthority = false): void {
    if (command.type === 'task.create') return this.lifecycle.create(command);
    const task = this.host.task(command.payload.taskId);
    if (command.type === 'task.claim') return this.lifecycle.claim(task);

    this.host.fence(task, command.payload);
    if (
      this.store.getRecord('user-root', task.id) &&
      ['task.revise', 'task.checkpoint', 'evidence.check', 'task.accept'].includes(command.type)
    )
      this.host.fail(
        'USER_TASK_AUTHORITY_REQUIRED',
        'User tasks require dedicated input and human-review commands',
      );
    switch (command.type) {
      case 'task.revise':
        return this.lifecycle.revise(task, command);
      case 'task.authorize':
        return this.lifecycle.authorize(task, command);
      case 'task.checkpoint':
        return this.lifecycle.checkpoint(task, command);
      case 'task.cancel':
        return this.lifecycle.cancel(task);
      case 'operation.admit':
        return this.operation.admit(task, command, modelAuthority);
      case 'operation.dispatch':
        return this.operation.dispatch(task, command, modelAuthority);
      case 'operation.settle':
        return this.operation.settle(task, command, modelAuthority);
      case 'evidence.check':
        return this.evidence.check(task, command);
      case 'task.accept':
        return this.evidence.accept(task);
    }
  }
}
