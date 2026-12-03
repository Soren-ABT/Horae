import {
  ExperienceControlSchema,
  PublishHarnessPolicySchema,
  SelectHarnessPolicySchema,
  type RuntimeLearningView,
} from '../../contracts/src/runtime-learning.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { ProjectMemoryAuthority } from './project-memory.js';
import { MemoryFeedbackAuthority } from './memory-feedback.js';

import { MemoryPolicyEvolutionAuthority } from './memory-policy-evolution.js';
import { ProcedureAuthority } from './procedure-state.js';

import { MemoryMaintenanceAuthority } from './memory-maintenance.js';
import { MemoryControlSchema } from '../../contracts/src/memory-control.js';
import { memoryRetrievalState } from './memory-retrieval-state.js';
import { contextManagerInstructions } from './context-manager-instructions.js';
import { MemoryDiscoveryAuthority } from './memory-discovery.js';

import { TaskMemoryAuthority } from './context-runtime.js';

import { canonicalJson, type Operation, type Task } from '../../contracts/src/index.js';

import { ArtifactStore, type Store } from '../../storage/src/index.js';

import { GetUserTaskInputSchema } from '../../contracts/src/user-task.js';

import type { MemoryControl } from '../../contracts/src/memory-control.js';
export interface UserLearningPort {
  task(id: string): Task;
  operations(taskId: string): Operation[];
  fail(code: string, message: string): never;
  userWrite<T>(action: () => T): T;
  save(task: Task, type: string, detail: unknown): void;
  fence(task: Task, payload: { ownerEpoch: number; expectedRevision?: number }): void;
  active(task: Task): void;
}
/** Owns user memory retrieval controls, experience review and next-run policy selection. */
export class UserLearningAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: UserLearningPort,
  ) {}
  userRuntimeLearning(raw: unknown): RuntimeLearningView {
    const input = GetUserTaskInputSchema.parse(raw),
      task = this.host.task(input.taskId);
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts);
    const maintenance = new MemoryMaintenanceAuthority(this.store, this.artifacts).jobs(task.id);
    const operations = this.host.operations(task.id),
      maintenanceIds = new Set(maintenance.map((j) => j.id));
    const maintenanceCost = operations
      .filter((o) =>
        maintenanceIds.has((o.arguments as { contextJobId?: string }).contextJobId ?? ''),
      )
      .reduce((n, o) => n + (o.actualCost ?? 0), 0);
    const searchTasks = new MemoryPolicyEvolutionAuthority(this.store, this.artifacts).searchTasks(
      policy.list().map((p) => p.hash),
    );
    const offlineSearch = searchTasks.includes(task.id)
      ? operations.reduce((n, o) => n + (o.actualCost ?? 0), 0)
      : 0;
    return {
      taskId: task.id,
      revision: task.revision,
      currentPolicyHash: policy.current(task.id).hash,
      nextPolicyHash:
        this.store.getRecord<{ hash: string }>('task-policy-selection', task.id)?.hash ?? null,
      policies: policy.list(),
      project: new ProjectMemoryAuthority(this.store, this.artifacts).view(task, null),
      sharedMemories: [
        ...this.store
          .listRecords<import('../../contracts/src/runtime-learning.js').ProjectExperience>(
            'project-memory',
          )
          .filter((m) =>
            new ProjectMemoryAuthority(this.store, this.artifacts).readable(
              task,
              null,
              m.id,
              m.version,
            ),
          ),
        ...this.store
          .listRecords<import('../../contracts/src/runtime-learning.js').ProjectExperience>(
            'personal-memory',
          )
          .filter((m) =>
            new MemoryDiscoveryAuthority(this.store, this.artifacts).readablePersonal(
              task,
              m.id,
              m.version,
            ),
          ),
      ].map((m) => ({ ...m, retrievalState: memoryRetrievalState(this.store, m) })),
      memoryFeedback: new MemoryFeedbackAuthority(this.store, this.artifacts).view(
        task,
        null,
        true,
      ),
      memories: this.store
        .recordsForTask<import('../../contracts/src/context-runtime.js').TaskMemoryEntry>(
          'task-memory',
          task.id,
        )
        .filter((m) => m.authorizationVersion === task.authorizationVersion)
        .map((m) => ({ ...m, retrievalState: memoryRetrievalState(this.store, m) })),
      maintenance: maintenance.map((j) => ({
        id: j.id,
        state: j.state,
        reason: j.reason,
        calls: j.calls,
        allocation: j.maintenance!.allocation,
        eventCutoff: j.maintenance!.eventCutoff,
      })),
      procedures: new ProcedureAuthority(this.store, this.artifacts).cards(task, null),
      costs: {
        unit: task.budgetUnit ?? 'modelCalls',
        solving: offlineSearch
          ? 0
          : operations.reduce((n, o) => n + (o.actualCost ?? 0), 0) - maintenanceCost,
        memoryMaintenance: offlineSearch ? 0 : maintenanceCost,
        offlineSearch,
      },
      trace: this.store
        .events(task.id)
        .filter((e) => /Policy|Experience|Context|Candidate|Memory|Procedure/.test(e.type))
        .slice(-32)
        .map((e) => ({ sequence: e.seq, type: e.type, payload: e.payload })),
    };
  }
  userMemoryControl(raw: unknown): RuntimeLearningView {
    const input = MemoryControlSchema.parse(raw);
    return this.host.userWrite(() => {
      const task = this.host.task(input.taskId);
      if (task.revision !== input.expectedRevision)
        this.host.fail('VERSION_CONFLICT', 'Task changed; refresh before updating memory');
      const action = input.action;
      if (action.kind === 'REGISTER_PROCEDURE_CASE')
        return {
          ...this.userRuntimeLearning({ taskId: task.id }),
          procedureCase: new ProcedureAuthority(this.store, this.artifacts).registerValidationCase(
            task,
            action.scopeId,
            action.validation,
          ),
        };
      if (action.kind === 'READ_SOURCE') return this.readSource(task, action);
      if (action.kind === 'READ_PROCEDURE')
        return {
          ...this.userRuntimeLearning({ taskId: task.id }),
          procedureDetail: new ProcedureAuthority(this.store, this.artifacts).detail(
            task,
            null,
            action.version,
          ),
        };
      if (action.kind === 'ARCHIVE' || action.kind === 'RESTORE') {
        const kind =
          action.target === 'TASK'
            ? 'task-memory'
            : action.target === 'PROJECT'
              ? 'project-memory'
              : 'personal-memory';
        const entry = this.store.getRecord<{
          id: string;
          version: string;
          taskId?: string;
          sourceTaskId?: string;
        }>(kind, action.memoryId);
        if (!entry || entry.version !== action.expectedVersion)
          this.host.fail(
            'MEMORY_VERSION_CONFLICT',
            'Memory changed; refresh before changing retrieval state',
          );
        if (
          action.target === 'TASK'
            ? entry.taskId !== task.id
            : action.target === 'PROJECT'
              ? !new ProjectMemoryAuthority(this.store, this.artifacts).readable(
                  task,
                  null,
                  entry.id,
                  entry.version,
                )
              : !new MemoryDiscoveryAuthority(this.store, this.artifacts).readablePersonal(
                  task,
                  entry.id,
                  entry.version,
                )
        )
          this.host.fail('MEMORY_SCOPE_DENIED', 'Memory is outside this task scope');
        this.store.putRecord('memory-retrieval-state', entry.id, {
          state: action.kind === 'ARCHIVE' ? 'ARCHIVED' : 'DEFAULT',
          version: entry.version,
        });
      } else if (action.kind === 'PUBLISH_PROCEDURE')
        new ProcedureAuthority(this.store, this.artifacts).publish(task, action.version);
      else if (['CREATE_V4_POLICY', 'CREATE_V5_POLICY', 'CREATE_V6_POLICY'].includes(action.kind)) {
        this.createPolicy(task, action.kind);
      }
      this.host.save(task, 'MemoryControlApplied', { action });
      return this.userRuntimeLearning({ taskId: task.id });
    });
  }
  userExperience(raw: unknown): RuntimeLearningView {
    const input = ExperienceControlSchema.parse(raw);
    return this.host.userWrite(() => {
      const task = this.host.task(input.taskId);
      this.host.fence(task, {
        ownerEpoch: task.ownerEpoch,
        expectedRevision: input.expectedRevision,
      });
      const receipt = new ProjectMemoryAuthority(this.store, this.artifacts).apply(
        task,
        null,
        `experience-user:${task.id}:${task.revision}`,
        [input.action],
        true,
      ) as Array<{ status: string; reason?: string }>;
      if (receipt[0]?.reason)
        this.host.fail(receipt[0].reason, 'Experience action was not applied');
      this.host.save(task, 'UserExperienceReviewed', { action: input.action.action, receipt });
      return this.userRuntimeLearning({ taskId: task.id });
    });
  }
  userPublishPolicy(raw: unknown) {
    const input = PublishHarnessPolicySchema.parse(raw);
    return this.host.userWrite(() =>
      new HarnessPolicyAuthority(this.store, this.artifacts).publish(input.manifest),
    );
  }
  userSelectPolicy(raw: unknown): RuntimeLearningView {
    const input = SelectHarnessPolicySchema.parse(raw);
    return this.host.userWrite(() => {
      const task = this.host.task(input.taskId);
      this.host.fence(task, {
        ownerEpoch: task.ownerEpoch,
        expectedRevision: input.expectedRevision,
      });
      this.host.active(task);
      // Selection is for the next new run only. It never changes a resumed run or an issued request.
      new HarnessPolicyAuthority(this.store, this.artifacts).select(
        task.id,
        input.policyHash,
        input.allowExperimental,
      );
      this.host.save(task, 'UserNextRunPolicySelected', { policyHash: input.policyHash });
      return this.userRuntimeLearning({ taskId: task.id });
    });
  }
  private readSource(
    task: Task,
    action: Extract<MemoryControl['action'], { kind: 'READ_SOURCE' }>,
  ): RuntimeLearningView {
    const memory = this.store.getRecord<
      import('../../contracts/src/context-runtime.js').TaskMemoryEntry
    >('task-memory', action.memoryId);
    if (
      !memory ||
      memory.taskId !== task.id ||
      !new TaskMemoryAuthority(this.store, this.artifacts).readable(
        task,
        memory.scopeId,
        memory.id,
        action.memoryVersion,
      )
    )
      this.host.fail('MEMORY_SCOPE_DENIED', 'Read a current memory source in this task');
    const source = memory.sourceBindings?.[action.sourceIndex];
    if (!source)
      this.host.fail(
        'MEMORY_SOURCE_MISSING',
        'This version does not contain the requested source binding',
      );
    let bytes: Buffer;
    try {
      bytes = this.artifacts.read(source.contentHash);
    } catch {
      bytes = this.artifacts
        .read(source.artifactHash)
        .subarray(source.offsetBytes, source.offsetBytes + source.lengthBytes);
    }
    if (
      action.offsetBytes > bytes.length ||
      (action.offsetBytes < bytes.length && (bytes[action.offsetBytes]! & 0xc0) === 0x80)
    )
      this.host.fail('MEMORY_SOURCE_RANGE', 'Use the returned next offset at a UTF-8 boundary');
    let end = Math.min(bytes.length, action.offsetBytes + action.maxBytes);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    return {
      ...this.userRuntimeLearning({ taskId: task.id }),
      sourceDetail: {
        source,
        content: bytes.subarray(action.offsetBytes, end).toString('utf8'),
        offsetBytes: action.offsetBytes,
        totalBytes: bytes.length,
        nextOffsetBytes: end < bytes.length ? end : null,
      },
    };
  }
  private createPolicy(task: Task, kind: MemoryControl['action']['kind']) {
    const policies = new HarnessPolicyAuthority(this.store, this.artifacts),
      base = policies.current(task.id).manifest,
      instructions = contextManagerInstructions();
    this.artifacts.put(canonicalJson(instructions.files));
    const learningInstructions = this.artifacts.put(
      'Use exact bindings, source-bound memory and declared applications. Discover at new subproblems. Verify transfer conditions using current inputs. Consolidate settled evidence incrementally; preserve counterexamples.',
    );
    const v4 = {
      ...base,
      version: 4 as const,
      name: 'Horae 双模式记忆学习 v4',
      implementation: 'runtime-policy-v4',
      manager: {
        enabled: true,
        role: 'CONTEXT',
        instructionBundleHash: instructions.hash,
        maxModelCalls: 3,
        maxReadCalls: 8,
        maxReadBytes: 65536,
        maxCandidateCount: 128,
        maxCandidateBytes: 24576,
      },
      memoryLearning: {
        representation: 'SOURCE_BOUND_V2',
        query: 'LEXICAL',
        discovery: 'NEW_PROBLEM',
        discoveryCards: 2,
        feedback: 'DECLARED_APPLICATION_AND_RECEIPT',
        consolidation: 'EVENT_BOUND',
        procedures: 'VERSIONED',
        instructionBundleHash: learningInstructions.hash,
        programs: [],
      },
    };
    if ('delegation' in v4) delete (v4 as Record<string, unknown>).delegation;
    if ('toolSurface' in v4) delete (v4 as Record<string, unknown>).toolSurface;
    if ('contextReuse' in v4) delete (v4 as Record<string, unknown>).contextReuse;
    policies.publish(
      kind !== 'CREATE_V4_POLICY'
        ? {
            ...v4,
            version: kind === 'CREATE_V6_POLICY' ? 6 : 5,
            implementation: kind === 'CREATE_V6_POLICY' ? 'runtime-policy-v6' : 'runtime-policy-v5',
            name:
              kind === 'CREATE_V6_POLICY' ? 'Horae 工具与记忆实验 v6' : 'Horae 双模式派发协作 v5',
            manager: 'manager' in base ? base.manager : v4.manager,
            memoryLearning: 'memoryLearning' in base ? base.memoryLearning : v4.memoryLearning,
            delegation: {
              workPlans: true,
              selection: 'VERIFIED_METRIC',
              sharing: 'PURPOSE_BOUND',
              decisions: 'OBLIGATION_RULES',
              closingWorkerCalls: 1,
            },
            ...(kind === 'CREATE_V6_POLICY'
              ? {
                  toolSurface: { mode: 'DIRECT', coreTools: [] },
                  contextReuse: {
                    sharedKnowledge: false,
                    selection: 'INCREMENTAL',
                    history: 'PAIRED',
                    procedureCatalog: true,
                  },
                }
              : {}),
          }
        : v4,
    );
  }
}
