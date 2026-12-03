import { createHash, randomUUID } from 'node:crypto';
import {
  canonicalJson,
  HoraeError,
  type ModelExecutionRecord,
  type Operation,
} from '../../contracts/src/index.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type {
  ReasoningExecutionPlan,
  ReasoningExecutionState,
  ReasoningExecutionMarker,
  ReasoningStage,
  ReasoningStageHistoryItem,
  ReasoningWorkUnit,
  StartUserReasoningInput,
} from '../../contracts/src/reasoning-assist.js';
import {
  WorkProposalSchema,
  type WorkProposal,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { estimateReservation } from '../../providers/src/billing.js';
import { parseDialogueSubmission } from './reasoning-dialogue.js';

const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
function fail(message: string): never {
  throw new HoraeError('REASONING_STAGE_INVALID', message);
}
export function createReasoningPlan(
  input: StartUserReasoningInput,
  freeze: (raw: unknown, role?: 'SOLVER' | 'CRITIC' | 'SYNTHESIS') => CollaborationSlot,
  artifacts: ArtifactStore,
): ReasoningExecutionPlan | null {
  const e = input.execution;
  if (e?.kind !== 'SEQUENTIAL_REVIEW') return null;
  if (input.maxCalls < 1 + 2 * e.rounds)
    throw new HoraeError(
      'REASONING_CALL_ALLOWANCE_REQUIRED',
      'The work-unit cap must cover solver and every critic/synthesis round',
    );
  const solver = freeze(e.solver, 'SOLVER'),
    critic = freeze(e.critic, 'CRITIC'),
    synthesis = 'reuse' in e.synthesis ? solver : freeze(e.synthesis, 'SYNTHESIS');
  const body = {
    id: randomUUID(),
    version: 'reasoning-sequential-v1' as const,
    taskId: input.taskId,
    workUnitId: input.workUnitId,
    solver,
    critic,
    synthesis,
    rounds: e.rounds,
    reason: e.reason,
  };
  return { ...body, configArtifactHash: artifacts.put(canonicalJson(body)).hash };
}
export function initialReasoningState(
  plan: ReasoningExecutionPlan,
  lineageStartOrdinal = 0,
): ReasoningExecutionState {
  return {
    lineageStartOrdinal,
    lineageStartPhaseGeneration: 1,
    planId: plan.id,
    phase: 'SOLVE',
    round: 1,
    phaseGeneration: 1,
    phaseCallsAllocated: 0,
    initialCandidateRef: null,
    actorCandidateRef: null,
    critiqueRef: null,
    synthesisRef: null,
  };
}
export function reasoningSlot(unit: ReasoningWorkUnit): CollaborationSlot {
  const p = unit.executionPlan,
    s = unit.executionState;
  if (!p || !s) return unit.slot;
  return s.phase === 'CRITIQUE' ? p.critic : s.phase === 'SYNTHESIZE' ? p.synthesis : p.solver;
}
export function remainingReasoningSlots(unit: ReasoningWorkUnit): CollaborationSlot[] {
  const p = unit.executionPlan,
    s = unit.executionState;
  if (!p || !s)
    return ['RETURNED', 'FAILED', 'CANCELLED', 'STALE'].includes(unit.state) ? [] : [unit.slot];
  if (s.phase === 'COMPLETE' || ['RETURNED', 'FAILED', 'CANCELLED', 'STALE'].includes(unit.state))
    return [];
  const slots: CollaborationSlot[] = [];
  if (s.phase === 'SOLVE') slots.push(p.solver, p.critic, p.synthesis);
  else if (s.phase === 'CRITIQUE') slots.push(p.critic, p.synthesis);
  else slots.push(p.synthesis);
  for (let r = s.round + 1; r <= p.rounds; r++) slots.push(p.critic, p.synthesis);
  return slots;
}
export function remainingReasoningBudget(unit: ReasoningWorkUnit) {
  return remainingReasoningSlots(unit).reduce(
    (n, s) => n + estimateReservation(s.priceProfile).reserveMicroUsd,
    0,
  );
}
export function reasoningStageMarker(
  unit: ReasoningWorkUnit,
): ReasoningExecutionMarker | undefined {
  const p = unit.executionPlan,
    s = unit.executionState;
  if (!p || !s || s.phase === 'COMPLETE') return undefined;
  return {
    planId: p.id,
    configArtifactHash: p.configArtifactHash,
    phaseGeneration: s.phaseGeneration,
    phase: s.phase,
    round: s.round,
    role: s.phase === 'SOLVE' ? 'SOLVER' : s.phase === 'CRITIQUE' ? 'CRITIC' : 'SYNTHESIS',
    attempt: s.phaseCallsAllocated + 1,
    slotHash: hash(reasoningSlot(unit)),
  };
}
export function validateReasoningStage(
  unit: ReasoningWorkUnit,
  turn: UserTurnRecord,
  store: Store,
  artifacts: ArtifactStore,
) {
  const p = unit.executionPlan,
    s = unit.executionState,
    m = turn.reasoning?.execution;
  if (!p && !s && !m) return;
  if (!p || !s || !m || s.phase === 'COMPLETE')
    fail('A local stage requires the exact registered execution plan');
  verifyReasoningPlanSources(unit, artifacts, store);
  const expected = reasoningStageMarker(unit)!;
  const exists = !!store.getRecord('model-execution', turn.operationId);
  expected.attempt = s.phaseCallsAllocated + (exists ? 0 : 1);
  if (canonicalJson(m) !== canonicalJson(expected))
    fail('The issued role, phase, round, attempt or slot changed');
}
function full(artifacts: ArtifactStore, ref: { turnId: string; artifactHash: string } | null) {
  return ref ? { ...ref, content: artifacts.read(ref.artifactHash).toString('utf8') } : null;
}
export function reasoningExecutionContext(
  unit: ReasoningWorkUnit,
  artifacts: ArtifactStore,
  store: Store,
) {
  const p = unit.executionPlan,
    s = unit.executionState,
    m = reasoningStageMarker(unit);
  if (!p || !s || !m) return null;
  verifyReasoningPlanSources(unit, artifacts, store);
  const slot = reasoningSlot(unit);
  return {
    ...m,
    rounds: p.rounds,
    modelSource: {
      provider: slot.modelBinding.provider,
      model: slot.modelBinding.model,
      connectionId: slot.modelBinding.connectionId,
      connectionRevision: slot.modelBinding.connectionRevision,
    },
    candidate: full(artifacts, s.actorCandidateRef),
    review: s.phase === 'SYNTHESIZE' ? full(artifacts, s.critiqueRef) : null,
    initialCandidate: full(artifacts, s.initialCandidateRef),
  };
}
/** Returns true only for an intermediate transition; final candidate still uses the R1 evidence gate. */
export function advanceReasoningStage(
  unit: ReasoningWorkUnit,
  turn: UserTurnRecord,
  proposal: WorkProposal,
  artifactHash: string,
  artifacts: ArtifactStore,
): boolean {
  const p = unit.executionPlan,
    s = unit.executionState;
  if (!p || !s) return false;
  if (['progress', 'needs_input', 'recall', 'tool'].includes(proposal.kind)) return false;
  const ref = { turnId: turn.id, artifactHash };
  if (s.phase === 'SOLVE') {
    if (proposal.kind !== 'candidate' || !proposal.reasoningReport || proposal.reviewResponse)
      fail('Solver must return its local candidate and report, not a root review');
    s.initialCandidateRef = ref;
    s.actorCandidateRef = ref;
    s.phase = 'CRITIQUE';
    s.critiqueRef = null;
  } else if (s.phase === 'CRITIQUE') {
    if (
      proposal.kind !== 'review' ||
      !proposal.review ||
      !s.actorCandidateRef ||
      proposal.review.candidateTurnId !== s.actorCandidateRef.turnId ||
      proposal.review.candidateArtifactHash !== s.actorCandidateRef.artifactHash
    )
      fail('Critique must target this round exact candidate');
    artifacts.read(s.actorCandidateRef.artifactHash);
    s.critiqueRef = ref;
    s.phase = 'SYNTHESIZE';
  } else if (s.phase === 'SYNTHESIZE') {
    if (
      proposal.kind !== 'candidate' ||
      !proposal.reasoningReport ||
      !proposal.reviewResponse ||
      !s.critiqueRef ||
      proposal.reviewResponse.reviewArtifactHash !== s.critiqueRef.artifactHash
    )
      fail('Synthesis must bind this exact critique');
    const critique = JSON.parse(
      artifacts.read(s.critiqueRef.artifactHash).toString('utf8'),
    ) as WorkProposal;
    const expected = critique.review!.findings.map((f) => f.id).sort(),
      actual = proposal.reviewResponse.responses.map((r) => r.id).sort();
    if (canonicalJson(expected) !== canonicalJson(actual))
      fail('Synthesis must respond to every finding exactly once');
    s.synthesisRef = ref;
    s.actorCandidateRef = ref;
    if (s.round >= p.rounds) {
      s.phase = 'COMPLETE';
      s.phaseGeneration++;
      s.phaseCallsAllocated = 0;
      return false;
    }
    s.round++;
    s.phase = 'CRITIQUE';
    s.critiqueRef = null;
  } else fail('Completed local stages cannot consume another role output');
  s.phaseGeneration++;
  s.phaseCallsAllocated = 0;
  return true;
}
export function verifyReasoningPlanSources(
  unit: ReasoningWorkUnit,
  artifacts: ArtifactStore,
  store: Store,
) {
  if (!unit.executionPlan) return;
  if (unit.executionPlan) {
    const { configArtifactHash, ...expected } = unit.executionPlan;
    const registered = store.getRecord<ReasoningExecutionPlan>(
      'reasoning-execution-plan',
      unit.executionPlan.id,
    );
    if (
      !registered ||
      canonicalJson(registered) !== canonicalJson(unit.executionPlan) ||
      unit.executionPlan.taskId !== unit.taskId ||
      unit.executionPlan.workUnitId !== unit.workUnitId
    )
      fail('Execution plan registration does not belong to this work unit');
    const original = JSON.parse(artifacts.read(configArtifactHash).toString('utf8'));
    if (canonicalJson(original) !== canonicalJson(expected))
      fail('Execution plan metadata differs from its immutable source');
  }
  for (const ref of [
    unit.executionState?.initialCandidateRef,
    unit.executionState?.actorCandidateRef,
    unit.executionState?.critiqueRef,
    unit.executionState?.synthesisRef,
  ])
    if (ref) artifacts.read(ref.artifactHash);
  for (const stage of store
    .recordsForTask<import('../../contracts/src/reasoning-assist.js').ReasoningStage>(
      'reasoning-stage',
      unit.taskId,
    )
    .filter(
      (s) =>
        s.workUnitId === unit.workUnitId &&
        s.accepted &&
        s.execution?.planId === unit.executionPlan?.id,
    )) {
    const turn = store.getRecord<UserTurnRecord>('user-turn', stage.turnId),
      op = store.getRecord<Operation>('operation', stage.operationId),
      execution = store.getRecord<import('../../contracts/src/index.js').ModelExecutionRecord>(
        'model-execution',
        stage.operationId,
      );
    if (
      !turn?.reasoning?.execution ||
      turn.taskId !== unit.taskId ||
      turn.reasoning.workUnitId !== unit.workUnitId ||
      stage.epoch !== turn.reasoning.epoch ||
      stage.ordinal !== turn.ordinal ||
      turn.operationId !== stage.operationId ||
      turn.responseArtifactHash !== stage.artifactHash ||
      canonicalJson(turn.reasoning.execution) !== canonicalJson(stage.execution) ||
      op?.status !== 'SUCCEEDED' ||
      op.taskId !== unit.taskId ||
      op.inputVersion !== turn.inputVersion ||
      op.contractVersion !== turn.contractVersion ||
      op.authorizationVersion !== turn.reasoning.authorizationVersion ||
      op.actualCost === null ||
      !execution ||
      execution.taskId !== unit.taskId ||
      execution.operationId !== stage.operationId ||
      execution.turnId !== turn.id
    )
      fail('A registered local stage lacks its exact successful frozen operation');
    const role = stage.execution!.role,
      slot =
        role === 'SOLVER'
          ? unit.executionPlan!.solver
          : role === 'CRITIC'
            ? unit.executionPlan!.critic
            : unit.executionPlan!.synthesis;
    if (
      canonicalJson(slot.modelBinding) !== canonicalJson(execution.binding) ||
      stage.execution!.slotHash !== hash(slot)
    )
      fail('A historical stage has another frozen role or model source');
    artifacts.read(stage.artifactHash!);
    const context = JSON.parse(artifacts.read(turn.contextArtifactHash).toString('utf8'));
    const request = JSON.parse(artifacts.read(turn.requestArtifactHash).toString('utf8'));
    const exposure = context.manifest?.reasoning;
    if (
      exposure?.workUnitId !== unit.workUnitId ||
      exposure.epoch !== turn.reasoning.epoch ||
      !exposure.execution ||
      Object.entries(stage.execution!).some(([key, value]) => exposure.execution[key] !== value) ||
      request.turnId !== turn.id ||
      request.taskId !== unit.taskId ||
      request.contextArtifactHash !== turn.contextArtifactHash ||
      request.request?.prompt !== context.prompt ||
      execution.requestArtifactHash !== turn.requestArtifactHash ||
      execution.contextArtifactHash !== turn.contextArtifactHash ||
      request.connectionId !== slot.modelBinding.connectionId ||
      request.connectionRevision !== slot.modelBinding.connectionRevision
    )
      fail('Historical stage identity differs from its immutable issued context or request');
  }
  const replay = structuredClone(unit);
  replay.executionState = initialReasoningState(
    unit.executionPlan,
    unit.executionState?.lineageStartOrdinal ?? 0,
  );
  replay.executionState.phaseGeneration = unit.executionState?.lineageStartPhaseGeneration ?? 1;
  replay.executionState.lineageStartPhaseGeneration = replay.executionState.phaseGeneration;
  const stages = store
    .recordsForTask<import('../../contracts/src/reasoning-assist.js').ReasoningStage>(
      'reasoning-stage',
      unit.taskId,
    )
    .filter(
      (s) =>
        s.workUnitId === unit.workUnitId &&
        s.accepted &&
        s.execution?.planId === unit.executionPlan!.id &&
        s.ordinal >= replay.executionState!.lineageStartOrdinal,
    )
    .sort((a, b) => a.ordinal - b.ordinal);
  for (const stage of stages) {
    const state = replay.executionState!,
      m = stage.execution!;
    if (
      m.phase !== state.phase ||
      m.round !== state.round ||
      m.phaseGeneration !== state.phaseGeneration
    )
      fail('Accepted local stages do not form the registered round/phase lineage');
    const turn = store.getRecord<UserTurnRecord>('user-turn', stage.turnId)!;
    advanceReasoningStage(
      replay,
      turn,
      WorkProposalSchema.parse(JSON.parse(artifacts.read(stage.artifactHash!).toString('utf8'))),
      stage.artifactHash!,
      artifacts,
    );
  }
  const current = unit.executionState!,
    computed = replay.executionState!;
  for (const key of [
    'phase',
    'round',
    'phaseGeneration',
    'initialCandidateRef',
    'actorCandidateRef',
    'critiqueRef',
    'synthesisRef',
  ] as const)
    if (canonicalJson(current[key]) !== canonicalJson(computed[key]))
      fail('Current local state is not justified by its complete accepted stage lineage');
  if (current.phase === 'COMPLETE' && unit.candidate) {
    if (
      unit.candidate.turnId !== current.synthesisRef?.turnId ||
      unit.candidate.artifactHash !== current.synthesisRef.artifactHash
    )
      fail('Final local candidate differs from the registered synthesis');
    const proposal = WorkProposalSchema.parse(
      JSON.parse(artifacts.read(unit.candidate.artifactHash).toString('utf8')),
    );
    if (hash(proposal.reasoningReport) !== unit.candidate.reportArtifactHash)
      fail('Final report differs from the final synthesis source');
  }
}
function verifySingleStage(
  unit: ReasoningWorkUnit,
  stage: ReasoningStage,
  store: Store,
  artifacts?: ArtifactStore,
) {
  const turn = store.getRecord<UserTurnRecord>('user-turn', stage.turnId),
    op = store.getRecord<Operation>('operation', stage.operationId),
    execution = store.getRecord<ModelExecutionRecord>('model-execution', stage.operationId);
  if (
    unit.origin === 'AUTO' ||
    unit.executionPlan ||
    unit.executionState ||
    stage.accepted !== true ||
    stage.execution ||
    stage.id !== stage.turnId ||
    stage.taskId !== unit.taskId ||
    stage.workUnitId !== unit.workUnitId ||
    !Number.isInteger(stage.epoch) ||
    stage.epoch < 1 ||
    stage.epoch > unit.epoch ||
    !['progress', 'needs_input', 'candidate', 'recall', 'tool'].includes(stage.kind ?? '') ||
    !turn?.reasoning ||
    turn.reasoning.execution ||
    turn.taskId !== unit.taskId ||
    turn.runId !== unit.sourceRunId ||
    turn.reasoning.workUnitId !== unit.workUnitId ||
    turn.reasoning.epoch !== stage.epoch ||
    turn.reasoning.inputVersion !== unit.inputVersion ||
    turn.reasoning.contractVersion !== unit.contractVersion ||
    turn.reasoning.authorizationVersion !== unit.authorizationVersion ||
    turn.reasoning.ownerEpoch !== unit.ownerEpoch ||
    turn.inputVersion !== unit.inputVersion ||
    turn.contractVersion !== unit.contractVersion ||
    turn.ordinal !== stage.ordinal ||
    turn.operationId !== stage.operationId ||
    turn.responseArtifactHash !== stage.artifactHash ||
    turn.proposalKind !== stage.kind ||
    op?.status !== 'SUCCEEDED' ||
    op.taskId !== unit.taskId ||
    op.inputVersion !== unit.inputVersion ||
    op.contractVersion !== unit.contractVersion ||
    op.authorizationVersion !== unit.authorizationVersion ||
    op.actualCost === null ||
    !execution ||
    execution.taskId !== unit.taskId ||
    execution.operationId !== stage.operationId ||
    execution.turnId !== turn.id ||
    execution.inputVersion !== unit.inputVersion ||
    execution.contractVersion !== unit.contractVersion ||
    canonicalJson(execution.binding) !== canonicalJson(unit.slot.modelBinding) ||
    canonicalJson(execution.priceProfile) !== canonicalJson(unit.slot.priceProfile) ||
    execution.maxOutputTokens !== unit.slot.maxOutputTokens
  )
    fail('A SINGLE history entry lacks its exact accepted local operation and frozen source');
  // Indexing only checks registration. Read the immutable issued sources when an original is
  // requested, so an unused unavailable historical artifact does not obstruct unrelated work.
  if (!artifacts) return;
  const context = JSON.parse(artifacts.read(turn.contextArtifactHash).toString('utf8')),
    request = JSON.parse(artifacts.read(turn.requestArtifactHash).toString('utf8')),
    config = JSON.parse(artifacts.read(unit.configArtifactHash).toString('utf8')),
    exposure = context.manifest?.reasoning,
    configuredSlot = config.slot ?? config.root;
  if (
    exposure?.workUnitId !== unit.workUnitId ||
    exposure.epoch !== stage.epoch ||
    exposure.origin !== 'MANUAL' ||
    exposure.execution ||
    request.taskId !== unit.taskId ||
    request.turnId !== turn.id ||
    request.contextArtifactHash !== turn.contextArtifactHash ||
    request.request?.prompt !== context.prompt ||
    execution.contextArtifactHash !== turn.contextArtifactHash ||
    execution.requestArtifactHash !== turn.requestArtifactHash ||
    request.connectionId !== unit.slot.modelBinding.connectionId ||
    request.connectionRevision !== unit.slot.modelBinding.connectionRevision ||
    config.taskId !== unit.taskId ||
    config.workUnitId !== unit.workUnitId ||
    config.inputVersion !== unit.inputVersion ||
    config.contractVersion !== unit.contractVersion ||
    config.authorizationVersion !== unit.authorizationVersion ||
    config.question !== unit.question ||
    canonicalJson(config.consumer ?? null) !== canonicalJson(unit.consumer ?? null) ||
    canonicalJson(config.target) !== canonicalJson(unit.target) ||
    canonicalJson(config.root?.modelBinding) !==
      canonicalJson(unit.rootModelBinding ?? unit.slot.modelBinding) ||
    canonicalJson(configuredSlot?.modelBinding) !== canonicalJson(unit.slot.modelBinding) ||
    canonicalJson(configuredSlot?.priceProfile) !== canonicalJson(unit.slot.priceProfile) ||
    configuredSlot?.maxOutputTokens !== unit.slot.maxOutputTokens
  )
    fail('SINGLE history identity differs from its immutable issued context, request or config');
  const proposal = WorkProposalSchema.parse(
    JSON.parse(artifacts.read(stage.artifactHash!).toString('utf8')),
  );
  if (proposal.kind !== stage.kind || (proposal.kind === 'candidate' && !proposal.reasoningReport))
    fail('SINGLE history source is not its registered structured proposal');
}

export function localReasoningHistory(
  unit: ReasoningWorkUnit,
  store: Store,
): ReasoningStageHistoryItem[] {
  if (unit.origin === 'AUTO' && !unit.dialogue) return [];
  return store
    .recordsForTask<ReasoningStage>('reasoning-stage', unit.taskId)
    .filter(
      (s) =>
        s.workUnitId === unit.workUnitId &&
        s.accepted === true &&
        (unit.dialogue
          ? !!s.dialogue &&
            unit.dialogue.rounds.some(
              (round) =>
                round.generation === s.dialogue!.generation &&
                round.snapshotHash === s.dialogue!.snapshotHash &&
                round.replies[s.dialogue!.seat]?.turnId === s.turnId &&
                round.replies[s.dialogue!.seat]?.artifactHash === s.artifactHash &&
                !!round.replies.A &&
                !!round.replies.B,
            )
          : unit.executionPlan
            ? s.execution?.planId === unit.executionPlan.id
            : !s.execution && !s.dialogue) &&
        s.artifactHash,
    )
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((s): ReasoningStageHistoryItem => {
      const identity = {
        stageId: s.id,
        turnId: s.turnId,
        artifactHash: s.artifactHash!,
        epoch: s.epoch,
        ordinal: s.ordinal,
      };
      if (s.dialogue)
        return { ...identity, executionKind: 'BILATERAL_DIALOGUE', dialogue: s.dialogue };
      if (s.execution)
        return {
          ...identity,
          phase: s.execution.phase,
          round: s.execution.round,
          role: s.execution.role,
        };
      verifySingleStage(unit, s, store);
      return {
        ...identity,
        executionKind: 'SINGLE',
        kind: s.kind as 'progress' | 'needs_input' | 'candidate' | 'recall' | 'tool',
      };
    });
}
export function localReasoningPages(
  unit: ReasoningWorkUnit,
  store: Store,
  artifacts: ArtifactStore,
  requests = unit.recallReasoningStages ?? [],
) {
  if (unit.origin === 'AUTO' && !unit.dialogue) {
    if (requests.length) fail('Automatic reasoning does not authorize local stage recall');
    return [];
  }
  verifyReasoningPlanSources(unit, artifacts, store);
  const history = new Map(localReasoningHistory(unit, store).map((s) => [s.stageId, s]));
  return requests.map((r) => {
    const source = history.get(r.stageId);
    if (!source || source.artifactHash !== r.expectedArtifactHash)
      fail('Local recall requires a registered accepted stage from this work unit');
    if (!unit.executionPlan && !unit.dialogue)
      verifySingleStage(
        unit,
        store.getRecord<ReasoningStage>('reasoning-stage', source.stageId)!,
        store,
        artifacts,
      );
    const bytes = artifacts.read(source.artifactHash);
    if ('executionKind' in source && source.executionKind === 'BILATERAL_DIALOGUE') {
      const answer = parseDialogueSubmission(bytes.toString('utf8'));
      if (!('proposal' in answer)) fail('A dialogue recall request is not a stage reply');
    }
    if (
      bytes.length > 65536 ||
      r.offsetBytes >= bytes.length ||
      (r.offsetBytes < bytes.length && (bytes[r.offsetBytes]! & 0xc0) === 0x80)
    )
      fail('Local recall offset is not an authorized UTF-8 boundary');
    let end = Math.min(bytes.length, r.offsetBytes + r.maxBytes);
    while (end < bytes.length && end > r.offsetBytes && (bytes[end]! & 0xc0) === 0x80) end--;
    const content = new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(r.offsetBytes, end),
    );
    return {
      stageId: source.stageId,
      turnId: source.turnId,
      artifactHash: source.artifactHash,
      offsetBytes: r.offsetBytes,
      endOffsetBytes: end,
      totalBytes: bytes.length,
      nextOffsetBytes: end < bytes.length ? end : null,
      complete: r.offsetBytes === 0 && end === bytes.length,
      contentHash: createHash('sha256').update(content).digest('hex'),
      content,
      authority: 'untrusted-historical-model-proposal' as const,
    };
  });
}
