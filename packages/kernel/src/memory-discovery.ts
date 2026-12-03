import { memoryRetrievalState } from './memory-retrieval-state.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { TaskMemoryEntry } from '../../contracts/src/context-runtime.js';
import type { ExperienceAction, ProjectExperience } from '../../contracts/src/runtime-learning.js';
import type { MemorySelectionQuery } from '../../contracts/src/context-memory.js';
import type {
  TaskResourceSnapshot,
  ResourcePreferences,
} from '../../contracts/src/model-resources.js';
import type { NavigationProject, ConversationRecord } from '../../contracts/src/navigation.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import { memorySourceChange } from './memory-lineage.js';
import { memoryUtility } from './memory-selection.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import type { ProcedurePackage } from '../../contracts/src/procedures.js';
import { acceptMemoryPublication, commitMemoryPublication } from './memory-publication.js';
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

export interface MemoryCaseCard {
  id: string;
  version: string;
  projectId: string;
  key: string;
  kind: string;
  summary: string;
  conditions: TaskMemoryEntry['conditions'];
  assessment: ReturnType<typeof memoryUtility>;
  sourceTaskId: string;
  counterexample: boolean;
}
export class MemoryDiscoveryAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private source(taskId: string) {
    const task = this.store.getRecord<Task>('task', taskId);
    const membership = this.store.getRecord<ConversationRecord>('navigation-conversation', taskId);
    const project = membership?.projectId
      ? this.store.getRecord<NavigationProject>('navigation-project', membership.projectId)
      : null;
    const grant = this.store.getRecord<{
      state: string;
      authorizationVersion: number;
      snapshotId: string;
    }>('user-project-grant', taskId);
    return task &&
      project &&
      !project.deletedAt &&
      grant?.state === 'ACTIVE' &&
      grant.authorizationVersion === task.authorizationVersion &&
      project.roots.some((r) => r.snapshotId === grant.snapshotId)
      ? { task, project }
      : null;
  }
  private allowed(task: Task, scopeId: string | null) {
    if (scopeId) {
      const scope = this.store.getRecord<ClusterScope>('cluster-scope', scopeId);
      if (
        scope?.taskId !== task.id ||
        !scope.allowedTools.some((t) => t === 'project.read' || t === 'workspace.read')
      )
        return [];
    }
    const frozen =
      this.store.getRecord<TaskResourceSnapshot>('task-resources', task.id)?.preferences
        .memoryProjectIds ?? [];
    const current =
      this.store.getRecord<ResourcePreferences>('resource-preferences', 'current')
        ?.memoryProjectIds ?? [];
    const own = this.store.getRecord<ConversationRecord>(
      'navigation-conversation',
      task.id,
    )?.projectId;
    return frozen.filter((id) => id !== own && current.includes(id));
  }
  cases(task: Task, scopeId: string | null, query: MemorySelectionQuery, all = false) {
    const allowed = this.allowed(task, scopeId);
    return this.store
      .listRecords<TaskMemoryEntry>('task-memory')
      .filter((entry) => {
        if (!this.casePublished(entry) || entry.state !== 'ACTIVE') return false;
        if (!query.includeArchived && memoryRetrievalState(this.store, entry) === 'ARCHIVED')
          return false;
        const source = this.source(entry.taskId);
        return (
          source &&
          allowed.includes(source.project.id) &&
          entry.authorizationVersion === source.task.authorizationVersion &&
          !memorySourceChange(this.store, this.artifacts, [entry.version])
        );
      })
      .map((entry) => {
        const source = this.source(entry.taskId)!;
        const assessment = memoryUtility(entry, query);
        return {
          entry,
          card: {
            id: entry.id,
            version: entry.version,
            projectId: source.project.id,
            key: entry.key,
            kind: entry.kind ?? 'HYPOTHESIS',
            summary: entry.content.slice(0, 384),
            conditions: entry.conditions,
            assessment,
            sourceTaskId: entry.taskId,
            counterexample:
              !!entry.details?.relations?.some((r) => r.kind === 'CONTRADICTS') ||
              !!entry.details?.failureSignals?.length,
          } satisfies MemoryCaseCard,
        };
      })
      .filter((r) => all || r.card.assessment.relevance > 0)
      .sort(
        (a, b) =>
          b.card.assessment.score - a.card.assessment.score || a.entry.id.localeCompare(b.entry.id),
      );
  }
  discover(
    task: Task,
    scopeId: string | null,
    query: MemorySelectionQuery,
    policyHash: string | null,
  ) {
    const key = hash([
      this.store.memoryCatalogRevision(),
      task.id,
      scopeId,
      task.authorizationVersion,
      task.inputVersion,
      task.contractVersion,
      task.criteria,
      query,
      policyHash,
      this.allowed(task, scopeId),
    ]);
    const cached = this.store.getRecord<{ cards: MemoryCaseCard[] }>('memory-discovery', key);
    // Stable catalogs reuse the selection. New cases and eligibility changes
    // invalidate empty results too, before revalidating the disclosed versions.
    if (cached && cached.cards.every((c) => this.readableCase(task, scopeId, c.id, c.version)))
      return { ...cached, cacheHit: true };
    const candidates = this.cases(task, scopeId, query);
    const cards = candidates.slice(0, 2).map((c) => c.card);
    const counterexample = candidates.find((c) => c.card.counterexample)?.card;
    if (counterexample && !cards.some((c) => c.id === counterexample.id))
      cards.splice(1, 1, counterexample);
    this.store.putRecord('memory-discovery', key, {
      cards,
      taskId: task.id,
      scopeId,
      query,
      policyHash,
    });
    this.store.appendEvent({
      taskId: task.id,
      type: 'CrossProjectMemoryDiscovered',
      payload: { key, scopeId, ids: cards.map((c) => c.id) },
    });
    return { cards, cacheHit: false };
  }
  readableCase(task: Task, scopeId: string | null, id: string, version: string) {
    const entry = this.store.getRecord<TaskMemoryEntry>('task-memory', id);
    const source = entry ? this.source(entry.taskId) : null;
    return (
      !!entry &&
      entry.version === version &&
      this.casePublished(entry) &&
      entry.state === 'ACTIVE' &&
      !!source &&
      this.allowed(task, scopeId).includes(source.project.id) &&
      entry.authorizationVersion === source.task.authorizationVersion &&
      !memorySourceChange(this.store, this.artifacts, [entry.version])
    );
  }
  private casePublished(entry: TaskMemoryEntry) {
    return (
      entry.scopeId === null ||
      this.store
        .listRecords<ProjectExperience>('project-memory')
        .some(
          (p) =>
            p.status === 'ACTIVE' &&
            p.sourceMemoryId === entry.id &&
            p.sourceMemoryVersion === entry.version,
        )
    );
  }
  personal(task: Task, query?: MemorySelectionQuery) {
    const entries = this.store
      .listRecords<ProjectExperience>('personal-memory')
      .filter(
        (e) =>
          e.status === 'ACTIVE' &&
          (query?.includeArchived || memoryRetrievalState(this.store, e) !== 'ARCHIVED') &&
          !memorySourceChange(this.store, this.artifacts, [e.sourceMemoryVersion], new Set(), true),
      );
    if (query)
      entries.sort((a, b) => memoryUtility(b, query).score - memoryUtility(a, query).score);
    else entries.sort((a, b) => b.sequence - a.sequence);
    const limits = new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest
      .memory;
    const selected = entries
      .filter((e) => !query || memoryUtility(e, query).status !== 'CONDITION_MISMATCH')
      .slice(0, limits.projectEntries);
    while (selected.length && Buffer.byteLength(canonicalJson(selected)) > limits.maxBytes)
      selected.pop();
    return {
      entries: selected,
      proposals: this.store
        .listRecords<ProjectExperience>('personal-memory-proposal')
        .filter((e) => e.sourceTaskId === task.id && ['PROPOSED', 'CONFLICTED'].includes(e.status))
        .slice(-8),
    };
  }
  readablePersonal(_task: Task, id: string, version: string) {
    const entry = this.store.getRecord<ProjectExperience>('personal-memory', id);
    return (
      !!entry &&
      entry.version === version &&
      entry.status === 'ACTIVE' &&
      !memorySourceChange(this.store, this.artifacts, [entry.sourceMemoryVersion], new Set(), true)
    );
  }
  act(
    task: Task,
    scopeId: string | null,
    operationId: string,
    action: ExperienceAction,
    user: boolean,
    index: number,
  ) {
    if (action.action === 'PROPOSE') {
      const memory = this.store.getRecord<TaskMemoryEntry>('task-memory', action.memoryId);
      if (
        !memory ||
        memory.taskId !== task.id ||
        memory.scopeId !== scopeId ||
        memory.version !== action.memoryVersion ||
        memory.state !== 'ACTIVE' ||
        memory.authorizationVersion !== task.authorizationVersion ||
        memory.inputVersion !== task.inputVersion ||
        memorySourceChange(this.store, this.artifacts, [memory.version])
      )
        fail('EXPERIENCE_SOURCE_CHANGED', 'Use current source-bound memory');
      if (!(
        memory.kind === 'PROCEDURE' ||
        (memory.kind === 'FACT' && memory.details?.preference?.scope === 'USER_DEFAULT')
      ))
        fail(
          'PERSONAL_EXPERIENCE_KIND',
          'Publish a reusable procedure or an explicit long-term preference',
        );
      if (
        memory.kind === 'PROCEDURE' &&
        (!memory.details?.procedureHash ||
          this.store.getRecord<ProcedurePackage>('procedure', memory.details.procedureHash)
            ?.state !== 'PUBLISHED')
      )
        fail(
          'PROCEDURE_VALIDATION_REQUIRED',
          'Personal procedures must pass independent subsequent-task and negative-case validation',
        );
      const proposalId = 'personal-proposal-' + hash([operationId, index]).slice(0, 40);
      const sequence = this.store.appendEvent({
        taskId: task.id,
        type: 'PersonalExperienceProposed',
        payload: { proposalId, memoryVersion: memory.version },
      });
      const body = {
        id: 'personal-memory-' + hash(action.key).slice(0, 40),
        target: 'PERSONAL' as const,
        projectId: this.source(task.id)?.project.id ?? '',
        key: action.key,
        kind: memory.kind!,
        content: memory.content,
        ...(memory.details ? { details: memory.details } : {}),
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
        snapshotHash: memory.dependencies?.snapshotHash ?? memory.version,
        environmentHash: memory.dependencies?.environmentHash ?? null,
        expectedVersion: action.expectedVersion,
        proposedBy: scopeId ?? 'root',
        acceptedBy: null,
        proposalId,
        sequence,
        status: 'PROPOSED' as const,
        reason: null,
        previousVersion: null,
      };
      const proposalHash = this.artifacts.put(canonicalJson(body)).hash;
      this.store.putRecord('personal-memory-proposal', proposalId, {
        ...body,
        proposalHash,
        version: proposalHash,
      });
      return { status: 'PROPOSED', proposalId, proposalHash };
    }
    if (!user || scopeId)
      fail(
        'PERSONAL_PUBLICATION_REVIEW_REQUIRED',
        'Personal publication requires explicit user review',
      );
    if (action.action === 'RETIRE') {
      const entry = this.store.getRecord<ProjectExperience>('personal-memory', action.entryId);
      if (!entry || entry.version !== action.expectedVersion)
        fail('EXPERIENCE_VERSION_CONFLICT', 'Personal experience changed');
      return this.commit({
        ...entry,
        status: 'RETIRED',
        previousVersion: entry.version,
        reason: action.reason,
        acceptedBy: 'user',
      });
    }
    const proposal = this.store.getRecord<ProjectExperience>(
      'personal-memory-proposal',
      action.proposalId,
    );
    if (
      !proposal ||
      proposal.sourceTaskId !== task.id ||
      proposal.proposalHash !== action.proposalHash
    )
      fail('EXPERIENCE_PROPOSAL_NOT_FOUND', 'Personal proposal is not in this task');
    if (!['PROPOSED', 'CONFLICTED'].includes(proposal.status))
      return { status: proposal.status, version: proposal.version };
    if (action.action === 'REJECT') {
      this.store.putRecord('personal-memory-proposal', proposal.proposalId, {
        ...proposal,
        status: 'REJECTED',
        reason: action.reason,
      });
      return { status: 'REJECTED', proposalId: proposal.proposalId };
    }
    if (memorySourceChange(this.store, this.artifacts, [proposal.sourceMemoryVersion]))
      fail('SOURCE_MEMORY_CHANGED', 'Recheck the proposal after source changes');
    return acceptMemoryPublication(this.store, this.artifacts, 'PERSONAL', proposal, 'user');
  }
  private commit(entry: ProjectExperience) {
    return commitMemoryPublication(this.store, this.artifacts, 'PERSONAL', entry);
  }
}
