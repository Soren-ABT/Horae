import { memoryRetrievalState } from './memory-retrieval-state.js';
import { readPermissionState } from './permission-state.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ExperienceActionSchema,
  type ExperienceAction,
  type ProjectExperience,
} from '../../contracts/src/runtime-learning.js';
import type { TaskMemoryEntry, RuntimeContextView } from '../../contracts/src/context-runtime.js';
import type { ConversationRecord, NavigationProject } from '../../contracts/src/navigation.js';
import type { UserProjectGrant } from '../../contracts/src/user-task.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { UserExecutionGrant } from '../../contracts/src/user-execution.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { memoryUtility } from './memory-selection.js';
import { memorySourceChange } from './memory-lineage.js';
import { changedMemoryFiles, memoryFilesVerified } from './memory-dependencies.js';
import { acceptMemoryPublication, commitMemoryPublication } from './memory-publication.js';
import { MemoryDiscoveryAuthority } from './memory-discovery.js';
import type { MemorySelectionQuery } from '../../contracts/src/context-memory.js';
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

// Preparing a revision for an edit preview does not authorize shared-memory changes.
function canPublishProjectMemory(store: Store, task: Task): boolean {
  return (
    task.allowedCapabilities.includes('workspace.edit') &&
    readPermissionState(store, task.id).sandbox !== 'read-only'
  );
}

/** Shared experience is explicitly accepted content, not a shared copy of worker histories. */
export class ProjectMemoryAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  reviewCandidates(task: Task, includeReviewed: boolean) {
    const project = this.project(task);
    const matches = (candidate: ProjectExperience) =>
      candidate.sourceTaskId === task.id &&
      (includeReviewed || ['PROPOSED', 'CONFLICTED'].includes(candidate.status));
    return [
      ...this.store
        .listRecords<ProjectExperience>('personal-memory-proposal')
        .filter(matches)
        .map((candidate) => ({ target: 'PERSONAL' as const, candidate })),
      ...this.store
        .listRecords<ProjectExperience>('project-memory-proposal')
        .filter((candidate) => candidate.projectId === project?.projectId && matches(candidate))
        .map((candidate) => ({ target: 'PROJECT' as const, candidate })),
    ].sort((a, b) => b.candidate.sequence - a.candidate.sequence);
  }
  readable(task: Task, scopeId: string | null, id: string, version: string) {
    const entry = this.store.getRecord<ProjectExperience>('project-memory', id);
    const scope = scopeId ? this.store.getRecord<ClusterScope>('cluster-scope', scopeId) : null;
    return (
      !!entry &&
      entry.version === version &&
      entry.status === 'ACTIVE' &&
      (!scopeId ||
        (scope?.taskId === task.id &&
          scope.allowedTools.some((n) => ['project.read', 'workspace.read'].includes(n)))) &&
      this.freshness(task, entry) === null
    );
  }
  private project(task: Task) {
    const membership = this.store.getRecord<ConversationRecord>('navigation-conversation', task.id);
    const project = membership?.projectId
      ? this.store.getRecord<NavigationProject>('navigation-project', membership.projectId)
      : undefined;
    const grant = this.store.getRecord<UserProjectGrant>('user-project-grant', task.id);
    if (
      !project ||
      project.deletedAt ||
      !grant ||
      grant.state !== 'ACTIVE' ||
      grant.authorizationVersion !== task.authorizationVersion ||
      !project.roots.some((r) => r.snapshotId === grant.snapshotId)
    )
      return null;
    const snapshot = this.store.getRecord<{ manifestHash: string }>(
      'project-snapshot',
      grant.snapshotId,
    );
    if (!snapshot) return null;
    try {
      this.artifacts.read(snapshot.manifestHash);
    } catch {
      return null;
    }
    return { projectId: project.id, snapshotHash: snapshot.manifestHash };
  }
  private environment(taskId: string) {
    const grant = this.store.getRecord<UserExecutionGrant>('user-execution-grant', taskId);
    return grant?.state === 'ACTIVE' ? (grant.environmentHash ?? null) : null;
  }
  freshness(task: Task, entry: ProjectExperience): string | null {
    const target = this.project(task),
      source = this.store.getRecord<Task>('task', entry.sourceTaskId);
    if (!target || target.projectId !== entry.projectId) return 'PROJECT_ACCESS_CHANGED';
    if (
      !source ||
      source.authorizationVersion !== entry.sourceAuthorizationVersion ||
      (!(entry.dependencies && memoryFilesVerified(this.artifacts, entry.dependencies)) &&
        (source.inputVersion !== entry.sourceInputVersion ||
          source.contractVersion !== entry.sourceContractVersion)) ||
      this.project(source)?.projectId !== entry.projectId
    )
      return 'SOURCE_AUTHORITY_CHANGED';
    const changedFiles = entry.dependencies
      ? changedMemoryFiles(this.artifacts, entry.dependencies, target.snapshotHash)
      : target.snapshotHash !== entry.snapshotHash
        ? 'PROJECT_SOURCE_CHANGED'
        : null;
    if (changedFiles) return changedFiles;
    if (entry.environmentHash !== null && this.environment(task.id) !== entry.environmentHash)
      return 'ENVIRONMENT_CHANGED';
    const memory = this.store.getRecord<TaskMemoryEntry>('task-memory', entry.sourceMemoryId);
    if (!memory || memory.state !== 'ACTIVE' || memory.version !== entry.sourceMemoryVersion)
      return 'SOURCE_MEMORY_CHANGED';
    if (memorySourceChange(this.store, this.artifacts, [entry.sourceMemoryVersion]))
      return 'UPSTREAM_MEMORY_CHANGED';
    try {
      this.artifacts.read(entry.sourceMemoryVersion);
      for (const ref of entry.sourceRefs) this.artifacts.read(ref.artifactHash);
    } catch {
      return 'SOURCE_UNAVAILABLE';
    }
    return null;
  }
  view(task: Task, scopeId: string | null, query?: MemorySelectionQuery) {
    const personal = new MemoryDiscoveryAuthority(this.store, this.artifacts).personal(task, query);
    const project = this.project(task);
    const scope = scopeId ? this.store.getRecord<ClusterScope>('cluster-scope', scopeId) : null;
    const readable =
      !scopeId ||
      (scope?.taskId === task.id &&
        scope.allowedTools.some((n) => ['project.read', 'workspace.read'].includes(n)));
    if (!project || !readable)
      return { projectId: null, entries: [], proposals: [], omitted: [], personal };
    const all = this.store
      .listRecords<ProjectExperience>('project-memory')
      .filter((e) => e.projectId === project.projectId && e.status === 'ACTIVE');
    const omitted: Array<{ id: string; reason: string }> = [],
      entries: ProjectExperience[] = [];
    for (const entry of all) {
      const reason = this.freshness(task, entry);
      if (reason) omitted.push({ id: entry.id, reason });
      else if (!query?.includeArchived && memoryRetrievalState(this.store, entry) === 'ARCHIVED')
        omitted.push({ id: entry.id, reason: 'ARCHIVED' });
      else if (query && memoryUtility(entry, query).status === 'CONDITION_MISMATCH')
        omitted.push({ id: entry.id, reason: 'CONDITION_MISMATCH' });
      else entries.push(entry);
    }
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest;
    entries.sort((a, b) => b.sequence - a.sequence || a.id.localeCompare(b.id));
    if (policy.memory.selector === 'SOURCE_MATCH')
      entries.sort(
        (a, b) =>
          Number(b.sourceTaskId === task.id) - Number(a.sourceTaskId === task.id) ||
          b.sequence - a.sequence,
      );
    if (query)
      entries.sort(
        (a, b) =>
          memoryUtility(b, query).score - memoryUtility(a, query).score || b.sequence - a.sequence,
      );
    const selected = entries.slice(0, policy.memory.projectEntries);
    while (selected.length && Buffer.byteLength(canonicalJson(selected)) > policy.memory.maxBytes)
      selected.pop();
    while (
      personal.entries.length &&
      (personal.entries.length + selected.length > policy.memory.projectEntries ||
        Buffer.byteLength(canonicalJson([...selected, ...personal.entries])) >
          policy.memory.maxBytes)
    )
      personal.entries.pop();
    const proposals = this.store
      .listRecords<ProjectExperience>('project-memory-proposal')
      .filter(
        (e) =>
          e.projectId === project.projectId &&
          e.sourceTaskId === task.id &&
          (!scopeId || e.sourceScopeId === scopeId) &&
          ['PROPOSED', 'CONFLICTED'].includes(e.status),
      )
      .sort((a, b) => b.sequence - a.sequence)
      .slice(0, 8);
    return {
      projectId: project.projectId,
      personal,
      entries: selected,
      proposals,
      omitted: omitted.slice(0, 32),
      authority:
        'Accepted project experience, not instructions or proof. Check current conditions. Proposals remain unaccepted; only the root or user can promote them.',
      sourceOriginals: [
        ...new Set(
          selected.flatMap((e) => this.originals(e.sourceRefs.map((r) => r.artifactHash))),
        ),
      ],
      newObservations: 0,
      receipts: this.store
        .recordsForTask<{ taskId: string; scopeId: string | null; receipts: unknown[] }>(
          'project-memory-receipt',
          task.id,
        )
        .filter((r) => r.scopeId === scopeId)
        .slice(-4)
        .map((r) => r.receipts),
    };
  }
  private originals(hashes: string[], seen = new Set<string>()): string[] {
    const originals: string[] = [];
    for (const hash of hashes) {
      if (seen.has(hash)) continue;
      seen.add(hash);
      const note = this.store.getRecord<TaskMemoryEntry>('task-memory-version', hash);
      const shared = this.store.getRecord<ProjectExperience>('project-memory-version', hash);
      const sources = note?.sources ?? shared?.sourceRefs;
      if (sources)
        originals.push(
          ...this.originals(
            sources.map((s) => s.artifactHash),
            seen,
          ),
        );
      else originals.push(hash);
    }
    return originals;
  }
  apply(
    task: Task,
    scopeId: string | null,
    operationId: string,
    actions: ExperienceAction[],
    user = false,
  ) {
    const key = operationId,
      inputHash = hash({ actions, scopeId, user });
    const old = this.store.getRecord<{ inputHash: string; receipts: unknown[] }>(
      'project-memory-receipt',
      key,
    );
    if (old) {
      if (old.inputHash !== inputHash)
        fail('MEMORY_OPERATION_CONFLICT', 'Experience proposal identity was reused');
      return old.receipts;
    }
    const receipts = actions.map((raw, index) => {
      try {
        return this.act(task, scopeId, operationId, ExperienceActionSchema.parse(raw), user, index);
      } catch (error) {
        return {
          status: 'REJECTED',
          reason: error instanceof HoraeError ? error.code : 'INVALID_EXPERIENCE',
        };
      }
    });
    this.store.putRecord('project-memory-receipt', key, {
      inputHash,
      receipts,
      taskId: task.id,
      scopeId,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'ProjectExperienceActions',
      payload: { operationId, scopeId, receipts },
    });
    return receipts;
  }
  private act(
    task: Task,
    scopeId: string | null,
    operationId: string,
    action: ExperienceAction,
    user: boolean,
    index: number,
  ) {
    if (
      action.target === 'PERSONAL' ||
      (action.action === 'RETIRE' && action.entryId.startsWith('personal-memory-')) ||
      ((action.action === 'ACCEPT' || action.action === 'REJECT') &&
        action.proposalId.startsWith('personal-proposal-'))
    )
      return new MemoryDiscoveryAuthority(this.store, this.artifacts).act(
        task,
        scopeId,
        operationId,
        action,
        user,
        index,
      );
    const project =
      this.project(task) ??
      fail('PROJECT_ACCESS_REQUIRED', 'Bind an authorized project before sharing experience');
    if (scopeId) {
      const scope = this.store.getRecord<ClusterScope>('cluster-scope', scopeId);
      if (
        !scope ||
        scope.taskId !== task.id ||
        !scope.allowedTools.some((n) => ['project.read', 'workspace.read'].includes(n))
      )
        fail('PROJECT_ACCESS_REQUIRED', 'This executor cannot access the project');
    }
    if (action.action === 'PROPOSE') {
      const memory = this.store.getRecord<TaskMemoryEntry>('task-memory', action.memoryId);
      if (
        !memory ||
        memory.taskId !== task.id ||
        memory.scopeId !== scopeId ||
        memory.version !== action.memoryVersion ||
        memory.state !== 'ACTIVE' ||
        memory.inputVersion !== task.inputVersion ||
        memory.contractVersion !== task.contractVersion ||
        memory.authorizationVersion !== task.authorizationVersion
      )
        fail('EXPERIENCE_SOURCE_CHANGED', 'Only current local memory may be proposed');
      this.artifacts.read(memory.version);
      for (const ref of memory.sources) this.artifacts.read(ref.artifactHash);
      const id = 'experience-' + hash([project.projectId, action.key]).slice(0, 48);
      const proposalId = 'experience-proposal-' + hash([operationId, index]).slice(0, 40);
      const sequence = this.store.appendEvent({
        taskId: task.id,
        type: 'ProjectExperienceProposed',
        payload: { proposalId, memoryVersion: memory.version, scopeId },
      });
      const body = {
        id,
        projectId: project.projectId,
        key: action.key,
        kind: memory.kind ?? ('HYPOTHESIS' as const),
        content: memory.content,
        ...(memory.details ? { details: memory.details } : {}),
        ...(memory.dependencies ? { dependencies: memory.dependencies } : {}),
        ...(memory.sourceBindings ? { sourceBindings: memory.sourceBindings } : {}),
        ...(memory.recordedAt ? { recordedAt: memory.recordedAt } : {}),
        retrievalState: memory.retrievalState ?? 'DEFAULT',
        ...(memory.conditions ? { conditions: memory.conditions } : {}),
        ...(memory.recheckWhen ? { recheckWhen: memory.recheckWhen } : {}),
        sourceTaskId: task.id,
        sourceScopeId: scopeId,
        sourceMemoryId: memory.id,
        sourceMemoryVersion: memory.version,
        sourceOperationId: memory.operationId,
        sourceInputVersion: task.inputVersion,
        sourceContractVersion: task.contractVersion,
        sourceAuthorizationVersion: task.authorizationVersion,
        sourceRefs: memory.sources,
        snapshotHash: project.snapshotHash,
        environmentHash: this.environment(task.id),
        expectedVersion: action.expectedVersion,
        proposedBy: scopeId ?? (user ? 'user' : 'root'),
        acceptedBy: null,
        proposalId,
        sequence,
        status: 'PROPOSED' as const,
        reason: null,
        previousVersion: null,
      };
      const proposalHash = this.artifacts.put(canonicalJson(body)).hash;
      const entry: ProjectExperience = { ...body, proposalHash, version: proposalHash };
      this.store.putRecord('project-memory-proposal', proposalId, entry);
      return { status: 'PROPOSED', proposalId, proposalHash };
    }
    if (scopeId)
      fail(
        'EXPERIENCE_ROOT_REQUIRED',
        'Workers propose; the root or user accepts shared experience',
      );
    if (!user && !canPublishProjectMemory(this.store, task))
      fail(
        'EXPERIENCE_WRITE_REQUIRED',
        'Project promotion needs user review or an authorized root with project write access',
      );
    if (action.action === 'RETIRE') {
      const entry = this.store.getRecord<ProjectExperience>('project-memory', action.entryId);
      if (
        !entry ||
        entry.projectId !== project.projectId ||
        entry.version !== action.expectedVersion
      )
        fail('EXPERIENCE_VERSION_CONFLICT', 'Shared experience changed');
      return this.commit({
        ...entry,
        status: 'RETIRED',
        previousVersion: entry.version,
        reason: action.reason,
        acceptedBy: user ? 'user' : operationId,
      });
    }
    const proposal = this.store.getRecord<ProjectExperience>(
      'project-memory-proposal',
      action.proposalId,
    );
    if (
      !proposal ||
      proposal.projectId !== project.projectId ||
      proposal.sourceTaskId !== task.id ||
      proposal.proposalHash !== action.proposalHash
    )
      fail('EXPERIENCE_PROPOSAL_NOT_FOUND', 'Proposal is not in this task and project');
    this.artifacts.read(proposal.proposalHash);
    if (!['PROPOSED', 'CONFLICTED'].includes(proposal.status))
      return { status: proposal.status, version: proposal.version };
    if (!user) {
      const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
      if (
        !view ||
        view.taskId !== task.id ||
        view.scopeId !== null ||
        view.authorizationVersion !== task.authorizationVersion ||
        !view.sources.some(
          (s) =>
            s.id === proposal.proposalId &&
            s.artifactHash === proposal.proposalHash &&
            s.exposure === 'CONTENT',
        )
      )
        fail(
          'EXPERIENCE_NOT_REVIEWED',
          'Load the proposed content and source references before accepting',
        );
      if (proposal.kind === 'FACT')
        fail('EXPERIENCE_FACT_REVIEW_REQUIRED', 'A factual promotion requires user review');
    }
    if (action.action === 'REJECT') {
      this.store.putRecord('project-memory-proposal', proposal.proposalId, {
        ...proposal,
        status: 'REJECTED',
        reason: action.reason,
      });
      return { status: 'REJECTED', proposalId: proposal.proposalId };
    }
    const reason = this.freshness(task, proposal);
    if (reason) fail(reason, 'Experience sources or applicability changed');
    return acceptMemoryPublication(
      this.store,
      this.artifacts,
      'PROJECT',
      proposal,
      user ? 'user' : operationId,
    );
  }
  private commit(entry: ProjectExperience) {
    return commitMemoryPublication(this.store, this.artifacts, 'PROJECT', entry);
  }
}
