import { createHash, randomUUID } from 'node:crypto';
import {
  HoraeError,
  canonicalJson,
  type Task,
  type Operation,
  type ModelExecutionRecord,
} from '../../contracts/src/index.js';
import {
  USER_TASK_LIMITS,
  type UserTaskRoot,
  type UserTaskState,
  type UserRunRecord,
  type UserTurnRecord,
  type UserToolRequest,
  type UserNextTurnResult,
  type UserNextTurnInputSchema,
} from '../../contracts/src/user-task.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { estimateImageTokens } from '../../providers/src/input-meter.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { ClusterAuthority } from './cluster-state.js';
import { advanceReasoningSegment } from '../../contracts/src/reasoning-run-allowance.js';
import type { ReasoningAuthority } from './reasoning-state.js';
import type { ContextManagementAuthority } from './context-management.js';
import type { NativeSessionAuthority } from './native-session.js';
import type { UserContextPackage } from './user-context.js';
import { rootContextBudget } from './context-user-window.js';
import { mayCarryGlobalMemory } from './global-memory-release.js';
import { RootTurnContexts, type RootTurnContextData } from './root-turn-context.js';
import type { PreparedTurnModel } from './scoped-reasoning-turns.js';
interface UserTurnRecords {
  getRecord<T>(kind: 'cluster-tool-scope' | 'user-tool-request', id: string): T | undefined;
  putRecord(
    kind: 'user-turn' | 'user-run' | 'user-state' | 'user-tool-request',
    id: string,
    value: unknown,
  ): void;
}
export interface UserTurnHost {
  readonly ownerEpoch: number;
  task(taskId: string): Task;
  root(taskId: string): UserTaskRoot;
  state(taskId: string): UserTaskState;
  run(runId: string, taskId: string): UserRunRecord;
  fence(task: Task, input: { ownerEpoch: number; expectedRevision?: number }): void;
  view(taskId: string): TaskView;
  save(task: Task, type: string, detail: unknown): void;
  subagentCurrent(taskId: string): boolean;
  runtimeSwitchPending(taskId: string): boolean;
  deadlineExpired(task: Task): boolean;
  expireDeadline(task: Task): void;
  pendingExecutions(taskId: string): Array<{ toolRequestId: string }>;
  turns(taskId: string): UserTurnRecord[];
  operation(taskId: string, operationId: string): Operation;
  modelGet(input: { taskId: string; operationId: string }): ModelExecutionRecord | null;
  clusters(): Pick<ClusterAuthority, 'turn' | 'yieldUnreleased' | 'rootReady' | 'freezeRootTurn'>;
  operations(taskId: string): Operation[];
  costBoundViolated(taskId: string): boolean;
  tools(taskId: string): UserToolRequest[];
  refreshWorkspace(task: Task): void;
  inboxYield(task: Task): boolean;
  scopedReasoning(
    task: Task,
    run: UserRunRecord,
    state: UserTaskState,
    parallel: boolean,
  ): UserNextTurnResult | null;
  reasonings(): Pick<
    ReasoningAuthority,
    | 'selected'
    | 'blocks'
    | 'slot'
    | 'auto'
    | 'admit'
    | 'issued'
    | 'marker'
    | 'issueDialogueReports'
    | 'independentWork'
  >;
  collaborationSlot(task: Task): CollaborationSlot;
  collaborationBudget(task: Task): number;
  manageContext: ContextManagementAuthority['prepare'];
  knowledgeBindings(taskId: string): KnowledgeBinding[];
  nativePrepare: NativeSessionAuthority['prepare'];
  prepare(raw: unknown): PreparedTurnModel;
}
type StopTurn = (reason: string, status?: Task['status']) => UserNextTurnResult;
function evidenceFingerprint({ toolResults, workspace, knowledgeGrant }: RootTurnContextData) {
  const evidence = {
    tools: toolResults.map((result) => ({
      id: result.requestId,
      hash: result.resultArtifactHash,
      status: result.status,
    })),
    workspaceRevisionHash: workspace?.revisionHash ?? null,
    knowledgeGeneration: knowledgeGrant?.generationHash ?? null,
  };
  return createHash('sha256').update(canonicalJson(evidence)).digest('hex');
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

export function consumeRootRecall(state: UserTaskState) {
  if (
    !state.recallMessageIds.length &&
    !state.recallSources &&
    !state.recallStages &&
    !state.recallToolRequestIds &&
    !state.recallKnowledge &&
    !state.history
  )
    return false;
  state.recallMessageIds = [];
  delete state.recallSources;
  delete state.recallStages;
  delete state.recallToolRequestIds;
  delete state.recallKnowledge;
  delete state.history;
  return true;
}
/** Root turn admission, managed-context yield and identity-preserving synchronous publication. */
export class UserTurnAuthority {
  constructor(
    private records: UserTurnRecords,
    private artifacts: Pick<ArtifactStore, 'read' | 'put'>,
    private contexts: RootTurnContexts,
    private host: UserTurnHost,
  ) {}
  next(input: ReturnType<typeof UserNextTurnInputSchema.parse>): UserNextTurnResult {
    const task = this.host.task(input.taskId),
      root = this.host.root(task.id),
      state = this.host.state(task.id),
      run = this.host.run(input.runId, task.id);
    this.host.fence(task, input);
    const none = (): UserNextTurnResult => ({
      view: this.host.view(task.id),
      run,
      turn: null,
      execution: null,
    });
    if (!this.host.subagentCurrent(task.id)) return none();
    if (
      state.runId !== run.id ||
      run.taskId !== task.id ||
      run.inputVersion !== task.inputVersion ||
      run.contractVersion !== task.contractVersion
    )
      fail('STALE_INPUT', 'Run no longer owns this input');
    if (this.host.runtimeSwitchPending(task.id)) return none();
    if (this.host.deadlineExpired(task)) {
      this.host.expireDeadline(task);
      Object.assign(run, this.host.run(run.id, task.id));
      return none();
    }
    if (run.state !== 'ACTIVE' || ['ACCEPTED', 'CANCELLED'].includes(task.status)) return none();
    if (
      this.host
        .pendingExecutions(task.id)
        .some((job) => !this.records.getRecord('cluster-tool-scope', job.toolRequestId))
    )
      return none();
    if (run.runtimeOwnerEpoch !== this.host.ownerEpoch)
      fail('RUN_AUTH_EXPIRED', 'Process restart requires explicit resume');
    const pending = this.host
      .turns(task.id)
      .find(
        (t) =>
          t.runId === run.id && this.host.operation(task.id, t.operationId).status === 'ADMITTED',
      );
    if (pending)
      return {
        view: this.host.view(task.id),
        run,
        turn: pending,
        execution: this.host.modelGet({ taskId: task.id, operationId: pending.operationId }),
      };
    const stop = (reason: string, status: Task['status'] = 'BLOCKED') => {
      if (reason === 'STEP_LIMIT' || reason === 'INPUT_QUEUED')
        this.host.clusters().yieldUnreleased(task, reason);
      run.state = 'STOPPED';
      run.reason = reason;
      task.status = status;
      task.stopReason = reason;
      this.records.putRecord('user-run', run.id, run);
      this.host.save(task, 'UserRunStopped', { runId: run.id, reason });
      return none();
    };
    const dialogueInFlight = new Set(
      this.host
        .turns(task.id)
        .filter((turn) => !!turn.reasoning?.dialogue)
        .map((turn) => turn.operationId),
    );
    if (
      this.host
        .operations(task.id)
        .some(
          (o) =>
            o.status === 'UNKNOWN' ||
            (o.status === 'DISPATCHED' &&
              !dialogueInFlight.has(o.id) &&
              !this.host.clusters().turn(o.id)),
        )
    )
      return stop('UNKNOWN_EFFECT_OR_BILL');
    if (
      this.host
        .operations(task.id)
        .some((o) => o.status === 'DISPATCHED' && dialogueInFlight.has(o.id))
    )
      return none();
    if (this.host.costBoundViolated(task.id)) return stop('COST_BOUND_EXCEEDED');
    if (
      this.host
        .tools(task.id)
        .some(
          (r) =>
            ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(r.state) &&
            r.inputVersion === task.inputVersion &&
            r.authorizationVersion === task.authorizationVersion,
        )
    )
      return none();
    this.host.refreshWorkspace(task);
    if (this.host.inboxYield(task)) return stop('INPUT_QUEUED', 'READY');
    if (advanceReasoningSegment(run)) this.records.putRecord('user-run', run.id, run);
    if (run.stepsAllocated >= run.maxSteps) return stop('STEP_LIMIT', 'READY');
    if (this.host.reasonings().selected(task.id)?.dialogue?.dependsOnResult === false) {
      const last = this.host.turns(task.id).find((t) => t.ordinal === state.nextTurnOrdinal - 1);
      const ongoing = this.host.reasonings().independentWork(task, run, last?.id);
      if (ongoing) {
        const work = this.rootTurn(task, root, state, run, none, stop, ongoing);
        if (work.turn || work.contextJobId || run.state !== 'ACTIVE') return work;
      }
    }
    const scopedReasoning = this.host.scopedReasoning(
      task,
      run,
      state,
      input.allowBilateralParallel ?? false,
    );
    if (scopedReasoning) return scopedReasoning;
    Object.assign(task, this.host.task(task.id));
    Object.assign(run, this.host.run(run.id, task.id));
    if (run.state !== 'ACTIVE') return none();
    return this.rootTurn(task, root, state, run, none, stop);
  }

  private rootTurn(
    task: Task,
    root: UserTaskRoot,
    state: UserTaskState,
    run: UserRunRecord,
    none: () => UserNextTurnResult,
    stop: StopTurn,
    ongoing?: { workUnitId: string; question: string },
  ): UserNextTurnResult {
    const stageOwner = this.host.reasonings().selected(task.id);
    if (stageOwner?.dialogue && stageOwner.dialogue.dependsOnResult) return none();
    const admissionSlot =
      stageOwner && this.host.reasonings().blocks(task.id)
        ? this.host.reasonings().slot(stageOwner)
        : this.host.collaborationSlot(task);
    if (!this.host.clusters().rootReady(task.id, admissionSlot.modelBinding.provider))
      return none();
    this.host.reasonings().auto().maybe(task, run);
    Object.assign(task, this.host.task(task.id));
    const selectedReasoning = this.host.reasonings().selected(task.id);
    const reasoning =
      selectedReasoning && !selectedReasoning.dialogue && this.host.reasonings().blocks(task.id)
        ? this.host.reasonings().admit(task, run)
        : null;
    if (
      this.host.reasonings().blocks(task.id) &&
      !reasoning &&
      (!selectedReasoning?.dialogue || selectedReasoning.dialogue.dependsOnResult)
    )
      return none();
    const autoResponse = !reasoning ? this.host.reasonings().auto().response(task, run) : null;
    if (!reasoning && this.host.reasonings().auto().pending(task.id) && !autoResponse)
      return stop('AUTO_RESPONSE_BUDGET_PROTECTED', 'BLOCKED');
    if (
      state.nextTurnOrdinal > USER_TASK_LIMITS.turns ||
      state.nextMessageSequence > USER_TASK_LIMITS.messages
    )
      return stop('TASK_LIMIT');
    const slot = reasoning
      ? this.host.reasonings().slot(reasoning)
      : this.host.collaborationSlot(task);
    if (
      !reasoning &&
      this.host.view(task.id).budget.available < this.host.collaborationBudget(task)
    )
      return stop('BUDGET_EXHAUSTED', 'BUDGET_EXHAUSTED');
    const ordinal = state.nextTurnOrdinal,
      turnKey = `user-${ordinal}`,
      turnId = randomUUID();
    const data = this.contexts.collect({
      task,
      root,
      state,
      run,
      reasoning,
      ...(ongoing ? { ongoing } : {}),
      autoResponse,
      ordinal,
      turnId,
      turnKey,
    });
    let context: UserContextPackage;
    try {
      context = this.contexts.compile(data, rootContextBudget(slot), slot.maxOutputTokens);
    } catch (error) {
      if (error instanceof HoraeError) return stop(error.code);
      throw error;
    }
    if (!reasoning && !autoResponse) {
      const managed = this.host.manageContext(
        task,
        { taskId: task.id, runId: run.id, scopeId: null, scopeEpoch: task.ownerEpoch },
        context,
        this.host.knowledgeBindings(task.id),
        Math.min(
          context.manifest.maxBytes,
          slot.priceProfile.inputTokenCeiling - slot.maxOutputTokens,
        ),
      );
      if (managed.contextJobId) return { ...none(), contextJobId: managed.contextJobId };
      context = managed.context;
    }
    return this.publish(data, slot, context);
  }

  private publish(
    data: RootTurnContextData,
    slot: CollaborationSlot,
    context: UserContextPackage,
  ): UserNextTurnResult {
    const {
      task,
      state,
      run,
      reasoning,
      autoResponse,
      ordinal,
      turnId,
      turnKey,
      operationId,
      capabilityArtifact,
      toolResults,
    } = data;
    const contextArtifact = this.artifacts.put(canonicalJson(context));
    const firstInputTurn =
      !reasoning &&
      !autoResponse &&
      !this.host
        .turns(task.id)
        .some(
          (turn) =>
            turn.inputVersion === task.inputVersion &&
            !(
              turn.status === 'SUPERSEDED' &&
              this.host.operation(task.id, turn.operationId).status === 'CANCELLED'
            ),
        );
    const video = firstInputTurn ? this.contexts.video(task, data.root, data.ledger) : undefined;
    const annotation =
      firstInputTurn && !video
        ? this.contexts.annotation(task, slot.modelBinding, data.ledger)
        : null;
    const native = this.host.nativePrepare({
      task,
      scopeId: null,
      scopeEpoch: task.ownerEpoch,
      turnId,
      operationId,
      binding: slot.modelBinding,
      prompt: context.prompt,
      contextArtifactHash: contextArtifact.hash,
      maxOutputTokens: slot.maxOutputTokens,
      inputCeiling: Math.max(
        0,
        slot.priceProfile.inputTokenCeiling - (annotation ? estimateImageTokens(annotation) : 0),
      ),
      priceProfile: slot.priceProfile,
      consumerKey: reasoning ? this.host.reasonings().marker(reasoning).workUnitId : 'root',
    });
    const request = this.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'model-text-request',
        taskId: task.id,
        turnId,
        contextArtifactHash: contextArtifact.hash,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        logicalTurnId: turnKey,
        connectionId: slot.modelBinding.connectionId,
        connectionRevision: slot.modelBinding.connectionRevision,
        priceProfileHash: slot.modelBinding.priceProfileHash,
        request: {
          ...native.request,
          ...(video ? { video } : {}),
          ...(annotation ? { images: [annotation] } : {}),
        },
        ...(native.sessionId ? { nativeSessionId: native.sessionId } : {}),
      }),
    );
    const turn: UserTurnRecord = {
      evidenceFingerprint: evidenceFingerprint(data),
      ...(autoResponse
        ? { reasoningAdvisory: this.host.reasonings().auto().marker(autoResponse) }
        : {}),
      ...(reasoning ? { reasoning: this.host.reasonings().marker(reasoning) } : {}),
      ...(data.ongoing ? { duringDialogue: data.ongoing.workUnitId } : {}),
      id: turnId,
      taskId: task.id,
      runId: run.id,
      ordinal,
      turnKey,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      operationId,
      status: 'ADMITTED',
      startedAt: new Date().toISOString(),
      contextArtifactHash: contextArtifact.hash,
      requestArtifactHash: request.hash,
      responseArtifactHash: null,
      proposalKind: null,
      capabilityManifestHash: capabilityArtifact.hash,
    };
    this.records.putRecord('user-turn', turn.id, turn);
    if (!reasoning) this.host.clusters().freezeRootTurn(task.id, turn.id);
    const prepared = this.host.prepare({
      id: randomUUID(),
      taskId: task.id,
      ownerEpoch: task.ownerEpoch,
      expectedRevision: task.revision,
      operationId,
      turnKey,
      connectionId: slot.modelBinding.connectionId,
      connectionRevision: slot.modelBinding.connectionRevision,
      requestArtifactHash: request.hash,
      priceProfile: slot.priceProfile,
      expectedPriceProfileHash: slot.modelBinding.priceProfileHash,
      maxOutputTokens: slot.maxOutputTokens,
    });
    if (!prepared.execution) fail('BUDGET_EXCEEDED', 'Turn could not reserve its allocation');
    if (reasoning) this.host.reasonings().issued(reasoning);
    if (autoResponse) this.host.reasonings().auto().issued(autoResponse, turn);
    if (!reasoning && !autoResponse) {
      const report = this.host
        .reasonings()
        .issueDialogueReports(task, 'root', turn.id, context.prompt);
      if (report) {
        Object.assign(turn, report);
        this.records.putRecord('user-turn', turn.id, turn);
      }
    }
    run.stepsAllocated++;
    state.nextTurnOrdinal++;
    // A preference change may still invalidate this prepared request. Retain
    // pending source reads for its replacement until the release transaction.
    if (!reasoning && !mayCarryGlobalMemory(context.prompt)) consumeRootRecall(state);
    this.records.putRecord('user-run', run.id, run);
    this.records.putRecord('user-state', task.id, state);
    for (const result of toolResults.filter((item) => item.required)) {
      const request = this.records.getRecord<UserToolRequest>(
        'user-tool-request',
        result.requestId,
      )!;
      request.consumedByTurn = turn.id;
      this.records.putRecord('user-tool-request', request.id, request);
    }
    return { view: prepared.view, run, turn, execution: prepared.execution };
  }
}
