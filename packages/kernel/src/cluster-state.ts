import { WorkPlanAuthority, activeDelegationPolicy } from './work-plan.js';
import { IntegrationAuthority } from './integration-state.js';
import { type Task, type ModelExecutionRecord } from '../../contracts/src/index.js';
import {
  type ClusterPlan,
  type ClusterScope,
  type ClusterTurn,
  type UserClusterView,
  type ClusterNextResult,
} from '../../contracts/src/cluster.js';
import { type UserToolRequest, type WorkProposal } from '../../contracts/src/user-task.js';
import { type ExecutionJob } from '../../contracts/src/user-execution.js';
import { KnowledgeAuthority } from './knowledge-state.js';
import { TaskAttachmentAuthority } from './attachment-state.js';
import { type RecallKnowledgeInput } from '../../contracts/src/attachments.js';
import { type KnowledgeBinding } from '../../contracts/src/knowledge.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import { loadProjectInstructions } from './project-instructions.js';
import { type ProjectInstruction } from '../../contracts/src/instructions.js';
import { ApprovalRequest } from '../../contracts/src/approval.js';
import { ModelResourceAuthority } from './model-resources.js';
import { RuntimeAuthority } from './runtime-state.js';
import { ResearchProvenance } from '../../contracts/src/research.js';
import { ClusterRecords } from './cluster-records.js';
import { ClusterReadAuthority } from './cluster-read.js';
import { ClusterControlAuthority } from './cluster-control.js';
import { ClusterLifecycleAuthority } from './cluster-lifecycle.js';
import { ClusterActionAuthority } from './cluster-actions.js';
import { ClusterDispatchAuthority } from './cluster-dispatch.js';
import { ClusterTurnContext } from './cluster-turn-context.js';
import { ClusterTurnAdmission } from './cluster-turn-admission.js';
import { ClusterObservationAuthority } from './cluster-observation.js';
import { ClusterToolControl } from './cluster-tool-control.js';
import { ClusterWorkTools } from './cluster-work-tools.js';
import type { ClusterHost } from './cluster-types.js';
export type { ClusterHost } from './cluster-types.js';
export class ClusterAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: ClusterHost,
  ) {}
  plan(taskId: string): ClusterPlan | null {
    return this.cluster_records().plan(taskId);
  }
  reasoningConsumer(
    taskId: string,
    scopeId: string,
  ): ReturnType<ClusterLifecycleAuthority['reasoningConsumer']> {
    return this.cluster_lifecycle().reasoningConsumer(taskId, scopeId);
  }
  setReasoningWait(
    taskId: string,
    consumer: { scopeId: string; epoch: number; premiseVersion: string },
    workUnitId: string | null,
    expectedWorkUnitId?: string,
    unresolvedReason?: string,
  ): ReturnType<ClusterLifecycleAuthority['setReasoningWait']> {
    return this.cluster_lifecycle().setReasoningWait(
      taskId,
      consumer,
      workUnitId,
      expectedWorkUnitId,
      unresolvedReason,
    );
  }
  acceptReasoningResponse(
    taskId: string,
    consumer: { scopeId: string; epoch: number; premiseVersion: string },
    workUnitId: string,
    proposal: WorkProposal,
    responseArtifactHash: string,
  ): ReturnType<ClusterLifecycleAuthority['acceptReasoningResponse']> {
    return this.cluster_lifecycle().acceptReasoningResponse(
      taskId,
      consumer,
      workUnitId,
      proposal,
      responseArtifactHash,
    );
  }
  scopes(p: ClusterPlan): ClusterScope[] {
    return this.cluster_records().scopes(p);
  }
  turns(p: ClusterPlan): ClusterTurn[] {
    return this.cluster_records().turns(p);
  }
  turn(operationId: string): ClusterTurn | null {
    return this.cluster_records().turn(operationId);
  }
  private putTurn(t: ClusterTurn): ReturnType<ClusterRecords['putTurn']> {
    return this.cluster_records().putTurn(t);
  }
  private put(p: ClusterPlan, s?: ClusterScope): ReturnType<ClusterRecords['put']> {
    return this.cluster_records().put(p, s);
  }
  private scope(p: ClusterPlan, id: string): ReturnType<ClusterRecords['scope']> {
    return this.cluster_records().scope(p, id);
  }
  private op(id: string): ReturnType<ClusterRecords['op']> {
    return this.cluster_records().op(id);
  }
  private current(p: ClusterPlan, t: Task): ReturnType<ClusterRecords['current']> {
    return this.cluster_records().current(p, t);
  }
  private record(
    p: ClusterPlan,
    type: string,
    from: string,
    to: string,
    payload: unknown,
    epoch: number,
  ): ReturnType<ClusterRecords['record']> {
    return this.cluster_records().record(p, type, from, to, payload, epoch);
  }
  private messages(p: ClusterPlan): ReturnType<ClusterRecords['messages']> {
    return this.cluster_records().messages(p);
  }
  private page(hash: string, offset: number, max: number): ReturnType<ClusterRecords['page']> {
    return this.cluster_records().page(hash, offset, max);
  }
  context(taskId: string): ReturnType<ClusterReadAuthority['context']> {
    return this.cluster_read().context(taskId);
  }
  freezeRootTurn(
    taskId: string,
    turnId: string,
  ): ReturnType<ClusterReadAuthority['freezeRootTurn']> {
    return this.cluster_read().freezeRootTurn(taskId, turnId);
  }
  ackRootTurn(taskId: string, turnId: string): ReturnType<ClusterReadAuthority['ackRootTurn']> {
    return this.cluster_read().ackRootTurn(taskId, turnId);
  }
  private counts(taskId: string): ReturnType<ClusterRecords['counts']> {
    return this.cluster_records().counts(taskId);
  }
  private contextOperations(
    taskId: string,
    scopeId: string,
  ): ReturnType<ClusterRecords['contextOperations']> {
    return this.cluster_records().contextOperations(taskId, scopeId);
  }
  private readyWait(
    p: ClusterPlan,
    w: NonNullable<ClusterScope['waiting']>,
    id: string,
  ): ReturnType<ClusterRecords['readyWait']> {
    return this.cluster_records().readyWait(p, w, id);
  }
  rootReady(
    taskId: string,
    actualProvider?: 'openai' | 'anthropic' | 'google',
  ): ReturnType<ClusterRecords['rootReady']> {
    return this.cluster_records().rootReady(taskId, actualProvider);
  }
  unresolved(taskId: string): ReturnType<ClusterRecords['unresolved']> {
    return this.cluster_records().unresolved(taskId);
  }
  private rootTail(p: ClusterPlan): {
    minimumRootCalls: number;
    protectedVerificationMicroUsd: number;
    protectedRootMicroUsd: number;
    protectedReasoningMicroUsd: number;
  } {
    return this.cluster_records().rootTail(p);
  }
  view(raw: unknown): UserClusterView {
    return this.cluster_read().view(raw);
  }
  configure(raw: unknown, preserveTask = false): TaskView {
    return this.cluster_control().configure(raw, preserveTask);
  }
  private checkPaths(
    paths: string[],
    wholeWorkspace = false,
  ): ReturnType<ClusterControlAuthority['checkPaths']> {
    return this.cluster_control().checkPaths(paths, wholeWorkspace);
  }
  private pathAllowed(
    paths: string[],
    path: string,
  ): ReturnType<ClusterControlAuthority['pathAllowed']> {
    return this.cluster_control().pathAllowed(paths, path);
  }
  private descendant(p: ClusterPlan, id: string, parent: string): boolean {
    return this.cluster_control().descendant(p, id, parent);
  }
  private stopScope(
    p: ClusterPlan,
    s: ClusterScope,
    state: ClusterScope['state'],
    reason: string,
  ): ReturnType<ClusterControlAuthority['stopScope']> {
    return this.cluster_control().stopScope(p, s, state, reason);
  }
  controlTree(
    task: Task,
    kind: 'PAUSE' | 'CANCEL' | 'INTERRUPT' | 'INVALIDATE' | 'RESUME',
    reason: string,
  ): ReturnType<ClusterControlAuthority['controlTree']> {
    return this.cluster_control().controlTree(task, kind, reason);
  }
  sync(task: Task): ReturnType<ClusterLifecycleAuthority['sync']> {
    return this.cluster_lifecycle().sync(task);
  }
  authorizationChanged(
    task: Task,
    reason: string,
  ): ReturnType<ClusterLifecycleAuthority['authorizationChanged']> {
    return this.cluster_lifecycle().authorizationChanged(task, reason);
  }
  recover(): ReturnType<ClusterLifecycleAuthority['recover']> {
    return this.cluster_lifecycle().recover();
  }
  yieldUnreleased(
    task: Task,
    reason: 'STEP_LIMIT' | 'INPUT_QUEUED' | 'GOAL_BUDGET_EXHAUSTED' | 'REASONING_SOURCE_CHANGED',
    selected?: ClusterTurn,
  ): ReturnType<ClusterLifecycleAuthority['yieldUnreleased']> {
    return this.cluster_lifecycle().yieldUnreleased(task, reason, selected);
  }
  action(
    raw: unknown,
    fromModel = false,
    provenance: ResearchProvenance = { kind: 'USER' },
  ): UserClusterView {
    return this.cluster_actions().action(raw, fromModel, provenance);
  }
  private allowedArtifacts(
    p: ClusterPlan,
    scopeId: string,
  ): ReturnType<ClusterReadAuthority['allowedArtifacts']> {
    return this.cluster_read().allowedArtifacts(p, scopeId);
  }
  private knowledgeBindings(p: ClusterPlan, s: ClusterScope): KnowledgeBinding[] {
    return this.cluster_read().knowledgeBindings(p, s);
  }
  private instructions(t: Task, s: ClusterScope, paths: string[]): ProjectInstruction[] {
    return this.cluster_read().instructions(t, s, paths);
  }
  private mergeWorkspace(
    t: Task,
    s: ClusterScope,
  ): ReturnType<ClusterControlAuthority['mergeWorkspace']> {
    return this.cluster_control().mergeWorkspace(t, s);
  }
  private dispatchOrder(
    p: ClusterPlan,
    t: Task,
  ): ReturnType<ClusterTurnAdmission['dispatchOrder']> {
    return this.cluster_turn_admission().dispatchOrder(p, t);
  }
  next(raw: unknown): ClusterNextResult {
    return this.cluster_turn_admission().next(raw);
  }
  release(execution: ModelExecutionRecord): ReturnType<ClusterTurnAdmission['release']> {
    return this.cluster_turn_admission().release(execution);
  }
  private materialPage(
    t: Task,
    s: ClusterScope,
    bindings: KnowledgeBinding[],
  ): ReturnType<ClusterReadAuthority['materialPage']> {
    return this.cluster_read().materialPage(t, s, bindings);
  }
  private validateMaterialRecall(
    t: Task,
    p: ClusterPlan,
    s: ClusterScope,
    turn: ClusterTurn,
    request: RecallKnowledgeInput,
  ): ReturnType<ClusterReadAuthority['validateMaterialRecall']> {
    return this.cluster_read().validateMaterialRecall(t, p, s, turn, request);
  }
  observe(raw: unknown): UserClusterView {
    return this.cluster_observation().observe(raw);
  }
  private advanceToolBatch(t: Task, p: ClusterPlan, s: ClusterScope): void {
    return this.cluster_tool_control().advanceToolBatch(t, p, s);
  }
  private toolId(turnId: string, callIndex = 0): string {
    return this.cluster_tool_control().toolId(turnId, callIndex);
  }
  private approveTool(
    t: Task,
    p: ClusterPlan,
    s: ClusterScope,
    turn: ClusterTurn,
    call: NonNullable<WorkProposal['tool']>,
    hash: string,
    id: string,
  ): boolean {
    return this.cluster_tool_control().approveTool(t, p, s, turn, call, hash, id);
  }
  private finishPendingTool(
    p: ClusterPlan,
    s: ClusterScope,
    id: string,
  ): ReturnType<ClusterToolControl['finishPendingTool']> {
    return this.cluster_tool_control().finishPendingTool(p, s, id);
  }
  approvalDecided(request: ApprovalRequest): ReturnType<ClusterToolControl['approvalDecided']> {
    return this.cluster_tool_control().approvalDecided(request);
  }
  private tool(
    t: Task,
    p: ClusterPlan,
    s: ClusterScope,
    turn: ClusterTurn,
    proposal: WorkProposal,
    hash: string,
  ): ReturnType<ClusterWorkTools['tool']> {
    return this.cluster_work_tools().tool(t, p, s, turn, proposal, hash);
  }
  toolCurrent(task: Task, request: UserToolRequest): boolean | null {
    return this.cluster_tool_control().toolCurrent(task, request);
  }
  finishJob(t: Task, job: ExecutionJob): ReturnType<ClusterToolControl['finishJob']> {
    return this.cluster_tool_control().finishJob(t, job);
  }
  verify(task: Task): ReturnType<ClusterReadAuthority['verify']> {
    return this.cluster_read().verify(task);
  }
  private cluster_records(): ClusterRecords {
    return new ClusterRecords(this.store, this.artifacts, this.host, {
      binding: (id) => new RuntimeAuthority(this.store, this.artifacts).binding(id),
      workPlanEnabled: (id) => new WorkPlanAuthority(this.store, this.artifacts).enabled(id),
      workPlan: (id) => new WorkPlanAuthority(this.store, this.artifacts).current(id),
      delegationPolicy: (id) => activeDelegationPolicy(this.store, this.artifacts, id),
    });
  }
  private cluster_read(): ClusterReadAuthority {
    return new ClusterReadAuthority(
      this.store,
      this.artifacts,
      this.host,
      {
        plan: (...args) => this.plan(...args),
        messages: (...args) => this.messages(...args),
        rootReady: (...args) => this.rootReady(...args),
        scopes: (...args) => this.scopes(...args),
        page: (...args) => this.page(...args),
        readyWait: (...args) => this.readyWait(...args),
        put: (...args) => this.put(...args),
        counts: (...args) => this.counts(...args),
        turns: (...args) => this.turns(...args),
        op: (...args) => this.op(...args),
        contextOperations: (...args) => this.contextOperations(...args),
        current: (...args) => this.current(...args),
        reasoningConsumer: (...args) => this.reasoningConsumer(...args),
        dispatchOrder: (...args) => this.dispatchOrder(...args),
        rootTail: (...args) => this.rootTail(...args),
        unresolved: (...args) => this.unresolved(...args),
        scope: (...args) => this.scope(...args),
        turn: (...args) => this.turn(...args),
      },
      {
        resources: () => new ModelResourceAuthority(this.store, this.artifacts),
        integrationCheck: (...args) =>
          new IntegrationAuthority(this.store, this.artifacts).check(...args),
        knowledge: () => new KnowledgeAuthority(this.store, this.artifacts),
        materials: () =>
          new TaskAttachmentAuthority(this.store, this.artifacts, {
            task: (id) => this.host.task(id),
            assertOwner: () => {},
          }),
        projectInstructions: (input) => loadProjectInstructions(this.artifacts, input),
      },
    );
  }
  private cluster_control(): ClusterControlAuthority {
    return new ClusterControlAuthority(this.store, this.artifacts, this.host, {
      plan: (...args) => this.plan(...args),
      put: (...args) => this.put(...args),
      record: (...args) => this.record(...args),
      scope: (...args) => this.scope(...args),
      turns: (...args) => this.turns(...args),
      op: (...args) => this.op(...args),
      putTurn: (...args) => this.putTurn(...args),
      current: (...args) => this.current(...args),
      scopes: (...args) => this.scopes(...args),
    });
  }
  private cluster_lifecycle(): ClusterLifecycleAuthority {
    return new ClusterLifecycleAuthority(this.store, this.artifacts, this.host, {
      plan: (...args) => this.plan(...args),
      current: (...args) => this.current(...args),
      scope: (...args) => this.scope(...args),
      turns: (...args) => this.turns(...args),
      op: (...args) => this.op(...args),
      put: (...args) => this.put(...args),
      record: (...args) => this.record(...args),
      controlTree: (...args) => this.controlTree(...args),
      scopes: (...args) => this.scopes(...args),
      putTurn: (...args) => this.putTurn(...args),
    });
  }
  private cluster_actions(): ClusterActionAuthority {
    return new ClusterActionAuthority(
      this.store,
      this.artifacts,
      this.host,
      {
        plan: (...args) => this.plan(...args),
        view: (...args) => this.view(...args),
        current: (...args) => this.current(...args),
        scope: (...args) => this.scope(...args),
        put: (...args) => this.put(...args),
        record: (...args) => this.record(...args),
        turns: (...args) => this.turns(...args),
        op: (...args) => this.op(...args),
        allowedArtifacts: (...args) => this.allowedArtifacts(...args),
        readyWait: (...args) => this.readyWait(...args),
        descendant: (...args) => this.descendant(...args),
        scopes: (...args) => this.scopes(...args),
        page: (...args) => this.page(...args),
        mergeWorkspace: (...args) => this.mergeWorkspace(...args),
        pathAllowed: (...args) => this.pathAllowed(...args),
        stopScope: (...args) => this.stopScope(...args),
      },
      this.cluster_dispatch(),
    );
  }
  private cluster_dispatch(): ClusterDispatchAuthority {
    return new ClusterDispatchAuthority(this.store, this.artifacts, this.host, {
      scopes: (...args) => this.scopes(...args),
      pathAllowed: (...args) => this.pathAllowed(...args),
      checkPaths: (...args) => this.checkPaths(...args),
      scope: (...args) => this.scope(...args),
      descendant: (...args) => this.descendant(...args),
      allowedArtifacts: (...args) => this.allowedArtifacts(...args),
      knowledgeBindings: (...args) => this.knowledgeBindings(...args),
      put: (...args) => this.put(...args),
      record: (...args) => this.record(...args),
    });
  }
  private cluster_turn_context(): ClusterTurnContext {
    return new ClusterTurnContext(this.store, this.artifacts, this.host, {
      knowledgeBindings: (...args) => this.knowledgeBindings(...args),
      messages: (...args) => this.messages(...args),
      instructions: (...args) => this.instructions(...args),
      reasoningConsumer: (...args) => this.reasoningConsumer(...args),
      materialPage: (...args) => this.materialPage(...args),
      scope: (...args) => this.scope(...args),
    });
  }
  private cluster_turn_admission(): ClusterTurnAdmission {
    return new ClusterTurnAdmission(
      this.store,
      this.artifacts,
      this.host,
      {
        scope: (...args) => this.scope(...args),
        turns: (...args) => this.turns(...args),
        op: (...args) => this.op(...args),
        rootTail: (...args) => this.rootTail(...args),
        scopes: (...args) => this.scopes(...args),
        turn: (...args) => this.turn(...args),
        plan: (...args) => this.plan(...args),
        current: (...args) => this.current(...args),
        putTurn: (...args) => this.putTurn(...args),
        finishJob: (...args) => this.finishJob(...args),
        toolCurrent: (...args) => this.toolCurrent(...args),
        put: (...args) => this.put(...args),
        finishPendingTool: (...args) => this.finishPendingTool(...args),
        record: (...args) => this.record(...args),
        tool: (...args) => this.tool(...args),
        advanceToolBatch: (...args) => this.advanceToolBatch(...args),
        readyWait: (...args) => this.readyWait(...args),
        counts: (...args) => this.counts(...args),
        contextOperations: (...args) => this.contextOperations(...args),
      },
      this.cluster_turn_context(),
    );
  }
  private cluster_observation(): ClusterObservationAuthority {
    return new ClusterObservationAuthority(this.store, this.artifacts, this.host, {
      turn: (...args) => this.turn(...args),
      view: (...args) => this.view(...args),
      op: (...args) => this.op(...args),
      scope: (...args) => this.scope(...args),
      putTurn: (...args) => this.putTurn(...args),
      current: (...args) => this.current(...args),
      plan: (...args) => this.plan(...args),
      put: (...args) => this.put(...args),
      record: (...args) => this.record(...args),
      validateMaterialRecall: (...args) => this.validateMaterialRecall(...args),
      messages: (...args) => this.messages(...args),
      action: (...args) => this.action(...args),
      advanceToolBatch: (...args) => this.advanceToolBatch(...args),
    });
  }
  private cluster_tool_control(): ClusterToolControl {
    return new ClusterToolControl(this.store, this.artifacts, this.host, {
      put: (...args) => this.put(...args),
      tool: (...args) => this.tool(...args),
      scope: (...args) => this.scope(...args),
      record: (...args) => this.record(...args),
      plan: (...args) => this.plan(...args),
      current: (...args) => this.current(...args),
      knowledgeBindings: (...args) => this.knowledgeBindings(...args),
    });
  }
  private cluster_work_tools(): ClusterWorkTools {
    return new ClusterWorkTools(this.store, this.artifacts, this.host, {
      toolId: (...args) => this.toolId(...args),
      approveTool: (...args) => this.approveTool(...args),
      put: (...args) => this.put(...args),
      finishPendingTool: (...args) => this.finishPendingTool(...args),
      pathAllowed: (...args) => this.pathAllowed(...args),
      instructions: (...args) => this.instructions(...args),
      record: (...args) => this.record(...args),
      knowledgeBindings: (...args) => this.knowledgeBindings(...args),
    });
  }
}
