import { requireTaskRun } from './task-run-record.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Operation, type Task } from '../../contracts/src/index.js';
import {
  DelegateToolCallSchema,
  SUBAGENT_LIMITS,
  type SubagentRecord,
  type UserSubagentView,
} from '../../contracts/src/subagent.js';
import type {
  UserMessageRecord,
  UserTaskState,
  UserToolRequest,
} from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { Engine } from './engine.js';
import { createReadOnlyBranch } from './task-branch.js';
import { unsettledSubagents } from './task-recovery-queries.js';

const pending = (op: Operation) =>
  ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status) && op.actualCost === null;
import { subagentCurrent } from './subagent-scope.js';
export { subagentCurrent } from './subagent-scope.js';

/** The parent's escrow and the child's model bills are committed by the same actor. */
export class SubagentAuthority {
  constructor(
    private engine: Engine,
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}

  list(taskId: string): SubagentRecord[] {
    return this.store.listTaskRecords<SubagentRecord>(
      'subagent',
      taskId,
      SUBAGENT_LIMITS.perTask + 1,
    );
  }
  get(taskId: string, id: string): SubagentRecord {
    const record = this.store.getRecord<SubagentRecord>('subagent', id);
    if (!record || record.taskId !== taskId)
      throw new HoraeError('SUBAGENT_NOT_FOUND', 'Subagent is not in this task');
    return record;
  }
  listViews(taskId: string): UserSubagentView[] {
    return this.list(taskId).map((record) => this.describe(record));
  }
  getView(taskId: string, id: string): UserSubagentView {
    return this.describe(this.get(taskId, id));
  }
  private describe(record: SubagentRecord): UserSubagentView {
    const request = this.store.getRecord<UserToolRequest>(
      'user-tool-request',
      record.toolRequestId,
    );
    return request?.taskId === record.taskId && request.call.name === 'agent.delegate'
      ? { ...record, goal: request.call.arguments.goal }
      : record;
  }
  start(parent: Task, request: UserToolRequest): SubagentRecord {
    const call = DelegateToolCallSchema.parse(request.call);
    const id = 'delegate-' + createHash('sha256').update(request.id).digest('hex').slice(0, 32);
    const existing = this.store.getRecord<SubagentRecord>('subagent', id);
    if (existing) return existing;
    if (this.store.getRecord('subagent-child', parent.id))
      throw new HoraeError('SUBAGENT_DEPTH_LIMIT', 'One-shot delegates cannot delegate again');
    const records = this.list(parent.id);
    if (
      records.length >= SUBAGENT_LIMITS.perTask ||
      records.filter((r) => r.state === 'RUNNING').length >= SUBAGENT_LIMITS.active
    )
      throw new HoraeError('SUBAGENT_LIMIT', 'Subagent count limit reached');
    if (this.engine.view(parent.id).budget.available < call.arguments.budgetLimit)
      throw new HoraeError(
        'SUBAGENT_BUDGET_EXCEEDED',
        'Child reservation exceeds the remaining parent budget',
      );
    const state = this.store.getRecord<UserTaskState>('user-state', parent.id)!;
    if (!state.runId)
      throw new HoraeError('RUN_REQUIRED', 'Delegate requires a current parent run');
    const childTaskId = id + '-task';
    createReadOnlyBranch(this.engine, this.store, this.artifacts, {
      parent,
      taskId: childTaskId,
      goal: call.arguments.goal,
      title: 'Delegate: ' + call.arguments.goal.slice(0, 100),
      budgetLimit: call.arguments.budgetLimit,
      throughSequence: 0,
    });
    const now = new Date().toISOString();
    const record: SubagentRecord = {
      id,
      taskId: parent.id,
      childTaskId,
      toolRequestId: request.id,
      operationId: id + '-escrow',
      parentRunId: state.runId,
      inputVersion: parent.inputVersion,
      contractVersion: parent.contractVersion,
      authorizationVersion: parent.authorizationVersion,
      ownerEpoch: parent.ownerEpoch,
      depth: 1,
      budgetLimit: call.arguments.budgetLimit,
      maxSteps: call.arguments.maxSteps,
      deadline: new Date(Date.parse(now) + call.arguments.timeoutMs).toISOString(),
      state: 'RUNNING',
      reason: null,
      resultArtifactHash: null,
      createdAt: now,
      settledAt: null,
    };
    this.store.putRecord('subagent', id, record);
    this.store.putRecord('subagent-child', childTaskId, { taskId: childTaskId, subagentId: id });
    const operation: Operation = {
      id: record.operationId,
      taskId: parent.id,
      attemptId: id,
      ownerEpoch: parent.ownerEpoch,
      authorizationVersion: parent.authorizationVersion,
      inputVersion: parent.inputVersion,
      contractVersion: parent.contractVersion,
      capability: 'agent.delegate',
      resourceKey: 'subagent:' + id,
      reserve: record.budgetLimit,
      actualCost: null,
      status: 'DISPATCHED',
      effectOutcome: 'UNKNOWN',
      arguments: { subagentId: id },
      replayPolicy: 'NEVER',
    };
    this.store.putRecord('operation', operation.id, operation);
    const child = this.engine.view(childTaskId);
    this.engine.userStart({
      taskId: childTaskId,
      expectedRevision: child.task.revision,
      maxSteps: record.maxSteps,
    });
    return record;
  }

  /** Derive output and cost from actor records; callers cannot supply either. */
  settle(parent: Task, id: string, forcedReason?: string): SubagentRecord {
    const record = this.get(parent.id, id);
    if (record.settledAt) return record;
    const child = this.engine.view(record.childTaskId);
    const unresolved = child.operations.some(pending);
    const state = this.store.getRecord<UserTaskState>('user-state', child.task.id)!;
    const run = state.runId ? requireTaskRun(this.store, child.task.id, state.runId) : null;
    if (
      !forcedReason &&
      record.state === 'RUNNING' &&
      run?.state === 'ACTIVE' &&
      subagentCurrent(this.store, record.childTaskId)
    )
      return record;
    const delivered =
      run?.state === 'STOPPED' && run.reason === 'DELIVERED' && child.task.status === 'READY';
    const operation = this.store.getRecord<Operation>('operation', record.operationId)!;
    if (unresolved) {
      record.state = 'UNKNOWN';
      record.reason = forcedReason ?? 'UNKNOWN_CHILD_COST';
      operation.status = 'UNKNOWN';
      operation.effectOutcome = 'UNKNOWN';
      this.store.putRecord('subagent', id, record);
      this.store.putRecord('operation', operation.id, operation);
      this.store.appendEvent({
        taskId: parent.id,
        type: 'SubagentUnknown',
        payload: { subagentId: id, reason: record.reason },
      });
      return record;
    }
    const answer = delivered
      ? this.store
          .listTaskRecords<UserMessageRecord>('user-message', child.task.id, 2001)
          .filter((m) => m.role === 'assistant' && !m.internal && !m.reasoningWorkUnitId)
          .sort((a, b) => a.sequence - b.sequence)
          .at(-1)
      : undefined;
    const current = subagentCurrent(this.store, record.childTaskId);
    record.state =
      forcedReason === 'PROCESS_RESTART'
        ? 'ORPHANED'
        : forcedReason || !current
          ? 'CANCELLED'
          : delivered && answer
            ? 'SUCCEEDED'
            : 'FAILED';
    record.reason =
      forcedReason ??
      (record.state === 'SUCCEEDED'
        ? null
        : (child.task.stopReason ?? run?.reason ?? 'CHILD_INCOMPLETE'));
    const result = this.artifacts.put(
      canonicalJson({
        status: record.state === 'SUCCEEDED' ? 'OK' : 'ERROR',
        code: record.reason,
        subagentId: id,
        assurance: 'untrusted-subagent-observation',
        answer: answer
          ? this.artifacts.read(answer.artifactHash).subarray(0, 16384).toString('utf8')
          : null,
        sourceArtifactHash: answer?.artifactHash ?? null,
        actualCost: child.budget.spent,
      }),
    );
    record.resultArtifactHash = result.hash;
    record.settledAt = new Date().toISOString();
    if (operation.actualCost === null) parent.spent += child.budget.spent;
    operation.actualCost = child.budget.spent;
    operation.artifactHash = result.hash;
    operation.status = record.state === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED';
    operation.effectOutcome = operation.status;
    const request = this.store.getRecord<UserToolRequest>(
      'user-tool-request',
      record.toolRequestId,
    )!;
    request.state = record.state === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED';
    request.reason = record.reason;
    request.resultArtifactHash = result.hash;
    request.resultStatus = record.state === 'SUCCEEDED' ? 'OK' : 'INVALID_REQUEST';
    request.settledAt = record.settledAt;
    this.store.putRecord('user-tool-request', request.id, request);
    this.store.putRecord('operation', operation.id, operation);
    this.store.putRecord('subagent', id, record);
    this.store.appendEvent({
      taskId: parent.id,
      type: 'SubagentSettled',
      payload: {
        subagentId: id,
        state: record.state,
        resultArtifactHash: result.hash,
        cost: child.budget.spent,
      },
    });
    return record;
  }

  stop(parent: Task, id: string, reason: string): SubagentRecord {
    const record = this.get(parent.id, id);
    if (record.settledAt) return record;
    const child = this.engine.view(record.childTaskId);
    if (!['CANCELLED', 'ACCEPTED'].includes(child.task.status))
      this.engine.command({
        id: 'stop-' + id,
        protocolVersion: 1,
        type: 'task.cancel',
        payload: {
          taskId: child.task.id,
          ownerEpoch: child.task.ownerEpoch,
          expectedRevision: child.task.revision,
        },
      });
    return this.settle(parent, id, reason);
  }
  sync(parent: Task): void {
    for (const record of this.list(parent.id)) {
      if (record.state !== 'RUNNING') continue;
      // save() runs before the new parent record is written; compare its new values too.
      if (
        parent.status === 'CANCELLED' ||
        parent.inputVersion !== record.inputVersion ||
        parent.contractVersion !== record.contractVersion ||
        parent.authorizationVersion !== record.authorizationVersion ||
        !subagentCurrent(this.store, record.childTaskId)
      )
        this.stop(
          parent,
          record.id,
          Date.parse(record.deadline) <= Date.now() ? 'DELEGATE_TIMEOUT' : 'PARENT_SCOPE_CLOSED',
        );
    }
  }
  recover(): void {
    for (const record of unsettledSubagents(this.store)) {
      const parent = this.store.getRecord<Task>('task', record.taskId)!;
      this.stop(parent, record.id, 'PROCESS_RESTART');
      this.store.putRecord('task', parent.id, parent);
    }
  }
}
