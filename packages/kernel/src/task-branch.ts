import { randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';
import type {
  UserMessageRecord,
  UserTaskRoot,
  UserTaskState,
  UserProjectGrant,
} from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { publicSessionHistory } from './session-public-history.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { ApprovalAuthority } from './approval-state.js';
import { TaskAttachmentAuthority } from './attachment-state.js';
import type { Engine } from './engine.js';

import { HistoricalToolOutcome } from './historical-tool-outcome.js';
export const READONLY_BRANCH_CAPABILITIES = [
  'model.generate',
  'project.list',
  'project.read',
  'project.search',
  'knowledge.search',
  'knowledge.read',
] as const;
export interface InheritedKnowledge {
  taskId: string;
  authorizationVersion: number;
  bindings: KnowledgeBinding[];
}

interface BranchInput {
  parent: Task;
  taskId: string;
  goal: string;
  title: string;
  budgetLimit: number;
  throughSequence: number | 'latest';
  rewindAttachments?: { assertOwner(): void };
}

/** Copy context, never receipts, operations, candidates, memory or authority to write. */
export function createReadOnlyBranch(
  engine: Engine,
  store: Store,
  artifacts: ArtifactStore,
  input: BranchInput,
): { sourceArtifactHash: string; sourceEventSequence: number; throughSequence: number } {
  if (store.getRecord('task', input.taskId))
    throw new HoraeError('ID_CONFLICT', 'Branch task identity already exists');
  const messages = publicSessionHistory(
    store,
    input.parent.id,
    'fork',
    input.throughSequence === 'latest' ? undefined : input.throughSequence,
  );
  const throughSequence = messages.at(-1)?.sequence ?? 0;
  if (input.throughSequence !== 'latest' && input.throughSequence !== throughSequence)
    throw new HoraeError('FORK_BOUNDARY_INVALID', 'Choose an existing public message boundary');
  const retainedIds = new Set(messages.map((message) => message.id));
  const attachments =
    input.rewindAttachments && input.parent.status !== 'CANCELLED'
      ? new TaskAttachmentAuthority(store, artifacts, {
          task: (id) => store.getRecord<Task>('task', id)!,
          assertOwner: input.rewindAttachments.assertOwner,
        })
      : null;
  const retainedAttachments = (attachments?.list(input.parent.id) ?? []).filter(
    (entry) =>
      entry.state === 'ACTIVE' &&
      entry.authorizationVersion === input.parent.authorizationVersion &&
      (entry.target.kind === 'ROOT_GOAL' || retainedIds.has(entry.target.messageId)),
  );
  const root = store.getRecord<UserTaskRoot>('user-root', input.parent.id)!;
  const grant = store.getRecord<UserProjectGrant>('user-project-grant', input.parent.id);
  const workspace = store.getRecord<import('../../contracts/src/user-task.js').UserWorkspace>(
    'user-workspace',
    input.parent.id,
  );
  const revision =
    workspace?.state === 'ACTIVE' &&
    workspace.authorizationVersion === input.parent.authorizationVersion
      ? (JSON.parse(artifacts.read(workspace.revisionHash).toString('utf8')) as {
          project: import('../../contracts/src/project.js').ProjectSnapshotSummary;
        })
      : null;
  const snapshot = revision
    ? engine.projectRegister({
        ...revision.project,
        id: 'workspace-snapshot-' + workspace!.revisionHash,
      })
    : null;
  const snapshotId = snapshot
    ? snapshot.id
    : grant?.state === 'ACTIVE' && grant.authorizationVersion === input.parent.authorizationVersion
      ? grant.snapshotId
      : undefined;
  engine.userCreate(input.taskId, {
    connectionId: root.modelBinding.connectionId,
    connectionRevision: root.modelBinding.connectionRevision,
    priceProfile: root.priceProfile,
    maxOutputTokens: root.maxOutputTokens,
    mode: input.parent.mode,
    goal: input.goal,
    title: input.title,
    hardConstraints: root.hardConstraints,
    acceptanceCriteria: root.acceptanceCriteria,
    budgetMicroUsd: input.budgetLimit,
    ...(snapshotId ? { projectSnapshotId: snapshotId } : {}),
  });
  const child = store.getRecord<Task>('task', input.taskId)!;
  const bindings = new KnowledgeAuthority(store, artifacts).authorizedBindings(
    input.parent.id,
    !input.rewindAttachments,
  );
  child.allowedCapabilities = READONLY_BRANCH_CAPABILITIES.filter(
    (name) =>
      name === 'model.generate' ||
      (name.startsWith('project.')
        ? !!snapshotId
        : (bindings.length > 0 || retainedAttachments.length > 0) &&
          input.parent.allowedCapabilities.includes(name)),
  );
  store.putRecord('task', child.id, child);
  if (bindings.length)
    store.putRecord('inherited-knowledge', child.id, {
      taskId: child.id,
      authorizationVersion: child.authorizationVersion,
      bindings,
    } satisfies InheritedKnowledge);
  new ApprovalAuthority(store, { task: (id) => store.getRecord<Task>('task', id)! }).ensure(
    child.id,
    'ASK',
  );
  const sourceEventSequence = store.lastTaskEventSequence(input.parent.id);
  const source = artifacts.put(
    canonicalJson({
      version: 1,
      parentTaskId: input.parent.id,
      parentRevision: input.parent.revision,
      sourceEventSequence,
      throughSequence,
      root,
      messages,
      snapshotId: snapshotId ?? null,
      knowledgeBindings: bindings,
    }),
  );
  const state = store.getRecord<UserTaskState>('user-state', child.id)!;
  const rootAttachment = retainedAttachments.find((entry) => entry.target.kind === 'ROOT_GOAL');
  if (rootAttachment)
    attachments!.activate(child, rootAttachment.selections, { kind: 'ROOT_GOAL' });
  const attachmentsByMessage = new Map(
    retainedAttachments.flatMap((entry) =>
      entry.target.kind === 'MESSAGE' ? [[entry.target.messageId, entry] as const] : [],
    ),
  );
  const history = new HistoricalToolOutcome(store, artifacts, input.parent.id);
  for (const message of messages) {
    const replacement = history.message(message);
    const artifactHash = replacement ? artifacts.put(replacement).hash : message.artifactHash;
    if (!replacement) artifacts.read(artifactHash);
    const copied: UserMessageRecord = {
      id: randomUUID(),
      taskId: child.id,
      sequence: state.nextMessageSequence++,
      role: message.role,
      inputVersion: child.inputVersion,
      contractVersion: child.contractVersion,
      artifactHash,
      operationId: null,
      turnId: null,
      kind: message.role === 'user' ? 'supplement' : 'answer',
    };
    store.putRecord('user-message', copied.id, copied);
    const attached = attachmentsByMessage.get(message.id);
    if (attached) {
      const association = attachments!.activate(child, attached.selections, {
        kind: 'MESSAGE',
        messageId: copied.id,
      });
      copied.attachmentAssociationId = association.id;
      store.putRecord('user-message', copied.id, copied);
    }
  }
  store.putRecord('user-state', child.id, state);
  return { sourceArtifactHash: source.hash, sourceEventSequence, throughSequence };
}
