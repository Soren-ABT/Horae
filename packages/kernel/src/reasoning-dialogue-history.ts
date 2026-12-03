import { createHash } from 'node:crypto';
import { HoraeError, type Task } from '../../contracts/src/index.js';
import type { AttachmentAssociation } from '../../contracts/src/attachments.js';
import type {
  ClusterMessage,
  ClusterPlan,
  ClusterScope,
  ClusterTurn,
} from '../../contracts/src/cluster.js';
import type { HistoryImportReport } from '../../contracts/src/history-import.js';
import { ProjectManifestSchema, type ProjectSnapshotSummary } from '../../contracts/src/project.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type { TaskForkRecord } from '../../contracts/src/task-branch.js';
import type {
  UserMessageRecord,
  UserProjectGrant,
  UserTaskRoot,
  UserToolRequest,
  UserTurnRecord,
  UserWorkspace,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import type {
  DialogueHistoryEntry,
  DialogueHistorySnapshot,
} from './reasoning-dialogue-context.js';
import { orderedScopeToolResults } from './scope-tool-history.js';
import { toolRuleView } from './tool-rule-state.js';

const hashText = (value: string) => createHash('sha256').update(value).digest('hex');

function publicMessages(store: Store, taskId: string): UserMessageRecord[] {
  return store
    .recordsForTask<UserMessageRecord>('user-message', taskId)
    .filter((message) => !message.internal && !message.reasoningWorkUnitId)
    .sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
}

function sourceMaterials(store: Store, artifacts: ArtifactStore, task: Task) {
  const entries: DialogueHistoryEntry[] = [];
  const allowed = task.allowedCapabilities;
  const workspace = store.getRecord<UserWorkspace>('user-workspace', task.id);
  const grant = store.getRecord<UserProjectGrant>('user-project-grant', task.id);
  let project: DialogueHistorySnapshot['project'] = null;
  if (
    allowed.includes('workspace.read') &&
    workspace?.state === 'ACTIVE' &&
    workspace.authorizationVersion === task.authorizationVersion
  ) {
    const head = JSON.parse(artifacts.read(workspace.revisionHash).toString('utf8')) as {
      project: ProjectSnapshotSummary;
    };
    project = { workspaceId: workspace.id, manifestHash: head.project.manifestHash };
  } else if (
    allowed.includes('project.read') &&
    grant?.state === 'ACTIVE' &&
    grant.authorizationVersion === task.authorizationVersion
  ) {
    project = { snapshotId: grant.snapshotId, manifestHash: grant.manifestHash };
  }
  if (project) {
    const manifest = ProjectManifestSchema.parse(
      JSON.parse(artifacts.read(project.manifestHash).toString('utf8')),
    );
    const manifestHash = project.manifestHash;
    for (const file of manifest.entries) {
      entries.push({
        id: 'project-' + hashText(manifestHash + ':' + file.path),
        kind: 'material',
        artifactHash: file.artifactHash,
        label: file.path,
        sequence: null,
      });
    }
  }
  if (allowed.includes('knowledge.read')) {
    const knowledge = new KnowledgeAuthority(store, artifacts);
    for (const binding of knowledge.authorizedBindings(task.id)) {
      const permitted = binding.documentIds ? new Set(binding.documentIds) : null;
      for (const doc of knowledge.load(binding).documents) {
        if (permitted && !permitted.has(doc.id)) continue;
        entries.push({
          id: 'knowledge-' + hashText(binding.generationHash + ':' + doc.id),
          kind: 'material',
          artifactHash: doc.artifactHash,
          label: doc.path,
          sequence: null,
          knowledge: { binding, documentId: doc.id },
        });
      }
    }
  }
  return { project, entries };
}

export type ToolDisclosable = (task: Task, tool: UserToolRequest) => boolean;

function toolHistory(
  store: Store,
  task: Task,
  messages: UserMessageRecord[],
  disclosable: ToolDisclosable | undefined,
  cutoff?: number,
): DialogueHistoryEntry[] {
  if (!disclosable) return [];
  const anchors = new Map(messages.flatMap((m) => (m.turnId ? [[m.turnId, m.sequence]] : [])));
  return store.recordsForTask<UserToolRequest>('user-tool-request', task.id).flatMap((tool) => {
    if (
      !tool.resultArtifactHash ||
      tool.consumer?.workUnitId ||
      (tool.consumer?.scopeId && tool.consumer.scopeId !== 'root') ||
      store.getRecord<UserTurnRecord>('user-turn', tool.sourceTurnId)?.reasoning ||
      !disclosable(task, tool)
    )
      return [];
    const consumed = tool.consumedByTurn ? anchors.get(tool.consumedByTurn) : undefined;
    const started = anchors.get(tool.sourceTurnId);
    // An inherited result must be associated with a visible consuming turn before the fork.
    if (cutoff !== undefined && (consumed === undefined || consumed > cutoff)) return [];
    return [
      {
        id: 'tool-' + tool.id,
        kind: 'tool' as const,
        artifactHash: tool.resultArtifactHash,
        label: tool.call.name,
        sequence: consumed === undefined ? (started ?? null) : consumed - 0.5,
      },
    ];
  });
}

function previousReports(
  store: Store,
  taskId: string,
  anchors: Map<string, number>,
  inherited = false,
) {
  return store
    .recordsForTask<
      ReasoningWorkUnit & {
        dialogue?: { reportArtifactHash?: string; deliveredTurnId?: string };
      }
    >('reasoning-work-unit', taskId)
    .flatMap((unit) => {
      const delivered = unit.dialogue;
      if (
        !delivered?.reportArtifactHash ||
        !delivered.deliveredTurnId ||
        (unit.consumer && unit.consumer.scopeId !== 'root')
      )
        return [];
      const turn = store.getRecord<UserTurnRecord>('user-turn', delivered.deliveredTurnId);
      if (turn?.taskId !== taskId || turn.status === 'ADMITTED' || turn.status === 'SUPERSEDED')
        return [];
      const sequence = anchors.get(turn.id) ?? null;
      if (inherited && sequence === null) return [];
      return [
        {
          id: 'report-' + hashText(unit.workUnitId + ':' + delivered.reportArtifactHash),
          kind: 'report' as const,
          artifactHash: delivered.reportArtifactHash,
          label: '已交付主会话的推理报告',
          sequence,
        },
      ];
    });
}

function attachmentHistory(
  store: Store,
  taskId: string,
  messages: Map<string, number>,
): DialogueHistoryEntry[] {
  return store.recordsForTask<AttachmentAssociation>('task-attachment', taskId).flatMap((link) => {
    const sequence = link.target.kind === 'ROOT_GOAL' ? 0 : messages.get(link.target.messageId);
    if (sequence === undefined) return [];
    return link.items.map((item) => ({
      id: 'attachment-' + hashText(link.id + ':' + item.id),
      kind: 'attachment' as const,
      artifactHash: item.document.artifactHash,
      originalArtifactHash: item.originalHash,
      label: item.fileName,
      sequence,
      associationId: link.id,
      knowledge: { binding: item.binding, documentId: item.document.id },
    }));
  });
}

export function currentScope(store: Store, task: Task, scopeId: string) {
  const scope = store.getRecord<ClusterScope>('cluster-scope', scopeId);
  const pointer = store.getRecord<{ planId: string }>('cluster-current', task.id);
  const plan = pointer && store.getRecord<ClusterPlan>('cluster-plan', pointer.planId);
  if (
    !scope ||
    !plan ||
    scope.taskId !== task.id ||
    scope.planId !== plan.id ||
    plan.authorizationVersion !== task.authorizationVersion ||
    plan.inputVersion !== task.inputVersion ||
    plan.contractVersion !== task.contractVersion
  )
    throw new HoraeError('REASONING_HISTORY_STALE', 'The original work package is unavailable');
  return scope;
}

function scopedHistory(store: Store, task: Task, scope: ClusterScope): DialogueHistoryEntry[] {
  const entry = (
    id: string,
    artifactHash: string,
    label: string,
    detail?: Partial<DialogueHistoryEntry>,
  ) => ({
    id,
    kind: 'scope' as const,
    artifactHash,
    label,
    sequence: null,
    ...detail,
  });
  const messages = store
    .recordsForTask<ClusterMessage>('cluster-message', task.id)
    .filter(
      (m) =>
        m.planId === scope.planId &&
        m.authorizationVersion === task.authorizationVersion &&
        (m.from === scope.id || m.to === scope.id),
    )
    .sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
  const turns = store
    .recordsForTask<ClusterTurn>('cluster-turn', task.id)
    .filter(
      (turn) =>
        turn.planId === scope.planId &&
        turn.scopeId === scope.id &&
        turn.authorizationVersion === task.authorizationVersion &&
        turn.observed &&
        turn.status === 'SETTLED' &&
        turn.responseArtifactHash,
    )
    .sort((a, b) => a.scopeEpoch - b.scopeEpoch || a.ordinal - b.ordinal);
  const tools = orderedScopeToolResults(store, scope.id).filter(
    (tool) =>
      tool.taskId === task.id &&
      tool.planId === scope.planId &&
      tool.authorizationVersion === task.authorizationVersion &&
      tool.resultId &&
      (!tool.call ||
        scope.allowedTools.includes(tool.call.name as ClusterScope['allowedTools'][number])),
  );
  return [
    entry('scope-packet-' + scope.id, scope.packetArtifactHash, '原工作包'),
    ...scope.packet.artifactHashes.map((hash) =>
      entry('scope-artifact-' + hash, hash, '工作包原件'),
    ),
    ...messages.map((m) =>
      entry('scope-message-' + m.id, m.artifactHash, m.from + ' → ' + m.to + ' ' + m.type),
    ),
    ...turns.map((turn) =>
      entry('scope-stage-' + turn.id, turn.responseArtifactHash!, '原工作包已发布阶段'),
    ),
    ...tools.map((tool) =>
      entry(
        'scope-tool-' + tool.resultId!,
        tool.artifactHash,
        tool.call?.name ?? '工作包工具结果',
        {
          scopedToolId: tool.resultId!,
          ...(tool.knowledge?.documentIds?.length === 1
            ? {
                knowledge: { binding: tool.knowledge, documentId: tool.knowledge.documentIds[0]! },
              }
            : {}),
        },
      ),
    ),
  ];
}

function branchHistory(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  messages: UserMessageRecord[],
  toolDisclosable?: ToolDisclosable,
) {
  const entries: DialogueHistoryEntry[] = [];
  const importGaps: DialogueHistorySnapshot['importGaps'] = [];
  const visited = new Set<string>();
  let branchId: string | undefined = task.id;
  let anchors = new Map(messages.map((message) => [message.id, message.sequence]));
  while (branchId && !visited.has(branchId)) {
    visited.add(branchId);
    const imported = store.getRecord<HistoryImportReport>('history-import', branchId);
    if (imported) {
      importGaps.push({
        state: imported.state,
        omittedToolBlocks: imported.omittedToolBlocks,
        missingParents: imported.missingParents,
        omittedAttachments: imported.omittedAttachments,
      });
      const currentMessages = publicMessages(store, branchId);
      for (const attachment of imported.attachments ?? []) {
        const message = currentMessages.find((item) => item.sequence === attachment.sequence);
        const sequence = message ? anchors.get(message.id) : undefined;
        if (branchId !== task.id && sequence === undefined) continue;
        entries.push({
          id: 'imported-attachment-' + hashText(branchId + ':' + attachment.id),
          kind: 'attachment',
          artifactHash: attachment.state === 'RETAINED' ? attachment.artifactHash : null,
          label: '导入附件 ' + (attachment.mimeType ?? ''),
          sequence: sequence ?? null,
        });
      }
    }
    entries.push(...attachmentHistory(store, branchId, anchors));
    const fork: TaskForkRecord | undefined = store.getRecord('task-fork', branchId);
    if (!fork) break;
    const parent: Task | undefined = store.getRecord('task', fork.parentTaskId);
    if (!parent) break;
    const forkSource = JSON.parse(artifacts.read(fork.sourceArtifactHash).toString('utf8')) as {
      messages: Array<Pick<UserMessageRecord, 'id' | 'sequence' | 'role' | 'artifactHash'>>;
    };
    const childMessages = publicMessages(store, branchId);
    const parentAnchors = new Map<string, number>();
    for (const [index, copied] of forkSource.messages.entries()) {
      const child = childMessages[index];
      if (
        copied.sequence > fork.throughSequence ||
        !child ||
        child.artifactHash !== copied.artifactHash ||
        child.role !== copied.role
      )
        continue;
      const sequence = anchors.get(child.id);
      if (sequence !== undefined) parentAnchors.set(copied.id, sequence);
    }
    const parentMessages = publicMessages(store, parent.id).filter((m) => parentAnchors.has(m.id));
    const parentToChild = new Map(
      parentMessages.map((m) => [m.sequence, parentAnchors.get(m.id)!]),
    );
    entries.push(
      ...previousReports(
        store,
        parent.id,
        new Map(
          parentMessages.flatMap((message) =>
            message.turnId ? [[message.turnId, parentAnchors.get(message.id)!]] : [],
          ),
        ),
        true,
      ),
    );
    for (const item of toolHistory(
      store,
      parent,
      parentMessages,
      toolDisclosable,
      fork.throughSequence,
    )) {
      const childSequence =
        item.sequence === null ? undefined : parentToChild.get(item.sequence + 0.5);
      const original = store.getRecord<UserToolRequest>('user-tool-request', item.id.slice(5));
      // A fork does not inherit arbitrary effects or revoked tool-output authority.
      if (childSequence === undefined || !original || !toolDisclosable?.(task, original)) continue;
      // A copied prefix does not grant access to files that the child cannot open independently.
      const childGrant = store.getRecord<UserProjectGrant>('user-project-grant', task.id);
      if (
        original.knowledge
          ? !new KnowledgeAuthority(store, artifacts).bindingAuthorized(task.id, original.knowledge)
          : !(
              task.allowedCapabilities.includes('project.read') &&
              childGrant?.state === 'ACTIVE' &&
              childGrant.authorizationVersion === task.authorizationVersion &&
              childGrant.manifestHash === original.manifestHash
            )
      )
        continue;
      entries.push({ ...item, sequence: childSequence - 0.5 });
    }
    anchors = parentAnchors;
    branchId = fork.parentTaskId;
  }
  return { entries, importGaps };
}

export function freezeDialogueHistory(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  toolDisclosable?: ToolDisclosable,
  scopeId?: string,
): DialogueHistorySnapshot {
  const root = store.getRecord<UserTaskRoot>('user-root', task.id);
  if (!root)
    throw new HoraeError('REASONING_HISTORY_INVALID', 'The main conversation is unavailable');
  const messages = publicMessages(store, task.id);
  const entries: DialogueHistoryEntry[] = messages.map((message) => ({
    id: message.id,
    kind: 'message',
    artifactHash: message.artifactHash,
    label: message.role,
    role: message.role,
    sequence: message.sequence,
  }));
  entries.push(...toolHistory(store, task, messages, toolDisclosable));
  entries.push(
    ...previousReports(
      store,
      task.id,
      new Map(messages.flatMap((m) => (m.turnId ? [[m.turnId, m.sequence]] : []))),
    ),
  );
  const branch = branchHistory(store, artifacts, task, messages, toolDisclosable);
  entries.push(...branch.entries);
  const scope = scopeId && scopeId !== 'root' ? currentScope(store, task, scopeId) : undefined;
  if (scope) entries.push(...scopedHistory(store, task, scope));
  const sources = sourceMaterials(store, artifacts, task);
  return {
    version: 1,
    taskId: task.id,
    authorizationVersion: task.authorizationVersion,
    ruleFingerprint: toolRuleView(store, task.id).fingerprint,
    root: {
      goal: root.goal,
      hardConstraints: root.hardConstraints,
      acceptanceCriteria: root.acceptanceCriteria,
    },
    entries: [...new Map(entries.map((entry) => [entry.id, entry])).values()].sort(
      (a, b) => (a.sequence ?? Infinity) - (b.sequence ?? Infinity) || a.id.localeCompare(b.id),
    ),
    materials: sources.entries,
    project: sources.project,
    ...(scope
      ? {
          scope: {
            id: scope.id,
            planId: scope.planId,
            epoch: scope.epoch,
            packetHash: scope.packetArtifactHash,
          },
        }
      : {}),
    importGaps: branch.importGaps,
  };
}
