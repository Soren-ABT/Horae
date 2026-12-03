import { findTaskRun } from './task-run-record.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { CandidateVersion } from '../../contracts/src/candidates.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  TaskRuntimeBindingSchema,
  type RuntimeRef,
  type TaskRuntimeBinding,
  type SingleRuntimeState,
  type UltraRuntimeState,
  type RuntimeProjection,
} from '../../contracts/src/runtime.js';
import type { UserTaskState, UserToolRequest } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { RuntimeProjectionReads } from './runtime-projection-reads.js';

/** One binding per task. Task semantics, permissions and accounting remain in their existing records. */
export class RuntimeAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  binding(taskId: string): TaskRuntimeBinding | null {
    const value = this.store.getRecord('task-runtime', taskId);
    return value ? TaskRuntimeBindingSchema.parse(value) : null;
  }
  create(
    taskId: string,
    architecture: RuntimeRef['architecture'],
    resourcesSnapshotId = 'legacy-resource-binding',
  ): TaskRuntimeBinding {
    const existing = this.binding(taskId);
    if (existing) {
      if (existing.architecture !== architecture)
        throw new HoraeError(
          'RUNTIME_ARCHITECTURE_CONFLICT',
          'Runtime architecture is already bound',
        );
      return existing;
    }
    const policy = this.artifacts.put(
      canonicalJson({
        version: 1,
        architecture,
        context: 'source-bound-continuous-v1',
        scheduler: architecture === 'SINGLE' ? 'continuous-v1' : 'dependency-budget-v1',
        acceptance: 'human-review',
      }),
    );
    const binding: TaskRuntimeBinding = {
      taskId,
      architecture,
      implementationVersion: architecture === 'SINGLE' ? 'single-v1' : 'ultra-v1',
      generation: 1,
      revision: 1,
      controllerStateId: taskId,
      resourcesSnapshotId,
      policyArtifactHash: policy.hash,
      migrationId: null,
    };
    this.store.putRecord('task-runtime', taskId, binding);
    if (architecture === 'SINGLE') {
      const state: SingleRuntimeState = {
        taskId,
        revision: 1,
        phase: 'READY',
        resumePhase: null,
        runId: null,
        sessionId: null,
        contextViewId: null,
        pendingActionIds: [],
        incumbentCandidateId: null,
        lastEventSequence: 0,
      };
      this.store.putRecord('single-runtime', taskId, state);
    } else {
      const state: UltraRuntimeState = {
        taskId,
        revision: 1,
        teamPhase: 'READY',
        resumePhase: null,
        runId: null,
        commanderSessionId: null,
        planId: null,
        dispatchIntentIds: [],
        integrationCandidateIds: [],
        lastEventSequence: 0,
      };
      this.store.putRecord('ultra-runtime', taskId, state);
    }
    return binding;
  }
  assertCurrent(ref: RuntimeRef | undefined, taskId: string, stopping = false): void {
    const current = this.binding(taskId);
    if (!current && !ref) return;
    if (
      !current ||
      !ref ||
      current.taskId !== ref.taskId ||
      current.architecture !== ref.architecture ||
      current.implementationVersion !== ref.implementationVersion ||
      current.generation !== ref.generation
    )
      throw new HoraeError('STALE_RUNTIME', 'Work belongs to another runtime generation');
    if (current.migrationId && !stopping)
      throw new HoraeError('RUNTIME_MIGRATING', 'Runtime upgrade has stopped new work');
  }
  current(ref: RuntimeRef | undefined, taskId: string): boolean {
    try {
      this.assertCurrent(ref, taskId);
      return true;
    } catch (error) {
      if (
        error instanceof HoraeError &&
        ['STALE_RUNTIME', 'RUNTIME_MIGRATING'].includes(error.code)
      )
        return false;
      throw error;
    }
  }
  ref(taskId: string): RuntimeRef | undefined {
    const b = this.binding(taskId);
    return b
      ? {
          taskId,
          architecture: b.architecture,
          implementationVersion: b.implementationVersion,
          generation: b.generation,
        }
      : undefined;
  }
  projection(taskId: string): RuntimeProjection | null {
    const binding = this.binding(taskId);
    if (!binding) return null;
    const state = this.store.getRecord<SingleRuntimeState | UltraRuntimeState>(
      binding.architecture === 'SINGLE' ? 'single-runtime' : 'ultra-runtime',
      taskId,
    );
    if (!state)
      throw new HoraeError('RUNTIME_STATE_MISSING', 'Runtime binding has no controller state');
    const reads = new RuntimeProjectionReads(this.store);
    const jobs = reads.jobs(taskId, state.runId);
    const operations = jobs.length ? reads.operations(taskId, state.runId) : [];
    const indexes = reads.semanticIndexes(operations);
    const costs = reads.costs(operations, indexes);
    const unit = this.store.getRecord<Task>('task', taskId)?.budgetUnit ?? ('modelCalls' as const);
    const contextManagement = jobs.length
      ? {
          active: jobs.some((j) => ['QUEUED', 'MODEL_READY', 'MODEL_RUNNING'].includes(j.state)),
          calls: jobs.reduce((n, j) => n + j.calls + (j.auxiliaryCalls ?? 0), 0),
          auxiliaryCalls: jobs.reduce((n, j) => n + (j.auxiliaryCalls ?? 0), 0),
          readBytes: jobs.reduce((n, j) => n + j.readBytes, 0),
          spent: operations.reduce((n, o) => n + (o.actualCost ?? 0), 0),
          unit,
          jobs: jobs.slice(-12).map((j) => ({
            id: j.id,
            scopeId: j.consumer.scopeId,
            state: j.state,
            reason: j.reason,
            calls: j.calls + (j.auxiliaryCalls ?? 0),
            readBytes: j.readBytes,
            sourceCount: j.reads.length,
            proposalHash: j.proposalHash,
          })),
        }
      : undefined;
    const reading = reads
      .reading(taskId, state.runId)
      .map(
        ({
          id,
          documentId,
          scopeId,
          consumer,
          deliveredBytes,
          totalBytes,
          coverageComplete,
          analysisReportedComplete,
          allPagesHaveText,
        }) => ({
          id,
          documentId,
          scopeId,
          consumer,
          deliveredBytes,
          totalBytes,
          coverageComplete,
          analysisReportedComplete,
          allPagesHaveText,
        }),
      );
    return {
      ...(this.store.getRecord('runtime-switch-current', taskId)
        ? {
            architectureSwitch: this.store.getRecord<
              import('../../contracts/src/runtime.js').RuntimeArchitectureSwitch
            >('runtime-switch-current', taskId)!,
          }
        : {}),
      binding,
      state,
      readingPlans: reads.plans(taskId, state.runId).map((p) => ({
        id: p.id,
        documentId: p.documentId,
        scopeId: p.consumer.scopeId,
        state: p.state,
        total: p.units.length,
        delivered: p.units.filter((u) => u.delivered).length,
        analyzed: p.units.filter((u) => u.status === 'ANALYZED').length,
        unresolved: p.units.filter((u) =>
          ['UNRESOLVED', 'NEEDS_VISUAL', 'FAILED'].includes(u.status),
        ).length,
        reason: p.reason,
      })),
      semanticIndexes: indexes.map((index) => ({
        id: index.id,
        state: index.status,
        blocks: index.blocks,
        indexedBytes: index.indexedBytes,
        calls: index.calls.length,
        spent: index.calls.reduce((sum, id) => sum + (costs.get(id) ?? 0), 0),
        unit,
        elapsedMs: index.elapsedMs ?? 0,
      })),
      ...(contextManagement ? { contextManagement } : {}),
      ...(reading.length ? { reading } : {}),
    };
  }
  /** Commit the controller projection alongside the task event, never from a UI read. */
  observe(task: Task, eventSequence: number): void {
    const current = this.projection(task.id);
    if (!current) return;
    const user = this.store.getRecord<UserTaskState>('user-state', task.id);
    const run = user?.runId ? findTaskRun(this.store, task.id, user.runId) : undefined;
    const tools = this.store
      .recordsForTask<UserToolRequest>('user-tool-request', task.id)
      .filter(
        (r) =>
          r.taskId === task.id && ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(r.state),
      );
    // A preserved root candidate must not stop independently authorized auxiliary work.
    // The actor still checks scope freshness, budgets and admission before issuing its call.
    const reasoning =
      run?.state === 'ACTIVE'
        ? this.store
            .recordsForTask<ReasoningWorkUnit>('reasoning-work-unit', task.id)
            .find(
              (unit) =>
                unit.taskId === task.id &&
                unit.sourceRunId === run.id &&
                ['QUEUED', 'ACTIVE'].includes(unit.state) &&
                unit.inputVersion === task.inputVersion &&
                unit.contractVersion === task.contractVersion &&
                unit.authorizationVersion === task.authorizationVersion &&
                unit.ownerEpoch === task.ownerEpoch &&
                this.store.getRecord<{ workUnitId: string | null }>(
                  'reasoning-current',
                  unit.consumer && unit.consumer.scopeId !== 'root'
                    ? canonicalJson([task.id, unit.consumer.scopeId])
                    : task.id,
                )?.workUnitId === unit.workUnitId,
            )
        : undefined;
    const phase =
      task.status === 'ACCEPTED'
        ? 'COMPLETED'
        : task.status === 'CANCELLED'
          ? 'CANCELLED'
          : run?.state === 'PAUSING'
            ? 'PAUSING'
            : run?.state === 'PAUSED'
              ? 'PAUSED'
              : reasoning
                ? tools.length
                  ? 'TOOL_WAIT'
                  : task.status === 'RUNNING'
                    ? 'MODEL_WAIT'
                    : 'READY'
                : tools.length
                  ? 'TOOL_WAIT'
                  : task.status === 'RUNNING'
                    ? 'MODEL_WAIT'
                    : ['BLOCKED', 'BUDGET_EXHAUSTED'].includes(task.status)
                      ? 'BLOCKED'
                      : 'READY';
    if ('phase' in current.state) {
      const state = current.state;
      state.reasoningWorkUnitId = reasoning?.workUnitId ?? null;
      if (phase === 'PAUSED' || phase === 'PAUSING') {
        if (!['PAUSING', 'PAUSED'].includes(state.phase)) state.resumePhase = state.phase;
      } else state.resumePhase = null;
      state.phase = phase;
      state.pendingActionIds = tools.map((t) => t.id);
      state.runId = run?.id ?? null;
      state.revision++;
      state.lastEventSequence = eventSequence;
      this.store.putRecord('single-runtime', task.id, state);
    } else {
      const state = current.state;
      state.reasoningWorkUnitId = reasoning?.workUnitId ?? null;
      const planId =
        this.store.getRecord<{ planId: string }>('cluster-current', task.id)?.planId ?? null;
      const scopes = this.store
        .recordsForTask<ClusterScope>('cluster-scope', task.id)
        .filter((scope) => scope.taskId === task.id && scope.planId === planId);
      const teamPhase: UltraRuntimeState['teamPhase'] = [
        'READY',
        'MODEL_WAIT',
        'TOOL_WAIT',
      ].includes(phase)
        ? task.stopReason === 'INTEGRATION_VALIDATION_REQUIRED'
          ? 'VERIFYING'
          : phase === 'MODEL_WAIT'
            ? 'DISPATCHING'
            : scopes.some((scope) => scope.state === 'CANDIDATE' && !scope.resolution)
              ? 'INTEGRATING'
              : scopes.some((scope) => scope.state === 'RUNNING' || scope.state === 'WAITING') ||
                  phase === 'TOOL_WAIT'
                ? 'WAITING'
                : scopes.some((scope) => scope.state === 'READY')
                  ? 'DISPATCHING'
                  : 'READY'
        : (phase as UltraRuntimeState['teamPhase']);
      state.dispatchIntentIds = scopes
        .filter((scope) => scope.state === 'READY')
        .map((scope) => scope.id);
      state.integrationCandidateIds = this.store
        .recordsForTask<CandidateVersion>('candidate-version', task.id)
        .filter(
          (candidate) =>
            candidate.taskId === task.id &&
            scopes.some(
              (scope) =>
                scope.candidate?.artifactHash === candidate.artifactHash &&
                scope.id === candidate.scopeId,
            ),
        )
        .map((candidate) => candidate.id);
      if (teamPhase === 'PAUSED' || teamPhase === 'PAUSING') {
        if (!['PAUSING', 'PAUSED'].includes(state.teamPhase)) state.resumePhase = state.teamPhase;
      } else state.resumePhase = null;
      state.teamPhase = teamPhase;
      state.runId = run?.id ?? null;
      state.planId =
        this.store.getRecord<{ planId: string }>('cluster-current', task.id)?.planId ?? null;
      state.revision++;
      state.lastEventSequence = eventSequence;
      this.store.putRecord('ultra-runtime', task.id, state);
    }
  }
}
