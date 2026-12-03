import { createHash } from 'node:crypto';
import { HoraeError, canonicalJson, type Task, type Operation } from '../../contracts/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type {
  AttachmentSelection,
  AttachmentAssociation,
} from '../../contracts/src/attachments.js';
import {
  SubmitUserMessageInputSchema,
  GetUserInboxInputSchema,
  GetUserSubmissionInputSchema,
  ApplyUserInboxInputSchema,
  ProcessUserInboxInputSchema,
  YieldUserInboxInputSchema,
  type UserInboxYieldResult,
  type UserInboxPage,
  type UserSubmissionResult,
  type UserSubmissionReceipt,
  type SubmitUserMessageInput,
  type UserTaskState,
  type UserTaskRoot,
  type UserRunRecord,
  type UserTurnRecord,
  type UserToolRequest,
  type UserMessageRecord,
} from '../../contracts/src/user-task.js';

export interface UserInboxRecord {
  requestHash: string;
  request: Omit<SubmitUserMessageInput, 'message'> & { message?: string };
  messageBytes?: number;
  attachmentReferenceBytes?: number;
  receipt: UserSubmissionReceipt;
  fence: {
    inputVersion: number;
    ownerEpoch: number;
    contractVersion: number;
    authorizationVersion: number;
    mode: Task['mode'];
    bindingHash: string;
    collaborationId: string | null;
    materialsHash?: string;
  };
}
interface InboxRecords {
  getRecord<T>(kind: 'user-inbox' | 'cluster-tool-scope', id: string): T | undefined;
  inboxRecords<T>(taskId: string): T[];
  putRecord(
    kind: 'user-inbox' | 'user-inbox-outbox' | 'user-run' | 'user-message',
    id: string,
    value: unknown,
  ): void;
  appendEvent(event: { taskId: string | null; type: string; payload: unknown }): number;
  transaction<T>(action: () => T): T;
}
export interface UserInboxReads {
  task(taskId: string): Task;
  root(taskId: string): UserTaskRoot;
  state(taskId: string): UserTaskState;
  run(runId: string, taskId: string): UserRunRecord;
  turns(taskId: string): UserTurnRecord[];
  messages(taskId: string): UserMessageRecord[];
  operations(taskId: string): Operation[];
  operation(taskId: string, operationId: string): Operation;
  tools(taskId: string): UserToolRequest[];
  scopedKnowledgePending(taskId: string): UserToolRequest[];
  view(taskId: string): TaskView;
}
export interface UserInboxHost {
  readonly ownerEpoch: number;
  write<T>(action: () => T): T;
  pendingExecutions(taskId: string): Array<{ toolRequestId: string }>;
  yieldUnreleased(task: Task, reason: 'INPUT_QUEUED'): void;
  save(task: Task, type: string, detail: unknown): void;
  attachmentCount(taskId: string): number;
  materialsHash(taskId: string): string;
  validateAttachments(taskId: string, selections: AttachmentSelection[]): void;
  activateAttachments(
    task: Task,
    selections: AttachmentSelection[],
    target: AttachmentAssociation['target'],
  ): { id: string };
  stopRun(task: Task, reason: string, cancelAdmitted: boolean): void;
  invalidateTools(taskId: string, reason: string): void;
  appendContent(task: Task, root: UserTaskRoot, state: UserTaskState, text: string): void;
  start(input: unknown, fromInbox: boolean): TaskView;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Durable submission identity, queue fencing, receipts and recovery. No effect release authority. */
export class UserInboxAuthority {
  constructor(
    private records: InboxRecords,
    private artifacts: Pick<ArtifactStore, 'put' | 'read'>,
    private read: UserInboxReads,
    private host: UserInboxHost,
  ) {}
  private all(taskId: string): UserInboxRecord[] {
    return this.records
      .inboxRecords<UserInboxRecord>(taskId)
      .sort((a, b) => a.receipt.sequence - b.receipt.sequence);
  }

  pending(taskId: string): UserInboxRecord[] {
    return this.all(taskId).filter((r) => ['RECEIVED', 'QUEUED'].includes(r.receipt.status));
  }

  private put(record: UserInboxRecord): void {
    this.records.putRecord('user-inbox', record.receipt.submissionId, record);
    this.records.putRecord('user-inbox-outbox', record.receipt.submissionId, {
      submissionId: record.receipt.submissionId,
      taskId: record.receipt.taskId,
      sequence: record.receipt.sequence,
      status: record.receipt.status,
      runId: record.receipt.applied?.runId ?? null,
    });
  }

  reject(record: UserInboxRecord, reason: string): void {
    record.receipt.status = 'REJECTED';
    record.receipt.reason = reason;
    // A failed savepoint rolls back records, not this in-memory receipt. Its
    // applied message/run identities must not escape through the rejection.
    record.receipt.applied = null;
    this.put(record);
    this.records.appendEvent({
      taskId: record.receipt.taskId,
      type: 'UserSubmissionRejected',
      payload: { submissionId: record.receipt.submissionId, reason },
    });
  }

  private barrier(task: Task): string | null {
    if (
      this.read
        .operations(task.id)
        .some((operation) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(operation.status))
    )
      return 'UNRESOLVED_OPERATION';
    if (
      [...this.read.tools(task.id), ...this.read.scopedKnowledgePending(task.id)].some((request) =>
        ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state),
      )
    )
      return 'UNRESOLVED_TOOL';
    if (this.host.pendingExecutions(task.id).length) return 'UNRESOLVED_EXECUTION';
    return null;
  }

  shouldYield(task: Task): boolean {
    const head = this.pending(task.id)[0];
    if (!head) return false;
    const state = this.read.state(task.id),
      run = state.runId ? this.read.run(state.runId, task.id) : null;
    const predecessor = head.receipt.predecessorId
      ? this.records.getRecord<UserInboxRecord>('user-inbox', head.receipt.predecessorId)
      : null;
    return !(
      run?.state === 'ACTIVE' &&
      run.stepsAllocated === 0 &&
      predecessor?.receipt.applied?.runId === run.id
    );
  }

  yield(raw: unknown): UserInboxYieldResult {
    const input = YieldUserInboxInputSchema.parse(raw);
    return this.host.write(() => {
      const task = this.read.task(input.taskId),
        state = this.read.state(task.id),
        run = state.runId ? this.read.run(state.runId, task.id) : null;
      const noop = (): UserInboxYieldResult => ({ yielded: false, view: this.read.view(task.id) });
      if (
        !run ||
        run.id !== input.expectedRunId ||
        run.state !== 'ACTIVE' ||
        run.runtimeOwnerEpoch !== this.host.ownerEpoch ||
        run.inputVersion !== task.inputVersion ||
        run.contractVersion !== task.contractVersion ||
        ['ACCEPTED', 'CANCELLED'].includes(task.status)
      )
        return noop();
      const head = this.pending(task.id)[0];
      if (!head || head.receipt.intent !== 'QUEUE' || !this.shouldYield(task)) return noop();
      if (
        this.read
          .turns(task.id)
          .some(
            (turn) =>
              turn.runId === run.id &&
              ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(
                this.read.operation(task.id, turn.operationId).status,
              ),
          ) ||
        [...this.read.tools(task.id), ...this.read.scopedKnowledgePending(task.id)].some(
          (request) =>
            ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state) &&
            request.inputVersion === task.inputVersion &&
            request.authorizationVersion === task.authorizationVersion,
        ) ||
        this.host
          .pendingExecutions(task.id)
          .some((job) => !this.records.getRecord('cluster-tool-scope', job.toolRequestId))
      )
        return noop();
      this.host.yieldUnreleased(task, 'INPUT_QUEUED');
      run.state = 'STOPPED';
      run.reason = 'INPUT_QUEUED';
      this.records.putRecord('user-run', run.id, run);
      const unknown = this.read.operations(task.id).some((op) => op.status === 'UNKNOWN');
      task.status = unknown ? 'BLOCKED' : 'READY';
      task.stopReason = unknown ? 'UNKNOWN_EFFECT_OR_BILL' : 'INPUT_QUEUED';
      this.host.save(task, 'UserRunYieldedToInbox', {
        runId: run.id,
        submissionId: head.receipt.submissionId,
        dispatchedEffectsPreserved: true,
      });
      return { yielded: true, view: this.read.view(task.id) };
    });
  }

  get(raw: unknown): UserInboxPage {
    const input = GetUserInboxInputSchema.parse(raw);
    this.read.root(input.taskId);
    const all = this.all(input.taskId),
      remaining = all.filter((r) => r.receipt.sequence > input.afterSequence),
      page = remaining.slice(0, input.limit),
      hasMore = remaining.length > page.length;
    return {
      items: page.map((r) => r.receipt),
      total: all.length,
      pending: all.flatMap(({ receipt }) => {
        if (receipt.status !== 'QUEUED' && receipt.status !== 'RECEIVED') return [];
        const { submissionId, sequence, messageExcerpt, messageTruncated } = receipt;
        return [{ submissionId, sequence, messageExcerpt, messageTruncated }];
      }),
      hasMore,
      nextAfterSequence: hasMore ? page.at(-1)!.receipt.sequence : null,
    };
  }

  submission(raw: unknown): UserSubmissionResult | null {
    const input = GetUserSubmissionInputSchema.parse(raw);
    this.read.root(input.taskId);
    const record = this.records.getRecord<UserInboxRecord>('user-inbox', input.submissionId);
    if (
      !record ||
      record.receipt.taskId !== input.taskId ||
      record.receipt.submissionId !== input.submissionId
    )
      return null;
    return { receipt: record.receipt, view: this.read.view(input.taskId) };
  }

  submit(raw: unknown): UserSubmissionResult {
    const input = SubmitUserMessageInputSchema.parse(raw),
      requestHash = createHash('sha256').update(canonicalJson(input)).digest('hex');
    return this.host.write(() => {
      const existing = this.records.getRecord<UserInboxRecord>('user-inbox', input.submissionId);
      if (existing) {
        if (
          existing.requestHash !== requestHash ||
          existing.receipt.taskId !== input.taskId ||
          existing.receipt.submissionId !== input.submissionId
        )
          fail('SUBMISSION_ID_CONFLICT', 'Submission identity already binds another payload');
        return { receipt: existing.receipt, view: this.read.view(existing.receipt.taskId) };
      }
      const task = this.read.task(input.taskId),
        state = this.read.state(task.id);
      this.read.root(task.id);
      const all = this.all(task.id),
        pending = this.pending(task.id);
      const materialAware =
        !!input.attachments ||
        pending.some((item) => item.fence.materialsHash !== undefined) ||
        this.host.attachmentCount(task.id) > 0;
      if (all.length >= 2000) fail('INBOX_LIMIT', 'Submission history hard limit reached');
      const artifact = this.artifacts.put(input.message),
        { message: _message, ...metadata } = input,
        record: UserInboxRecord = {
          requestHash,
          request: metadata,
          messageBytes: artifact.size,
          ...(input.attachments
            ? { attachmentReferenceBytes: Buffer.byteLength(canonicalJson(input.attachments)) }
            : {}),
          fence: {
            inputVersion: task.inputVersion,
            ownerEpoch: task.ownerEpoch,
            contractVersion: task.contractVersion,
            authorizationVersion: task.authorizationVersion,
            mode: task.mode,
            bindingHash: createHash('sha256')
              .update(canonicalJson(task.modelBinding))
              .digest('hex'),
            collaborationId: state.collaborationId ?? null,
            ...(materialAware ? { materialsHash: this.host.materialsHash(task.id) } : {}),
          },
          receipt: {
            ...(input.attachments ? { attachments: input.attachments } : {}),
            submissionId: input.submissionId,
            taskId: task.id,
            sequence: (all.at(-1)?.receipt.sequence ?? 0) + 1,
            predecessorId:
              all.filter((r) => r.receipt.status !== 'REJECTED').at(-1)?.receipt.submissionId ??
              null,
            enqueuedAt: new Date().toISOString(),
            intent: input.intent,
            status: 'RECEIVED',
            reason: null,
            messageArtifactHash: artifact.hash,
            runPolicy: input.runPolicy ?? null,
            messageExcerpt: Array.from(input.message).slice(0, 512).join(''),
            messageTruncated: Array.from(input.message).length > 512,
            admitted: {
              inputVersion: input.expectedInputVersion,
              contractVersion: input.expectedContractVersion,
              authorizationVersion: input.expectedAuthorizationVersion,
              ownerEpoch: input.expectedOwnerEpoch,
              runId: input.expectedRunId,
            },
            applied: null,
          },
        };
      this.put(record);
      const stale =
        input.expectedInputVersion !== task.inputVersion ||
        input.expectedContractVersion !== task.contractVersion ||
        input.expectedAuthorizationVersion !== task.authorizationVersion ||
        input.expectedOwnerEpoch !== task.ownerEpoch ||
        input.expectedRunId !== state.runId;
      const run = state.runId ? this.read.run(state.runId, task.id) : null;
      let reason =
        task.status === 'CANCELLED'
          ? 'TASK_STOPPED'
          : stale
            ? 'STALE_SUBMISSION_AUTHORITY'
            : pending.length >= 32 ||
                pending.reduce(
                  (n, r) =>
                    n +
                    (r.messageBytes ?? Buffer.byteLength(r.request.message ?? '')) +
                    (r.attachmentReferenceBytes ?? 0),
                  0,
                ) +
                  artifact.size +
                  (record.attachmentReferenceBytes ?? 0) >
                  256 * 1024
              ? 'INBOX_LIMIT'
              : ['SAVE', 'ADVANCE'].includes(input.intent) &&
                  (pending.length > 0 ||
                    run?.state === 'ACTIVE' ||
                    run?.state === 'PAUSING' ||
                    this.barrier(task))
                ? 'SUBMISSION_REQUIRES_QUEUE_OR_INTERRUPT'
                : null;
      if (!reason && input.attachments) {
        try {
          this.host.validateAttachments(task.id, input.attachments);
        } catch (error) {
          reason = error instanceof HoraeError ? error.code : 'ATTACHMENT_INVALID';
        }
      }
      if (reason) {
        this.reject(record, reason);
        return { receipt: record.receipt, view: this.read.view(task.id) };
      }
      if (input.intent === 'INTERRUPT') {
        for (const older of pending) this.reject(older, 'SUPERSEDED_BY_INTERRUPT');
        this.host.stopRun(task, 'USER_INPUT_INTERRUPT', true);
        this.host.invalidateTools(task.id, 'USER_INPUT_INTERRUPT');
        task.ownerEpoch++;
        task.status = 'READY';
        task.stopReason = 'USER_INPUT_INTERRUPT';
        this.host.save(task, 'UserInputInterruptRequested', { submissionId: input.submissionId });
        record.fence.ownerEpoch = task.ownerEpoch;
      }
      record.receipt.status = 'QUEUED';
      record.receipt.reason = null;
      this.put(record);
      this.records.appendEvent({
        taskId: task.id,
        type: 'UserSubmissionQueued',
        payload: {
          submissionId: input.submissionId,
          sequence: record.receipt.sequence,
          intent: input.intent,
        },
      });
      if (['SAVE', 'ADVANCE'].includes(input.intent)) this.applyRecord(record);
      return { receipt: record.receipt, view: this.read.view(task.id) };
    });
  }

  private applyRecord(record: UserInboxRecord): void {
    try {
      this.records.transaction(() => {
        const task = this.read.task(record.receipt.taskId),
          state = this.read.state(task.id),
          sequence = state.nextMessageSequence;
        const previousTurn = this.read.turns(task.id).at(-1)?.id ?? null;
        let messageText: string;
        try {
          const bytes = this.artifacts.read(record.receipt.messageArtifactHash);
          if (record.messageBytes !== undefined && bytes.length !== record.messageBytes)
            throw new Error('Input size differs');
          messageText = bytes.toString('utf8');
        } catch {
          fail('SUBMISSION_ARTIFACT_INVALID', 'Submitted input original is missing or corrupt');
        }
        this.host.appendContent(task, this.read.root(task.id), state, messageText);
        const message = this.read
          .messages(task.id)
          .find((m) => m.sequence === sequence && m.role === 'user');
        if (!message) fail('SUBMISSION_APPLY_FAILED', 'Applied message is absent');
        if (record.request.attachments) {
          const association = this.host.activateAttachments(task, record.request.attachments, {
            kind: 'MESSAGE',
            messageId: message.id,
          });
          message.attachmentAssociationId = association.id;
          this.records.putRecord('user-message', message.id, message);
        }
        let runId: string | null = null;
        if (record.request.runPolicy) {
          this.host.start(
            {
              taskId: task.id,
              expectedRevision: task.revision,
              maxSteps: record.request.runPolicy.maxSteps,
            },
            true,
          );
          runId = this.read.state(task.id).runId;
        }
        const current = this.read.task(task.id);
        record.receipt.status = 'APPLIED';
        record.receipt.reason = null;
        record.receipt.applied = {
          ...(record.fence.materialsHash !== undefined
            ? {
                authorizationVersion: current.authorizationVersion,
                materialsHash: this.host.materialsHash(task.id),
              }
            : {}),
          inputVersion: current.inputVersion,
          ownerEpoch: current.ownerEpoch,
          messageId: message.id,
          runId,
          appliedAfterTurnId: previousTurn,
        };
        this.put(record);
        this.records.appendEvent({
          taskId: task.id,
          type: 'UserSubmissionApplied',
          payload: { submissionId: record.receipt.submissionId, ...record.receipt.applied },
        });
      });
    } catch (error) {
      this.reject(record, error instanceof HoraeError ? error.code : 'SUBMISSION_APPLY_FAILED');
    }
  }

  resume(raw: unknown): UserSubmissionResult | null {
    const input = ApplyUserInboxInputSchema.parse(raw);
    return this.host.write(() => {
      const task = this.read.task(input.taskId),
        state = this.read.state(task.id),
        head = this.pending(task.id)[0];
      if (
        task.ownerEpoch !== input.expectedOwnerEpoch ||
        state.runId !== input.expectedRunId ||
        head?.receipt.submissionId !== input.expectedSubmissionId
      )
        fail('STALE_INBOX_TARGET', 'Queued input or its current owner changed');
      return this.applyPending({ taskId: task.id, expectedRunId: input.expectedRunId }, true);
    });
  }

  apply(raw: unknown): UserSubmissionResult | null {
    return this.applyPending(raw, false);
  }

  private applyPending(raw: unknown, explicitResume: boolean): UserSubmissionResult | null {
    const input = ProcessUserInboxInputSchema.parse(raw);
    return this.host.write(() => {
      this.read.root(input.taskId);
      let rejected: UserInboxRecord | null = null;
      for (const record of this.pending(input.taskId)) {
        const task = this.read.task(input.taskId),
          state = this.read.state(task.id),
          run = state.runId ? this.read.run(state.runId, task.id) : null;
        if (input.expectedRunId !== undefined && input.expectedRunId !== state.runId) return null;
        const predecessor = record.receipt.predecessorId
          ? this.records.getRecord<UserInboxRecord>('user-inbox', record.receipt.predecessorId)
          : null;
        const chain = predecessor?.receipt.applied;
        const versions =
          (task.inputVersion === record.fence.inputVersion &&
            task.ownerEpoch === record.fence.ownerEpoch) ||
          (!!chain &&
            chain.inputVersion === task.inputVersion &&
            chain.ownerEpoch === task.ownerEpoch);
        const currentMaterials =
          record.fence.materialsHash === undefined ? undefined : this.host.materialsHash(task.id);
        const directAuthorization =
          task.authorizationVersion === record.fence.authorizationVersion &&
          (record.fence.materialsHash === undefined ||
            record.fence.materialsHash === currentMaterials);
        const inheritedAuthorization =
          !!chain &&
          !!predecessor &&
          record.fence.materialsHash !== undefined &&
          predecessor.fence.authorizationVersion === record.fence.authorizationVersion &&
          predecessor.fence.materialsHash === record.fence.materialsHash &&
          chain.authorizationVersion === task.authorizationVersion &&
          chain.materialsHash === currentMaterials;
        const compatible =
          versions &&
          task.contractVersion === record.fence.contractVersion &&
          (directAuthorization || inheritedAuthorization) &&
          task.mode === record.fence.mode &&
          createHash('sha256').update(canonicalJson(task.modelBinding)).digest('hex') ===
            record.fence.bindingHash &&
          (state.collaborationId ?? null) === record.fence.collaborationId;
        if (task.status === 'CANCELLED' || !compatible) {
          this.reject(
            record,
            task.status === 'CANCELLED' ? 'TASK_STOPPED' : 'SUBMISSION_AUTHORITY_CHANGED',
          );
          rejected = record;
          continue;
        }
        if (
          this.barrier(task) ||
          (!explicitResume &&
            !['SAVE', 'ADVANCE', 'INTERRUPT'].includes(record.request.intent) &&
            run &&
            ['PAUSED', 'PAUSING'].includes(run.state))
        )
          return null;
        if (
          !explicitResume &&
          run?.state === 'STOPPED' &&
          run.reason === 'USER_INTERRUPTED' &&
          record.request.intent !== 'INTERRUPT'
        )
          return null;
        if (
          run?.state === 'ACTIVE' &&
          run.stepsAllocated === 0 &&
          predecessor?.receipt.applied?.runId === run.id
        )
          return null;
        this.applyRecord(record);
        return { receipt: record.receipt, view: this.read.view(task.id) };
      }
      return rejected ? { receipt: rejected.receipt, view: this.read.view(input.taskId) } : null;
    });
  }
}
