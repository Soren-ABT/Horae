import { pendingArchitectureSwitch } from './runtime-switch.js';
import { WorkPlanAuthority } from './work-plan.js';
import { ProjectMemoryAuthority } from './project-memory.js';
import { MemoryFeedbackAuthority } from './memory-feedback.js';
import { ProcedureAuthority } from './procedure-state.js';
import { TaskMemoryAuthority } from './context-runtime.js';
import { canonicalJson, HoraeError, type ModelExecutionRecord } from '../../contracts/src/index.js';
import {
  ClusterObserveInputSchema,
  type ClusterPlan,
  type UserClusterView,
} from '../../contracts/src/cluster.js';
import { type WorkProposal, WorkProposalSchema } from '../../contracts/src/user-task.js';
import { type Store, type ArtifactStore } from '../../storage/src/index.js';
import type { ClusterObservationFacts as ModelResultFacts } from './cluster-types.js';
import { RuntimeAuthority } from './runtime-state.js';
import { CandidateAuthority } from './candidate-state.js';
import {
  issuedDirectedReport,
  validDialogueUse,
  recordDialogueUse,
} from './reasoning-dialogue-reports.js';
import { ScopeHistoryAuthority } from './scope-history.js';
import { ContextReadingAuthority } from './context-reading.js';
import { recordConsumerInputExposure } from './directed-dialogue-consumer-input.js';
import type { ClusterHost, ClusterPorts, ClusterObservationFrame } from './cluster-types.js';
import { digest, fail } from './cluster-invariants.js';

export class ClusterObservationAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<
      ClusterHost,
      'task' | 'event' | 'requestReasoning' | 'reportStillCurrent' | 'dialogueTurnCurrent'
    >,
    private port: Pick<
      ClusterPorts,
      | 'turn'
      | 'view'
      | 'op'
      | 'scope'
      | 'putTurn'
      | 'current'
      | 'plan'
      | 'put'
      | 'record'
      | 'validateMaterialRecall'
      | 'messages'
      | 'action'
      | 'advanceToolBatch'
    >,
  ) {}
  observe(raw: unknown): UserClusterView {
    const i = ClusterObserveInputSchema.parse(raw),
      turn = this.port.turn(i.operationId);
    if (!turn || turn.taskId !== i.taskId) fail('CLUSTER_TURN_NOT_FOUND', 'No issued cluster turn');
    const p = this.store.getRecord<ClusterPlan>('cluster-plan', turn.planId)!;
    if (turn.observed) return this.port.view({ taskId: i.taskId });
    const op = this.port.op(i.operationId),
      facts = this.store.getRecord<ModelResultFacts>('model-result', i.operationId);
    if (!facts || op.status === 'UNKNOWN' || ['ADMITTED', 'DISPATCHED'].includes(op.status))
      return this.port.view({ taskId: i.taskId });
    const t = this.host.task(i.taskId),
      s = this.port.scope(p, turn.scopeId);
    turn.observed = true;
    turn.status = 'SETTLED';
    turn.responseArtifactHash = facts.candidateArtifactHash ?? facts.responseArtifactHash ?? null;
    this.port.putTurn(turn);
    if (
      !this.port.current(p, t) ||
      !new RuntimeAuthority(this.store, this.artifacts).current(
        this.store.getRecord<ModelExecutionRecord>('model-execution', i.operationId)?.originRuntime,
        t.id,
      ) ||
      p.id !== this.port.plan(t.id)?.id ||
      turn.scopeEpoch !== s.epoch ||
      turn.ownerEpoch !== t.ownerEpoch ||
      p.state !== 'ACTIVE'
    )
      return this.port.view({ taskId: t.id });
    if (op.status !== 'SUCCEEDED' || !facts.candidateArtifactHash) {
      s.state = 'FAILED';
      s.reason = 'INVALID_MODEL_RESULT';
      this.port.put(p, s);
      this.port.record(p, 'FAILED', s.id, s.parentId, { reason: s.reason }, s.epoch);
      return this.port.view({ taskId: t.id });
    }
    let json: unknown;
    try {
      json = JSON.parse(this.artifacts.read(facts.candidateArtifactHash).toString('utf8'));
    } catch {
      json = null;
    }
    const parsed = WorkProposalSchema.safeParse(json);
    if (!parsed.success) {
      s.state = 'FAILED';
      s.reason = 'INVALID_PROPOSAL';
      this.port.put(p, s);
      this.port.record(p, 'FAILED', s.id, 'root', { reason: s.reason }, s.epoch);
      return this.port.view({ taskId: t.id });
    }
    const proposal = parsed.data;
    const report = issuedDirectedReport(this.store, t.id, turn.id);
    if (
      (turn.legacyDialogueReportWorkUnitId && !this.host.dialogueTurnCurrent?.(t, turn)) ||
      (turn.dialogueReportWorkUnitId && turn.dialogueReportWorkUnitId !== report?.workUnitId) ||
      (report && !this.host.reportStillCurrent?.(t, report))
    ) {
      if (
        report &&
        (!turn.dialogueReportWorkUnitId || report.workUnitId === turn.dialogueReportWorkUnitId)
      ) {
        report.state = 'STALE';
        report.reason = 'SOURCE_CHANGED';
        report.revision++;
        this.store.putRecord('reasoning-work-unit', report.workUnitId, report);
      }
      s.state = 'READY';
      s.reason = 'REASONING_SOURCE_CHANGED';
      this.port.put(p, s);
      return this.port.view({ taskId: t.id });
    }
    if (report) recordConsumerInputExposure(this.store, this.artifacts, report, turn);
    const frame: ClusterObservationFrame = {
      ...(report ? { dialogueReport: report } : {}),
      i,
      p,
      t,
      s,
      turn,
      op,
      facts: { ...facts, candidateArtifactHash: facts.candidateArtifactHash },
    };
    const recall = this.recall(frame, proposal);
    if (recall) return recall;
    const applied = this.apply(frame, proposal);
    if (applied) return applied;
    this.host.event(this.host.task(t.id), 'ClusterProposalRecorded', {
      scopeId: s.id,
      turnId: turn.id,
      kind: proposal.kind,
    });
    return this.port.view({ taskId: t.id });
  }
  recall(frame: ClusterObservationFrame, proposal: WorkProposal): UserClusterView | undefined {
    const { i, p, t, s, turn } = frame;
    if (proposal.readingAnalyses)
      new ContextReadingAuthority(this.store).analyze(i.operationId, proposal.readingAnalyses);
    if (proposal.kind === 'recall' && proposal.recallReasoningStages !== undefined) {
      s.state = 'BLOCKED';
      s.reason = 'CLUSTER_PROPOSAL_UNSUPPORTED';
      this.port.put(p, s);
      this.port.record(
        p,
        'BLOCKED',
        s.id,
        'root',
        {
          reason: s.reason,
          detail:
            'Workers may recall their scoped materials and local history; root-private reasoning stages are unavailable.',
        },
        s.epoch,
      );
      return this.port.view({ taskId: t.id });
    }
    if (Buffer.byteLength(canonicalJson(proposal.frontier)) > 16384) {
      s.state = 'BLOCKED';
      s.reason = 'FRONTIER_LIMIT';
      this.port.put(p, s);
      this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
      return this.port.view({ taskId: t.id });
    }
    delete s.recallKnowledge;
    delete s.knowledgeRecallReset;
    delete s.localRecall;
    if (proposal.kind === 'recall') {
      const local = {
        ...(proposal.history ? { history: proposal.history } : {}),
        ...(proposal.recallMessageIds ? { recallMessageIds: proposal.recallMessageIds } : {}),
        ...(proposal.recallToolRequestIds
          ? { recallToolRequestIds: proposal.recallToolRequestIds }
          : {}),
        ...(proposal.recallStages ? { recallStages: proposal.recallStages } : {}),
        ...(proposal.recallSources ? { recallSources: proposal.recallSources } : {}),
      };
      try {
        new ScopeHistoryAuthority(this.store, this.artifacts).view(t, s, local);
        s.localRecall = local;
      } catch (error) {
        s.state = 'BLOCKED';
        s.reason = error instanceof HoraeError ? error.code : 'CLUSTER_CONTEXT_ERROR';
        this.port.put(p, s);
        this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
        return this.port.view({ taskId: t.id });
      }
    }
    if (proposal.recallKnowledge) {
      try {
        const recall = this.port.validateMaterialRecall(t, p, s, turn, proposal.recallKnowledge);
        s.recallKnowledge = recall.request;
        if (recall.reset) s.knowledgeRecallReset = recall.reset;
      } catch (error) {
        s.state = 'BLOCKED';
        s.reason = error instanceof HoraeError ? error.code : 'CLUSTER_CONTEXT_ERROR';
        this.port.put(p, s);
        this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
        return this.port.view({ taskId: t.id });
      }
    }
    s.frontier = proposal.frontier;
    s.inboxCursor = turn.messageCursor;
    s.state = 'READY';
    for (const m of this.port
      .messages(p)
      .filter((m) => m.to === s.id && m.sequence <= s.inboxCursor)) {
      m.status = 'APPLIED';
      this.store.putRecord('cluster-message', m.id, m);
      this.store.putRecord('cluster-outbox', m.id, { ...m, status: 'APPLIED' });
    }
    this.port.put(p, s);
  }
  learning(frame: ClusterObservationFrame, proposal: WorkProposal): UserClusterView | undefined {
    const { i, p, t, s, turn } = frame;
    new WorkPlanAuthority(this.store, this.artifacts).receive(t, s, i.operationId, proposal);
    if (proposal.coordination?.response && proposal.coordination.response.status !== 'ACCEPT') {
      this.port.record(
        p,
        'BLOCKED',
        s.id,
        'root',
        { reason: s.reason, response: proposal.coordination?.response },
        s.epoch,
      );
      return this.port.view({ taskId: t.id });
    }
    if (proposal.memoryUpdates)
      new TaskMemoryAuthority(this.store, this.artifacts).apply(
        t,
        s.id,
        turn.operationId,
        proposal.memoryUpdates,
      );
    if (proposal.memoryApplications || proposal.memoryFeedback)
      new MemoryFeedbackAuthority(this.store, this.artifacts).apply(
        t,
        s.id,
        turn.operationId,
        proposal.memoryApplications ?? [],
        proposal.memoryFeedback ?? [],
      );
    if (proposal.procedureDeclines)
      new ProcedureAuthority(this.store, this.artifacts).decline(
        t,
        s.id,
        turn.operationId,
        proposal.procedureDeclines,
      );
    if (proposal.procedureProposals)
      new ProcedureAuthority(this.store, this.artifacts).propose(
        t,
        s.id,
        turn.operationId,
        proposal.procedureProposals,
      );
    if (proposal.experienceActions)
      new ProjectMemoryAuthority(this.store, this.artifacts).apply(
        t,
        s.id,
        turn.operationId,
        proposal.experienceActions,
      );
  }
  apply(frame: ClusterObservationFrame, proposal: WorkProposal): UserClusterView | undefined {
    const { i, p, t, s, facts } = frame;
    try {
      const learned = this.learning(frame, proposal);
      if (learned) return learned;
      if (
        pendingArchitectureSwitch(this.store, t.id) &&
        ['tool', 'cluster', 'request_reasoning'].includes(proposal.kind)
      ) {
        this.store.appendEvent({
          taskId: t.id,
          type: 'RuntimeSwitchActionDeferred',
          payload: { operationId: i.operationId, artifactHash: facts.candidateArtifactHash },
        });
        return this.port.view({ taskId: t.id });
      }
      this.disposition(frame, proposal);
    } catch (e) {
      s.state = 'BLOCKED';
      s.reason = e instanceof HoraeError ? e.code : 'CLUSTER_TOOL_ERROR';
      this.port.put(p, s);
      this.port.record(p, 'BLOCKED', s.id, 'root', { reason: s.reason }, s.epoch);
    }
  }
  disposition(frame: ClusterObservationFrame, proposal: WorkProposal): void {
    const { i, p, t, s, turn, facts } = frame;
    if (proposal.kind === 'candidate') {
      const report = frame.dialogueReport;
      if (report && !validDialogueUse(report, proposal)) {
        s.state = 'READY';
        s.reason = 'REASONING_REPORT_USE_REQUIRED';
        this.port.put(p, s);
        return;
      }
      new CandidateAuthority(this.store, this.artifacts).propose(t, {
        scopeId: s.id,
        turnId: turn.id,
        operationId: i.operationId,
        artifactHash: facts.candidateArtifactHash!,
        workspaceRevisionHash: s.workspaceRevisionHash,
        conditionIds: s.packet.criterionIds,
        dossierRef: proposal.researchDossierRef ?? null,
      });
      s.candidate = {
        artifactHash: facts.candidateArtifactHash,
        operationId: i.operationId,
        turnId: turn.id,
        scopeEpoch: s.epoch,
        workspaceRevisionHash: s.workspaceRevisionHash,
      };
      s.state = 'CANDIDATE';
      if (report && proposal.dialogueUse)
        recordDialogueUse(this.store, report, turn.id, proposal.dialogueUse);
      s.resolution = null;
      this.port.put(p, s);
      this.port.record(
        p,
        'CANDIDATE',
        s.id,
        s.parentId,
        { candidate: s.candidate, message: proposal.message },
        s.epoch,
      );
    } else if (proposal.kind === 'needs_input') {
      s.state = 'WAITING';
      s.reason = 'NEEDS_INPUT';
      this.port.put(p, s);
      this.port.record(p, 'NEEDS_INPUT', s.id, 'root', proposal.message, s.epoch);
    } else if (proposal.kind === 'request_reasoning') {
      if (!this.host.requestReasoning)
        fail('REASONING_UNAVAILABLE', 'Scoped reasoning is unavailable');
      const result = this.host.requestReasoning(t.id, s.id, s.epoch, turn.id, proposal);
      this.port.record(
        p,
        result.started ? 'REASONING_REQUESTED' : 'REASONING_SKIPPED',
        s.id,
        'root',
        result,
        s.epoch,
      );
    } else if (proposal.kind === 'cluster')
      this.port.action(
        {
          id: 'cluster-action-' + digest({ turn: turn.id }),
          taskId: t.id,
          planId: p.id,
          ownerEpoch: t.ownerEpoch,
          scopeId: s.id,
          scopeEpoch: s.epoch,
          action: proposal.cluster,
        },
        true,
      );
    else if (proposal.kind === 'tool') {
      s.toolBatch = {
        turnId: turn.id,
        proposalArtifactHash: facts.candidateArtifactHash!,
        nextIndex: 0,
        scopeEpoch: s.epoch,
      };
      this.port.put(p, s);
      this.port.advanceToolBatch(t, p, s);
    } else if (proposal.kind !== 'progress' && proposal.kind !== 'recall')
      fail(
        'CLUSTER_PROPOSAL_UNSUPPORTED',
        'Scope uses only local history and bounded task packets',
      );
  }
}
