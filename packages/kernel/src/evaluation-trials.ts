import { findTaskRun } from './task-run-record.js';
import { requireTrialManual, trialExposure } from './evaluation-agent-md.js';
import type {
  EvaluationManual,
  EvaluationExposure,
} from '../../contracts/src/evaluation-agent-md.js';
import { workUserWaits } from './work-timing-events.js';
import { executionRoleFacts } from './role-calibration.js';
import { assertEvaluationCanIssue } from './evaluation-budget.js';
import { evaluateTrial, type EvaluationGrade } from './evaluation-grading.js';
import { withEvaluationEvidence } from './evaluation-evidence.js';
import { EXECUTION_LIMITS, EXECUTION_ENVIRONMENT } from '../../contracts/src/execution.js';
import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type {
  EvaluationCost,
  EvaluationPack,
  RunPolicyBinding,
} from '../../contracts/src/runtime-learning.js';
import type { ModelExecutionRecord } from '../../contracts/src/model-execution.js';
import type { TaskResourceSnapshot } from '../../contracts/src/model-resources.js';
import type { UserTaskState, UserToolRequest } from '../../contracts/src/user-task.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import type { MemoryCheckpointClone } from './evaluation-checkpoint.js';
import { orderedScopeToolResults } from './scope-tool-history.js';
import {
  observedPlainDelivery,
  assertEvaluationOutputBinding,
  selectedTrialCandidate,
} from './evaluation-delivery.js';
import { checkpointPreparationCost } from './evaluation-prefix-cost.js';
import { trialProcedureCounts } from '../../storage/src/evaluation-records.js';
export { EvaluationGraderSchema } from './evaluation-grading.js';

export interface EvaluationTrial {
  agentMd?: EvaluationManual;
  treatmentHash?: string;
  cloneHash?: string;
  version?: 3;
  slotId?: string;
  callLimit?: number;
  allocationHash?: string;
  deadlineAt?: number;
  comparisonPredictionHash?: string;
  id: string;
  experimentId: string;
  caseId: string;
  policyHash: string;
  taskId: string;
  runId: string;
  architecture: 'SINGLE' | 'ULTRA';
  resourcesHash: string;
  initialStateHash: string;
  checkpointHash: string | null;
  startedAt: number;
  startSequence: number;
  inputVersion: number;
  authorizationVersion: number;
  contractVersion: number;
}
export interface EvaluationTrialReceipt {
  kind: 'real-runtime-trial-v2' | 'real-runtime-trial-v3';
  selectedCandidateId?: string | null;
  selectedTurnId?: string | null;
  terminalReason?: string;
  terminalAt?: number;
  accountingStatus?: 'COMPLETE' | 'PENDING';
  money?: { amountMicroUsd: number | null; source: 'LEDGER' | 'UNPRICED' };
  prefixCost?: EvaluationCost;
  continuationCost?: EvaluationCost;
  trial: EvaluationTrial;
  models: Array<{
    roleFacts?: ReturnType<typeof executionRoleFacts>;
    operationId: string;
    binding: ModelExecutionRecord['binding'];
    requestHash: string;
    streamHash: string | null;
    nativeUsage?: unknown;
    cost: number;
    contextJobId: string | null;
  }>;
  operations: Array<{
    id: string;
    status: Operation['status'];
    actualCost: number | null;
    artifactHash: string | null;
  }>;
  toolReceipts: Array<{ id: string; hash: string | null; resultHash: string | null }>;
  executionJobs: string[];
  burden?: { userInterventions: number; userWaits: ReturnType<typeof workUserWaits> };
  diagnostics?: {
    agentMd?: EvaluationExposure[];
    costUnit: string;
    costsByRole: Record<string, number>;
    nativeTokens: Record<string, string>;
    inputBytes: number;
    contentBytes: number;
    referenceCount: number;
    uniqueContentHashes: number;
    procedureApplications: number;
    procedureDeclines: number;
    procedureValidation: Record<string, number>;
  };
  outputHash: string | null;
  cost: EvaluationCost;
  settledAt: number;
}
export interface EvaluationTerminal {
  reason: string;
  terminalAt: number;
  closedAt?: number;
  selectedCandidateId: string | null;
  selectedTurnId: string | null;
  outputHash: string | null;
  delivery: boolean;
}
export class EvaluationTrialAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  assertCanIssue(taskId: string) {
    assertEvaluationCanIssue(this.store, this.artifacts, taskId);
  }
  resourceIdentity(taskId: string, version: number = 2) {
    const snapshot = this.store.getRecord<TaskResourceSnapshot>('task-resources', taskId);
    if (!snapshot)
      throw new HoraeError(
        'EVAL_RESOURCES_REQUIRED',
        'A real frozen task resource snapshot is required',
      );
    const task = this.store.getRecord<Task>('task', taskId)!;
    const grant = this.store.getRecord<{ environment?: unknown; environmentHash?: string }>(
      'user-execution-grant',
      taskId,
    );
    return this.artifacts.put(
      canonicalJson({
        pools: snapshot.pools,
        preferences: snapshot.preferences,
        ...(version >= 3
          ? {
              version: 3,
              budgetUnit: task.budgetUnit,
              budgetLimit: task.budgetLimit,
              execution: {
                environment: grant?.environment ?? EXECUTION_ENVIRONMENT,
                environmentHash: grant?.environmentHash ?? null,
                perJob: { ...EXECUTION_LIMITS, nanoCpus: 2_000_000_000 },
                maxConcurrentJobs: 8,
                teamHardCeiling: {
                  memoryBytes: EXECUTION_LIMITS.memoryBytes * 8,
                  nanoCpus: 16_000_000_000,
                },
                guaranteedResources: null,
              },
            }
          : {}),
      }),
    ).hash;
  }
  initialState(taskId: string, includeSources = false, version = 2) {
    const root = this.store.getRecord<{ goal: string; acceptanceCriteria: unknown }>(
      'user-root',
      taskId,
    );
    const workspace = this.store.getRecord<{ revisionHash: string }>('user-workspace', taskId);
    const project = this.store.getRecord<{ manifestHash: string }>('user-project-grant', taskId);
    const workspaceState =
      version >= 3 && workspace
        ? JSON.parse(this.artifacts.read(workspace.revisionHash).toString('utf8'))
        : null;
    const environment = this.store.getRecord<{ environmentHash?: string }>(
      'user-execution-grant',
      taskId,
    );
    return this.artifacts.put(
      canonicalJson({
        goal: root?.goal ?? null,
        criteria: root?.acceptanceCriteria ?? null,
        workspace: workspaceState?.project?.manifestHash ?? workspace?.revisionHash ?? null,
        project: project?.manifestHash ?? null,
        environment: environment?.environmentHash ?? null,
        ...(includeSources
          ? {
              inputIdentityVersion: 2,
              objects: this.store
                .recordsForTask<{
                  taskId: string;
                  scopeId: string | null;
                  authorizationVersion: number;
                  ref: { kind: string; label: string; version: string };
                }>('runtime-object', taskId)
                .filter(
                  (o) =>
                    o.authorizationVersion ===
                    this.store.getRecord<Task>('task', taskId)!.authorizationVersion,
                )
                .map((o) => ({
                  scopeId: o.scopeId,
                  kind: o.ref.kind,
                  label: o.ref.label,
                  version: o.ref.version,
                }))
                .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))),
              knowledge: new KnowledgeAuthority(this.store, this.artifacts)
                .authorizedBindings(taskId)
                .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))),
              memories: this.store
                .recordsForTask<{
                  taskId: string;
                  scopeId: string | null;
                  key: string;
                  version: string;
                }>('task-memory', taskId)
                .map((m) => ({ scopeId: m.scopeId, key: m.key, version: m.version }))
                .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))),
            }
          : {}),
      }),
    ).hash;
  }
  bind(
    input: Omit<
      EvaluationTrial,
      | 'architecture'
      | 'agentMd'
      | 'resourcesHash'
      | 'initialStateHash'
      | 'startedAt'
      | 'startSequence'
      | 'inputVersion'
      | 'authorizationVersion'
      | 'contractVersion'
      | 'comparisonPredictionHash'
    >,
    pack: EvaluationPack,
  ) {
    if ('agentMd' in input)
      throw new HoraeError('EVAL_MANUAL_CHANGED', 'AgentMD is assigned only by the frozen pack');
    const previous = this.store.getRecord<EvaluationTrial>('evaluation-trial', input.id);
    if (previous) {
      if (
        Object.entries(input).some(
          ([k, v]) =>
            canonicalJson((previous as unknown as Record<string, unknown>)[k]) !== canonicalJson(v),
        )
      )
        throw new HoraeError('EVAL_TRIAL_CONFLICT', 'Trial inputs cannot change');
      return previous;
    }
    const clone = this.store.getRecord<MemoryCheckpointClone>(
      'memory-evaluation-clone',
      input.taskId,
    );
    if (
      this.store
        .recordsForTask<EvaluationTrial>('evaluation-trial', input.taskId)
        .some((t) => !input.checkpointHash || !clone || t.startSequence > clone.prefix.eventCutoff)
    )
      throw new HoraeError(
        'EVAL_RUN_ALREADY_BOUND',
        'A real task and its retries count as one trial; use an isolated fresh task for an independent repetition',
      );
    const task = this.store.getRecord<Task>('task', input.taskId),
      run = findTaskRun(this.store, input.taskId, input.runId);
    const policy = this.store.getRecord<RunPolicyBinding>('runtime-run-policy', input.runId);
    const runtime = this.store.getRecord<{ architecture: 'SINGLE' | 'ULTRA' }>(
      'task-runtime',
      input.taskId,
    );
    const c = pack.cases.find((c) => c.id === input.caseId);
    const arm =
      pack.harnessComparison?.armBindings.find(
        (a) =>
          a.policyHash === input.policyHash &&
          a.architecture === (c?.armArchitectures?.[input.policyHash] ?? c?.architecture),
      ) ??
      pack.delegation?.armBindings.find((a) => a.policyHash === input.policyHash) ??
      pack.baselineRecipes?.find((a) => a.policyHash === input.policyHash);
    const state = this.store.getRecord<UserTaskState>('user-state', input.taskId);
    const agentMd = arm && 'agentMd' in arm ? arm.agentMd : undefined;
    if (
      !task ||
      (agentMd && task.mode !== c?.agentMdMode) ||
      !run ||
      run.taskId !== task.id ||
      state?.runId !== run.id ||
      run.state !== 'ACTIVE' ||
      !c ||
      runtime?.architecture !== (arm?.architecture ?? c.architecture) ||
      ((pack.delegation !== undefined || pack.harnessComparison !== undefined) && !arm) ||
      policy?.policyHash !== input.policyHash
    )
      throw new HoraeError(
        'EVAL_RUN_BINDING',
        'Bind an active real run with the frozen policy and architecture',
      );
    if (
      pack.delegation &&
      (task.budgetUnit !== 'modelCalls' || task.budgetLimit !== pack.delegation.perTaskCallBudget)
    )
      throw new HoraeError(
        'EVAL_EQUAL_BUDGET_REQUIRED',
        'Use the frozen task-wide call budget, including commander, context and consultation calls',
      );
    if (
      input.checkpointHash &&
      (!clone ||
        clone.checkpointHash !== input.checkpointHash ||
        clone.policyHash !== input.policyHash)
    )
      throw new HoraeError(
        'EVAL_CHECKPOINT_CLONE_REQUIRED',
        'A checkpoint label must bind an actual isolated clone',
      );
    if (
      pack.version === 3 &&
      input.checkpointHash &&
      (c.treatmentHash !== clone?.treatmentHash ||
        (input.treatmentHash && input.treatmentHash !== clone?.treatmentHash))
    )
      throw new HoraeError(
        'EVAL_TREATMENT_MISMATCH',
        'Freeze the exact checkpoint treatment before binding this arm',
      );
    if (agentMd) requireTrialManual(this.store, task.id, run.id, agentMd);
    const prefix = new Set(input.checkpointHash ? clone!.prefix.operationIds : []);
    if (
      this.store
        .recordsForTask<ModelExecutionRecord>('model-execution', task.id)
        .some((e) => !prefix.has(e.operationId))
    )
      throw new HoraeError(
        'EVAL_INITIAL_STATE',
        'Independent trials must begin in a fresh task or an isolated checkpoint clone',
      );
    const resourcesHash = this.resourceIdentity(task.id, pack.version),
      initialStateHash = this.initialState(
        task.id,
        pack.version >= 3 || !!pack.harnessComparison,
        pack.version,
      );
    if (
      resourcesHash !==
        (c.armResources?.[input.policyHash] ??
          arm?.resourcesHash ??
          c.resourcesHash ??
          pack.resourcesHash) ||
      (c.initialStateHash && c.initialStateHash !== initialStateHash) ||
      (c.checkpointHash ?? null) !== input.checkpointHash
    )
      throw new HoraeError(
        'EVAL_INITIAL_STATE',
        'Resources or initial state differ from the frozen case',
      );
    const root = this.store.getRecord<{ goal: string }>('user-root', task.id)!;
    if (this.artifacts.put(root.goal).hash !== c.promptHash)
      throw new HoraeError('EVAL_PROMPT_MISMATCH', 'The real task must use the frozen prompt');
    const startSequence = this.store.appendEvent({
      taskId: task.id,
      type: 'EvaluationTrialBound',
      payload: input,
    });
    const trial: EvaluationTrial = {
      ...input,
      ...(agentMd ? { agentMd } : {}),
      ...(input.checkpointHash && clone?.treatmentHash
        ? { treatmentHash: clone.treatmentHash, cloneHash: clone.cloneHash }
        : {}),
      ...(pack.version === 3 ? { version: 3 as const } : {}),
      deadlineAt: Math.min(
        this.store.getRecord<{ deadline: number }>('runtime-experiment', input.experimentId)!
          .deadline,
        Date.now() + Math.min(pack.limits.elapsedMs, pack.delegation?.perTaskElapsedMs ?? Infinity),
      ),
      ...(c.comparisonPredictionHash
        ? { comparisonPredictionHash: c.comparisonPredictionHash }
        : {}),
      architecture: runtime.architecture,
      resourcesHash,
      initialStateHash,
      startedAt: Date.now(),
      startSequence,
      inputVersion: task.inputVersion,
      authorizationVersion: task.authorizationVersion,
      contractVersion: task.contractVersion,
    };
    this.store.putRecord('evaluation-trial', input.id, trial);
    return trial;
  }
  /** Observe the first real delivery/stop boundary, before maintenance or later imports. */
  observeTerminal(taskId: string) {
    for (const trial of this.store.recordsForTask<EvaluationTrial>('evaluation-trial', taskId)) {
      if (this.store.getRecord('evaluation-trial-terminal', trial.id)) continue;
      const run = findTaskRun(this.store, trial.taskId, trial.runId);
      const task = this.store.getRecord<Task>('task', taskId);
      const state = this.store.getRecord<UserTaskState>('user-state', taskId);
      if (!task || run?.taskId !== taskId || !['STOPPED', 'PAUSED'].includes(run.state)) continue;
      /*
       * The chat no longer parks a candidate in `state.candidate`; the delivery
       * still exists in the candidate index. Prefer the explicit state when a
       * legacy task has one, otherwise take the latest index entry for this trial.
       */
      const chosen = state?.runId === trial.runId ? state.candidate : null;
      const candidate = selectedTrialCandidate(this.store, trial, chosen);
      const answer =
        !chosen && !candidate ? observedPlainDelivery(this.store, this.artifacts, trial) : null;
      this.store.putRecord('evaluation-trial-terminal', trial.id, {
        reason: run.reason ?? task.stopReason ?? run.state,
        terminalAt: Date.parse(task.updatedAt) || Date.now(),
        selectedCandidateId: candidate?.id ?? null,
        selectedTurnId: chosen?.turnId ?? candidate?.turnId ?? answer?.turnId ?? null,
        outputHash: chosen?.artifactHash ?? candidate?.artifactHash ?? answer?.artifactHash ?? null,
        delivery:
          !!(chosen?.artifactHash ?? candidate?.artifactHash ?? answer?.artifactHash) &&
          ['READY', 'VERIFYING', 'ACCEPTED'].includes(task.status),
      });
    }
  }
  close(id: string, reason?: string) {
    const trial = this.store.getRecord<EvaluationTrial>('evaluation-trial', id);
    if (!trial) throw new HoraeError('EVAL_TRIAL_REQUIRED', 'Bind a real trial first');
    const existing = this.store.getRecord<EvaluationTerminal>('evaluation-trial-closed', id);
    if (existing) return existing;
    this.observeTerminal(trial.taskId);
    const terminal = this.store.getRecord<EvaluationTerminal>('evaluation-trial-terminal', id);
    if (!terminal)
      throw new HoraeError(
        'EVAL_TERMINAL_REQUIRED',
        'Root yield is not a terminal delivery or stop',
      );
    const closed = {
      ...terminal,
      ...(reason ? { reason, delivery: false } : {}),
      closedAt: Date.now(),
    };
    this.store.putRecord('evaluation-trial-closed', id, closed);
    return closed;
  }
  settle(id: string): EvaluationTrialReceipt & { receiptHash: string } {
    const existing = this.store.getRecord<{ receiptHash: string }>('evaluation-trial-settled', id);
    if (existing) return this.receipt(existing.receiptHash);
    const trial = this.store.getRecord<EvaluationTrial>('evaluation-trial', id);
    if (!trial) throw new HoraeError('EVAL_TRIAL_REQUIRED', 'Bind a real trial before execution');
    const task = this.store.getRecord<Task>('task', trial.taskId)!;
    const terminal = this.store.getRecord<EvaluationTerminal>('evaluation-trial-closed', id);
    if (trial.version === 3 && !terminal)
      throw new HoraeError(
        'EVAL_TERMINAL_REQUIRED',
        'Close the complete host lifecycle before settlement',
      );
    if (
      task.inputVersion !== trial.inputVersion ||
      task.contractVersion !== trial.contractVersion ||
      task.authorizationVersion !== trial.authorizationVersion
    )
      throw new HoraeError('EVAL_TRIAL_CHANGED', 'Trial authority changed');
    const clone = this.store.getRecord<MemoryCheckpointClone>('memory-evaluation-clone', task.id);
    const prefix = trial.checkpointHash ? clone?.prefix : null;
    if (
      trial.checkpointHash &&
      (!prefix ||
        prefix.taskId !== task.id ||
        clone?.checkpointHash !== trial.checkpointHash ||
        canonicalJson(prefix) !==
          canonicalJson(JSON.parse(this.artifacts.read(trial.checkpointHash).toString('utf8'))))
    )
      throw new HoraeError(
        'EVAL_PREFIX_EVIDENCE_REQUIRED',
        'Restore the checkpoint used to bind this trial.',
      );
    const prefixOperations = new Set(prefix?.operationIds),
      prefixTools = new Set(prefix?.toolIds),
      prefixJobs = new Set(prefix?.jobIds);
    const operations = this.store
      .recordsForTask<Operation>('operation', task.id)
      .filter((o) => !prefixOperations.has(o.id));
    if (
      trial.version !== 3 &&
      (!operations.length ||
        operations.some(
          (o) => o.actualCost === null || ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
        ))
    )
      throw new HoraeError(
        'EVAL_SETTLEMENT_REQUIRED',
        'Every attempt and retry must settle before grading',
      );
    const models = operations
      .filter((o) => o.capability === 'model.generate')
      .map((o) => {
        const execution = this.store.getRecord<ModelExecutionRecord>('model-execution', o.id);
        const facts = this.store.getRecord<{
          streamArtifactHash: string;
          candidateArtifactHash: string | null;
          billing: unknown;
          nativeUsage?: unknown;
        }>('model-result', o.id);
        if (
          execution &&
          (execution.consumer?.runId !== trial.runId || execution.taskId !== task.id)
        )
          throw new HoraeError(
            'EVAL_MODEL_EVIDENCE',
            'Every issued model request must belong to this trial run',
          );
        if (trial.version === 3 && o.status !== 'SUCCEEDED' && (!execution || !facts)) {
          if (!execution) return null;
          this.artifacts.read(execution.requestArtifactHash);
          return {
            operationId: o.id,
            roleFacts: executionRoleFacts(this.store, this.artifacts, task, execution),
            binding: execution.binding,
            requestHash: execution.requestArtifactHash,
            streamHash: null,
            nativeUsage: null,
            cost: o.actualCost ?? 0,
            contextJobId: execution.contextJobId ?? null,
          };
        }
        if (
          !execution ||
          !facts ||
          execution.consumer?.runId !== trial.runId ||
          execution.taskId !== task.id
        )
          throw new HoraeError(
            'EVAL_MODEL_EVIDENCE',
            'Real native stream, run and settlement bindings are required',
          );
        this.artifacts.read(facts.streamArtifactHash);
        this.artifacts.read(execution.requestArtifactHash);
        return {
          operationId: o.id,
          roleFacts: executionRoleFacts(this.store, this.artifacts, task, execution),
          binding: execution.binding,
          requestHash: execution.requestArtifactHash,
          streamHash: facts.streamArtifactHash,
          nativeUsage: facts.nativeUsage ?? null,
          cost: o.actualCost ?? 0,
          contextJobId: execution.contextJobId ?? null,
        };
      })
      .filter((m): m is NonNullable<typeof m> => m !== null);
    const tools = this.store
      .recordsForTask<UserToolRequest>('user-tool-request', task.id)
      .filter((t) => !prefixTools.has(t.id));
    const toolIds = new Set(tools.map((t) => t.id));
    // Synchronous worker tools have real scope results, but no asynchronous user-tool-request.
    const scopeTools = this.store
      .recordsForTask<{ id: string; taskId: string }>('cluster-scope', task.id)
      .flatMap((s) => orderedScopeToolResults(this.store, s.id))
      .filter(
        (r) =>
          (r.resultSequence ?? 0) > trial.startSequence && !toolIds.has(r.requestId ?? r.resultId!),
      );
    for (const result of scopeTools) this.artifacts.read(result.artifactHash);
    if (
      trial.version !== 3 &&
      tools.some((t) => ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(t.state))
    )
      throw new HoraeError('EVAL_SETTLEMENT_REQUIRED', 'Settle all tool work before grading');
    const jobs = this.store
      .recordsForTask<ExecutionJob>('execution-job', task.id)
      .filter((j) => !prefixJobs.has(j.id));
    if (
      trial.version !== 3 &&
      jobs.some((j) => !['CLEANED', 'UNKNOWN'].includes(j.state) || j.state === 'UNKNOWN')
    )
      throw new HoraeError('EVAL_SETTLEMENT_REQUIRED', 'Execution jobs must settle');
    const candidate = this.store.getRecord<UserTaskState>('user-state', task.id)?.candidate;
    const outputHash = terminal ? terminal.outputHash : (candidate?.artifactHash ?? null);
    const accountingStatus =
      operations.some(
        (o) => o.actualCost === null || ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
      ) ||
      tools.some((t) => ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(t.state)) ||
      jobs.some((j) => j.state !== 'CLEANED')
        ? ('PENDING' as const)
        : ('COMPLETE' as const);
    assertEvaluationOutputBinding(
      this.store,
      this.artifacts,
      trial,
      outputHash,
      terminal,
      operations,
      prefix?.operationIds,
    );
    const cost: EvaluationCost = {
      modelCalls: operations.filter((o) => o.capability === 'model.generate').length,
      verificationCalls: jobs.length,
      elapsedMs: Math.max(0, (terminal?.terminalAt ?? Date.now()) - trial.startedAt),
      repeatedWork: tools.reduce((n, t) => n + Math.max(0, t.attempt - 1), 0),
      costMicroUsd:
        task.budgetUnit === 'microUSD'
          ? operations.reduce((n, o) => n + (o.actualCost ?? 0), 0)
          : 0,
    };
    const operationIds = new Set(operations.map((o) => o.id));
    const requestIds = new Set([...toolIds, ...scopeTools.map((r) => r.requestId ?? r.resultId!)]);
    const views = this.store
      .recordsForTask<RuntimeContextView>('runtime-context-view', task.id)
      .filter((v) => operationIds.has(v.operationId));
    const sources = views.flatMap((v) => v.sources);
    const costsByRole: Record<string, number> = {};
    const nativeTokens: Record<string, bigint> = {};
    for (const model of models) {
      const job = model.contextJobId
        ? this.store.getRecord<{ maintenance?: unknown }>('context-job', model.contextJobId)
        : null;
      const role = job?.maintenance ? 'MEMORY_MAINTENANCE' : model.roleFacts.role;
      costsByRole[role] = (costsByRole[role] ?? 0) + model.cost;
      const billing = this.store.getRecord<{ billing: { tokens?: Record<string, string> } }>(
        'model-result',
        model.operationId,
      )?.billing;
      for (const [key, value] of Object.entries(billing?.tokens ?? {}))
        nativeTokens[key] = (nativeTokens[key] ?? 0n) + BigInt(value);
    }
    const modelIds = new Set(models.map((m) => m.operationId));
    costsByRole.TOOLS_AND_EXECUTION = operations
      .filter((o) => !modelIds.has(o.id))
      .reduce((n, o) => n + o.actualCost!, 0);
    const receipt = {
      kind:
        trial.version === 3
          ? ('real-runtime-trial-v3' as const)
          : ('real-runtime-trial-v2' as const),
      ...(terminal
        ? {
            selectedCandidateId: terminal.selectedCandidateId,
            selectedTurnId: terminal.selectedTurnId,
            terminalReason: terminal.reason,
            terminalAt: terminal.terminalAt,
          }
        : {}),
      ...(trial.version === 3
        ? {
            accountingStatus,
            money: {
              amountMicroUsd:
                task.budgetUnit === 'microUSD' && accountingStatus === 'COMPLETE'
                  ? cost.costMicroUsd
                  : null,
              source: task.budgetUnit === 'microUSD' ? ('LEDGER' as const) : ('UNPRICED' as const),
            },
            continuationCost: cost,
            prefixCost: checkpointPreparationCost(this.store, prefix),
          }
        : {}),
      diagnostics: {
        ...trialExposure(this.store, this.artifacts, trial, models),
        costUnit: task.budgetUnit ?? 'UNKNOWN',
        costsByRole,
        nativeTokens: Object.fromEntries(
          Object.entries(nativeTokens).map(([k, v]) => [k, v.toString()]),
        ),
        inputBytes: views.reduce((n, v) => n + v.inputBytes, 0),
        contentBytes: sources
          .filter((s) => s.exposure === 'CONTENT')
          .reduce((n, s) => n + s.lengthBytes, 0),
        referenceCount: sources.filter((s) => s.exposure === 'REFERENCE').length,
        uniqueContentHashes: new Set(
          sources.filter((s) => s.exposure === 'CONTENT').map((s) => s.contentHash),
        ).size,
        ...trialProcedureCounts(this.store, task.id, requestIds, operationIds),
      },
      burden: {
        userInterventions: this.store.db
          .prepare<[string, number], { total: number }>(
            "SELECT count(*) AS total FROM events WHERE task_id=? AND type='UserMessageAppended' AND seq>?",
          )
          .get(task.id, trial.startSequence)!.total,
        userWaits: workUserWaits(this.store, task.id).filter((w) => w.start >= trial.startedAt),
      },
      trial,
      models,
      operations: operations.map((o) => ({
        id: o.id,
        status: o.status,
        actualCost: o.actualCost,
        artifactHash: o.artifactHash ?? null,
      })),
      toolReceipts: [
        ...tools.map((t) => ({
          id: t.id,
          hash: t.receiptArtifactHash,
          resultHash: t.resultArtifactHash,
        })),
        ...scopeTools.map((r) => ({
          id: r.requestId ?? r.resultId!,
          hash: r.receiptArtifactHash ?? null,
          resultHash: r.artifactHash,
        })),
      ],
      executionJobs: jobs.map((j) => j.id),
      outputHash,
      cost,
      settledAt: Date.now(),
    };
    const receiptHash = this.artifacts.put(canonicalJson(receipt)).hash;
    this.store.putRecord('evaluation-trial-receipt', receiptHash, receipt);
    this.store.putRecord(
      accountingStatus === 'COMPLETE' ? 'evaluation-trial-settled' : 'evaluation-trial-progress',
      id,
      { receiptHash },
    );
    return { ...receipt, receiptHash };
  }
  receipt(hash: string): EvaluationTrialReceipt & { receiptHash: string } {
    const receipt = this.store.getRecord<EvaluationTrialReceipt>('evaluation-trial-receipt', hash);
    if (!receipt || canonicalJson(receipt) !== this.artifacts.read(hash).toString('utf8'))
      throw new HoraeError(
        'EVAL_REAL_RUN_REQUIRED',
        'A submitted JSON receipt cannot replace a real bound and settled run',
      );
    return { ...receipt, receiptHash: hash };
  }
  gradeResult(
    receiptHash: string,
    c: EvaluationPack['cases'][number],
    refresh = false,
    verifyEvidence?: (ledger: Store, receipt: EvaluationTrialReceipt) => void,
  ): EvaluationGrade & { hash: string } {
    const caseHash = this.artifacts.put(canonicalJson(c)).hash,
      key = receiptHash + ':' + caseHash;
    const previous = this.store.getRecord<{ hash: string }>('evaluation-grade-index', key);
    if (previous && !refresh && !verifyEvidence) {
      const result = this.store.getRecord<EvaluationGrade>('evaluation-grade', previous.hash);
      if (
        !result ||
        result.receiptHash !== receiptHash ||
        result.caseHash !== caseHash ||
        canonicalJson(result) !== this.artifacts.read(previous.hash).toString('utf8')
      )
        throw new HoraeError('EVAL_GRADE_CHANGED', 'Grade original differs from its record');
      this.receipt(receiptHash);
      if (result.status !== 'INCONCLUSIVE') return { ...result, hash: previous.hash };
    }
    const receipt = this.receipt(receiptHash);
    const result = withEvaluationEvidence(
      this.store,
      this.artifacts,
      receipt.trial.id,
      receipt.trial.taskId,
      (state) => {
        verifyEvidence?.(state, receipt);
        return evaluateTrial(state, this.artifacts, receiptHash, receipt, c);
      },
    );
    const hash = this.artifacts.put(canonicalJson(result)).hash;
    this.store.putRecord('evaluation-grade', hash, result);
    this.store.putRecord('evaluation-grade-index', key, { hash });
    return { ...result, hash };
  }
  grade(receiptHash: string, c: EvaluationPack['cases'][number]) {
    const receipt = this.receipt(receiptHash);
    const imported = this.store.getRecord<{ passed: boolean }>(
      'evaluation-import-grade',
      receiptHash + ':' + this.artifacts.put(canonicalJson(c)).hash,
    );
    if (imported && receipt.trial.version !== 3) return imported.passed;
    return this.gradeResult(receiptHash, c).status === 'PASS';
  }
}
