import { createHash } from 'node:crypto';
import { HoraeError, canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  ReadSessionCheckpointsSchema,
  RewindSessionTargetSchema,
} from '../../contracts/src/session-rewind.js';
import type {
  RewindSessionFiles,
  SessionCheckpointPage,
  SessionFileRewindResult,
  SessionRewindResult,
} from '../../contracts/src/session-api.js';
import type { ForkUserTaskInput } from '../../contracts/src/task-branch.js';
import {
  RevertChangeSetInputSchema,
  type RevertChangeSetView,
} from '../../contracts/src/review.js';
import type { WorkspaceRevision } from '../../contracts/src/workspace.js';
import type {
  UserMessageRecord,
  UserTaskState,
  UserWorkspace,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { publicSessionMessagesSql, sessionMessageExcerpt } from './session-public-history.js';
import { requireUserSession } from './session-records.js';
import {
  workspacePublicationCommand,
  type WorkspacePublicationAuthority,
} from './workspace-publication-authority.js';
import type { ChangeReviewAuthority } from './change-review-state.js';

const CHECKPOINT_MESSAGES = `
  SELECT message.json ${publicSessionMessagesSql} AND json_extract(message.json,'$.taskId')=?
    AND json_extract(message.json,'$.role')='user'`;
const SEQUENCE = "json_extract(json,'$.sequence')";
const PAGE_SIZE = 16;

type Data = Pick<Store, 'db' | 'getRecord'>;
type Row = { json: string };

export function checkpointWorkspace(store: Data, task: Task) {
  const workspace = store.getRecord<UserWorkspace>('user-workspace', task.id);
  if (workspace?.state === 'ACTIVE' && workspace.authorizationVersion === task.authorizationVersion)
    return { workspaceId: workspace.id, revisionHash: workspace.revisionHash };
  return undefined;
}

function checkpointMessage(store: Data, taskId: string, sequence: number) {
  const row = store.db.prepare(`${CHECKPOINT_MESSAGES} AND ${SEQUENCE}=?`).get(taskId, sequence) as
    Row | undefined;
  return row ? (JSON.parse(row.json) as UserMessageRecord) : undefined;
}

function workspaceCheckpointBefore(store: Data, taskId: string, sequence: number) {
  return sequence === 0
    ? store.getRecord<UserTaskState>('user-state', taskId)?.rootWorkspaceCheckpoint
    : checkpointMessage(store, taskId, sequence)?.workspaceCheckpoint;
}

function prefixBefore(store: Data, taskId: string, sequence: number): number {
  if (sequence === 0) return 0;
  if (!checkpointMessage(store, taskId, sequence))
    throw new HoraeError(
      'SESSION_CHECKPOINT_NOT_FOUND',
      'Choose the initial goal or a public user message.',
    );
  const row = store.db
    .prepare(
      `
    SELECT ${SEQUENCE} AS sequence ${publicSessionMessagesSql}
    AND json_extract(message.json,'$.taskId')=? AND ${SEQUENCE}<?
    ORDER BY ${SEQUENCE} DESC,id DESC LIMIT 1`,
    )
    .get(taskId, sequence) as { sequence: number } | undefined;
  return row?.sequence ?? 0;
}

export function readSessionCheckpoints(
  store: Data,
  artifacts: Pick<ArtifactStore, 'readRange'>,
  raw: unknown,
): SessionCheckpointPage {
  const { taskId, afterSequence } = ReadSessionCheckpointsSchema.parse(raw);
  const { task, root } = requireUserSession(store, taskId);
  const current = checkpointWorkspace(store, task);
  const workspaceHash = (value: ReturnType<typeof checkpointWorkspace>) =>
    current && value?.workspaceId === current.workspaceId ? value.revisionHash : null;
  const includeGoal = afterSequence === undefined;
  const limit = PAGE_SIZE - Number(includeGoal);
  const rows = store.db
    .prepare(`${CHECKPOINT_MESSAGES} AND ${SEQUENCE}>? ORDER BY ${SEQUENCE},id LIMIT ?`)
    .all(taskId, afterSequence ?? 0, limit + 1) as Row[];
  const checkpoints = rows.slice(0, limit).map(({ json }) => {
    const message = JSON.parse(json) as UserMessageRecord;
    return {
      sequence: message.sequence,
      excerpt: sessionMessageExcerpt(artifacts, message, 512).text,
      workspaceRevisionHash: workspaceHash(message.workspaceCheckpoint),
    };
  });
  if (includeGoal)
    checkpoints.unshift({
      sequence: 0,
      excerpt: Array.from(root.goal).slice(0, 256).join(''),
      workspaceRevisionHash: workspaceHash(workspaceCheckpointBefore(store, taskId, 0)),
    });
  return {
    revision: task.revision,
    checkpoints,
    nextAfterSequence: rows.length > limit ? checkpoints.at(-1)!.sequence : null,
  };
}

interface RewindHost {
  task(taskId: string): Task;
  active(task: Task): void;
  fence(task: Task, expectedRevision: number): void;
  blocked(task: Task): string | null;
  allowWrite(task: Task): boolean;
  state(taskId: string): UserTaskState;
  workspace(taskId: string): UserWorkspace | null;
  revision(hash: string): WorkspaceRevision;
  revert: ChangeReviewAuthority['revert'];
  publish: WorkspacePublicationAuthority['publish'];
  save(task: Task, type: 'ChangeSetReverted', detail: unknown): void;
  availableBudget(taskId: string): number;
  fork(input: ForkUserTaskInput): string;
}

/** A new head is committed only if its physical publication succeeds. */
export class WorkspaceRewindAuthority {
  constructor(
    private readonly store: Pick<Store, 'db' | 'getRecord' | 'putRecord'>,
    private readonly host: RewindHost,
  ) {}

  changeSet(raw: unknown): RevertChangeSetView {
    const input = RevertChangeSetInputSchema.parse(raw);
    const task = this.host.task(input.taskId);
    this.host.fence(task, input.expectedRevision);
    this.host.active(task);
    this.requireWrite(task);
    const view = this.host.revert(input);
    this.publish(task, this.host.workspace(task.id)!, view, input.reason);
    return view;
  }

  rewind(raw: unknown): SessionRewindResult {
    const { taskId, request: input } = RewindSessionTargetSchema.parse(raw);
    const task = this.host.task(taskId);
    this.host.fence(task, input.expectedRevision);
    if (input.scope === 'files') return this.files(task, input);
    const throughSequence = prefixBefore(this.store, task.id, input.beforeSequence);
    const forkId =
      'rewind-' +
      createHash('sha256')
        .update(canonicalJson([task.id, input.requestId]))
        .digest('hex')
        .slice(0, 32);
    const workspace = input.scope === 'both' ? this.files(task, input) : null;
    const continuation = this.host.fork({
      requestId: forkId,
      forkTaskId: input.continuationId ?? forkId,
      taskId: task.id,
      expectedRevision: this.host.task(task.id).revision,
      throughSequence,
      budgetLimit: input.budgetLimit ?? Math.max(0, this.host.availableBudget(task.id)),
      title: 'Rewind: ' + task.title.slice(0, 100),
    });
    return {
      sessionId: continuation,
      sourceSessionId: task.id,
      checkpointSequence: input.beforeSequence,
      workspaceRevisionHash: workspace?.workspaceRevisionHash ?? null,
      restoredPaths: workspace?.restoredPaths ?? 0,
    };
  }

  private files(task: Task, input: RewindSessionFiles): SessionFileRewindResult {
    const blocker = this.host.blocked(task);
    if (blocker)
      throw new HoraeError(
        blocker,
        'Settle the current run and its effects before restoring files.',
      );
    this.requireWrite(task);
    const anchor = workspaceCheckpointBefore(this.store, task.id, input.beforeSequence);
    const workspace = this.host.workspace(task.id);
    if (!anchor || !workspace)
      throw new HoraeError(
        'WORKSPACE_CHECKPOINT_NOT_FOUND',
        'This user message has no recorded workspace head.',
      );
    if (workspace.id !== anchor.workspaceId || !checkpointWorkspace(this.store, task))
      throw new HoraeError(
        'CHECKPOINT_WORKSPACE_CHANGED',
        'The checkpoint belongs to a different workspace.',
      );
    const head = this.host.revision(workspace.revisionHash);
    const target = this.host.revision(anchor.revisionHash);
    if (
      head.sourceRoot !== target.sourceRoot ||
      canonicalJson(head.roots ?? []) !== canonicalJson(target.roots ?? [])
    )
      throw new HoraeError(
        'CHECKPOINT_WORKSPACE_CHANGED',
        'The authorized directories changed after this checkpoint.',
      );
    const result = {
      sessionId: task.id,
      checkpointSequence: input.beforeSequence,
      workspaceRevisionHash: workspace.revisionHash,
      restoredPaths: 0,
    };
    if (head.project.manifestHash === target.project.manifestHash) return result;
    const view = this.host.revert({
      taskId: task.id,
      expectedRevision: task.revision,
      expectedHead: workspace.revisionHash,
      revisionHash: anchor.revisionHash,
    });
    this.publish(task, workspace, view, `Before user message ${input.beforeSequence}`);
    return {
      ...result,
      workspaceRevisionHash: view.revisionHash,
      restoredPaths: view.changeSet.files.length + view.changeSet.hiddenFiles,
    };
  }

  private requireWrite(task: Task): void {
    if (!this.host.allowWrite(task))
      throw new HoraeError('SANDBOX_DENIED', '当前权限预设不允许写入工作副本，撤销已取消');
  }

  private publish(
    task: Task,
    workspace: UserWorkspace,
    view: RevertChangeSetView,
    reason: string,
  ): void {
    this.host.publish(
      task.id,
      workspacePublicationCommand(task.id, workspace.revisionHash, view.revisionHash),
      workspace.revisionHash,
      view.revisionHash,
    );
    workspace.revisionHash = view.revisionHash;
    workspace.sequence = view.changeSet.sequence;
    workspace.review = null;
    this.store.putRecord('workspace-revision', view.revisionHash, {
      taskId: task.id,
      workspaceId: workspace.id,
      revisionHash: view.revisionHash,
    });
    this.store.putRecord('user-workspace', task.id, workspace);
    const state = this.host.state(task.id);
    state.candidate = null;
    this.store.putRecord('user-state', task.id, state);
    this.host.save(task, 'ChangeSetReverted', {
      revisionHash: view.revisionHash,
      revertedRevisionHash: view.revertedRevisionHash,
      files: view.changeSet.files.length + view.changeSet.hiddenFiles,
      reason,
    });
  }
}
