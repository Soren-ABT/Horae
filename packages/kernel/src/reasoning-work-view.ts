import { localReasoningHistory, localReasoningPages } from './reasoning-stages.js';
import { reasoningHistoryReads } from './reasoning-history-window.js';
import { canonicalJson, HoraeError, type Operation, type Task } from '../../contracts/src/index.js';
import {
  GetUserReasoningInputSchema,
  type ReasoningWorkUnit,
  type UserReasoningView,
  type ReasoningStage,
  type ReasoningResultHandoff,
  type ReasoningConsumerAdoption,
} from '../../contracts/src/reasoning-assist.js';
import { reasoningTurns } from '../../storage/src/reasoning-turns.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import {
  DirectedDialogueVersion,
  ReasoningDiscussionCallsPerRound,
} from '../../contracts/src/reasoning-dialogue.js';
import { estimateReservation } from '../../providers/src/billing.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ReasoningHost } from './reasoning-state.js';
import type { ReasoningAutoAuthority } from './reasoning-auto.js';
import { deliveredRootAnswer } from './reasoning-public-answer.js';

interface ReasoningViewSource {
  unit(taskId: string, id: string): ReasoningWorkUnit;
  ops(unit: ReasoningWorkUnit): Operation[];
  fresh(unit: ReasoningWorkUnit, task: Task): boolean;
  reportContinues(unit: ReasoningWorkUnit, task: Task): boolean;
  auto: ReasoningAutoAuthority;
}
const closed = (u: ReasoningWorkUnit) => ['CANCELLED', 'FAILED', 'STALE'].includes(u.state);

export function effectiveReasoningState(
  state: ReasoningWorkUnit['state'],
  fresh: boolean,
  continues: () => boolean,
) {
  return fresh || ['CANCELLED', 'FAILED', 'STALE'].includes(state) || continues() ? state : 'STALE';
}

export function effectiveReasoningUnit(
  unit: ReasoningWorkUnit,
  fresh: boolean,
  continues: () => boolean,
): ReasoningWorkUnit {
  const state = effectiveReasoningState(unit.state, fresh, continues);
  return state === unit.state ? unit : { ...unit, state, reason: 'SOURCE_CHANGED' };
}

export function discussionRestartAllowed(
  unit: ReasoningWorkUnit,
  task: Task,
  host: ReasoningHost,
  usage: UserReasoningView['usage'],
) {
  const discussion = unit.dialogue?.discussion;
  if (!discussion) return true;
  const run = host.run(unit.sourceRunId, unit.taskId);
  const completed = (discussion.completedBeforeSupplement ?? 0) + discussion.results.length;
  if (discussion.maximumRounds !== undefined && completed >= discussion.maximumRounds) return false;
  const seatCalls =
    Math.max(1, (discussion.minimumRounds ?? 1) - completed) * ReasoningDiscussionCallsPerRound;
  const route = !!unit.dialogue?.directed;
  const calls = seatCalls + Number(route);
  const reserve =
    (route ? estimateReservation(host.root(task.id).priceProfile).reserveMicroUsd : 0) +
    (seatCalls / 2) *
      Object.values(unit.dialogue!.slots).reduce(
        (total, slot) => total + estimateReservation(slot.priceProfile).reserveMicroUsd,
        0,
      );
  return (
    (unit.userMessages?.length ?? 0) < 16 &&
    run.state === 'ACTIVE' &&
    run.runtimeOwnerEpoch === host.ownerEpoch &&
    unit.maxCalls - unit.callsAllocated >= calls &&
    remainingReasoningSteps(run) >=
      calls +
        (run.reasoningOnlyWorkUnitId && !unit.dialogue?.directed ? 0 : host.tailCalls(task)) &&
    host.view(task.id).budget.available >=
      reserve +
        (run.reasoningOnlyWorkUnitId && !unit.dialogue?.directed ? 0 : host.tailBudget(task)) &&
    unit.budgetMicroUsd - usage.spent - usage.reserved - usage.unknown >= reserve
  );
}

export function reasoningWorkView(
  raw: unknown,
  store: Store,
  artifacts: Pick<ArtifactStore, 'has'>,
  host: ReasoningHost,
  source: ReasoningViewSource,
): UserReasoningView {
  const i = GetUserReasoningInputSchema.parse(raw),
    u = source.unit(i.taskId, i.workUnitId),
    t = host.task(i.taskId);
  const ops = [...source.ops(u), ...source.auto.operations(u)],
    usage = { spent: 0, reserved: 0, unknown: 0 };
  for (const o of ops) {
    usage.spent += o.actualCost ?? 0;
    if (['ADMITTED', 'DISPATCHED'].includes(o.status)) usage.reserved += o.reserve;
    if (o.status === 'UNKNOWN') usage.unknown += o.reserve;
  }
  const sourceFresh = source.fresh(u, t);
  const current = sourceFresh && !['ACCEPTED', 'CANCELLED'].includes(t.status),
    run = host.run(u.sourceRunId, u.taskId);
  const handoffs = store
    .recordsForTask<ReasoningResultHandoff>('reasoning-handoff', t.id)
    .filter((h) => h.workUnitId === u.workUnitId)
    .sort((a, b) => a.createdSequence - b.createdSequence)
    .map((h) => ({
      ...h,
      freshness:
        sourceFresh &&
        h.producerEpoch === u.epoch &&
        h.candidateTurnId === u.candidate?.turnId &&
        h.candidateArtifactHash === u.candidate?.artifactHash
          ? h.freshness
          : ('STALE' as const),
    }));
  const freshnessByHandoff = new Map(handoffs.map((h) => [h.id, h.freshness]));
  const adoptions = handoffs.length
    ? store.recordsForTask<ReasoningConsumerAdoption>('reasoning-adoption', t.id)
    : [];
  const active = ops.filter((o) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status));
  const activeIds = new Set(active.map((op) => op.id));
  const activeEpochs = new Map<string, number>();
  if (activeIds.size) {
    for (const turn of reasoningTurns(store, t.id, u.workUnitId, u.autoTriggerId)) {
      const epoch = turn.reasoning?.epoch ?? turn.reasoningAdvisory?.workUnitEpoch;
      if (
        epoch !== undefined &&
        activeIds.has(turn.operationId) &&
        !activeEpochs.has(turn.operationId)
      )
        activeEpochs.set(turn.operationId, epoch);
    }
  }
  const consumed = !!store.getRecord('reasoning-consumed', u.workUnitId);
  const acceptingInput =
    (u.state === 'PAUSED' ||
      (u.state === 'WAITING' && u.waitReason === 'INPUT') ||
      (!!u.dialogue && ['QUEUED', 'ACTIVE'].includes(u.state))) &&
    current &&
    (u.userMessages?.length ?? 0) < 16 &&
    run.state === 'ACTIVE' &&
    run.runtimeOwnerEpoch === host.ownerEpoch;
  const canRestart = acceptingInput && discussionRestartAllowed(u, t, host, usage);
  const deliveredAnswer = deliveredRootAnswer(u, store, artifacts);
  return {
    ...(deliveredAnswer && { deliveredAnswer }),
    autoAdvisory: u.autoTriggerId
      ? (source.auto.advisories(t.id).find((a) => a.triggerId === u.autoTriggerId) ?? null)
      : null,
    unit: effectiveReasoningUnit(u, sourceFresh, () => source.reportContinues(u, t)),
    view: host.view(t.id),
    run,
    stages: store
      .recordsForTask<ReasoningStage>('reasoning-stage', t.id)
      .filter((s) => s.workUnitId === u.workUnitId)
      .sort((a, b) => a.ordinal - b.ordinal)
      .slice(-32),
    handoffs,
    adoptions: adoptions
      .filter((a) => freshnessByHandoff.has(a.handoffId))
      .sort((a, b) => a.createdSequence - b.createdSequence)
      .map((a) => ({
        ...a,
        freshness:
          sourceFresh && freshnessByHandoff.get(a.handoffId) === 'CURRENT'
            ? a.freshness
            : ('STALE' as const),
      })),
    usage,
    activeOperations: active.flatMap((o) => {
      const epoch = activeEpochs.get(o.id);
      if (epoch === undefined) return [];
      return [
        {
          operationId: o.id,
          runId: u.sourceRunId,
          workUnitId: u.workUnitId,
          epoch,
          status: o.status,
        },
      ];
    }),
    allowedActions: {
      adopt:
        current &&
        !consumed &&
        handoffs.some((h) => h.freshness === 'CURRENT') &&
        u.origin !== 'AUTO',
      answer:
        (u.dialogue || u.origin !== 'AUTO') &&
        acceptingInput &&
        (u.dialogue?.version === DirectedDialogueVersion ||
          (remainingReasoningSteps(run) > 0 && u.callsAllocated < u.maxCalls && canRestart)) &&
        (!!u.dialogue ||
          !ops.some((o) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status))),
      ...(acceptingInput && u.dialogue?.version === DirectedDialogueVersion
        ? ({ answerDelivery: canRestart ? 'DISCUSSION' : 'CONSUMER_UNREVIEWED' } as const)
        : {}),
      pause: current && !consumed && ['QUEUED', 'ACTIVE'].includes(u.state),
      resume:
        current &&
        ['PAUSED', 'WAITING'].includes(u.state) &&
        run.state === 'ACTIVE' &&
        remainingReasoningSteps(run) > 0 &&
        u.callsAllocated < u.maxCalls,
      cancel: !closed(u) && t.status !== 'ACCEPTED' && !consumed,
      handoff:
        !u.dialogue &&
        u.origin !== 'AUTO' &&
        !consumed &&
        current &&
        u.state === 'RETURNED' &&
        !!u.candidate,
    },
  };
}

export function reasoningWorkContext(u: ReasoningWorkUnit, store: Store, artifacts: ArtifactStore) {
  const config = JSON.parse(artifacts.read(u.configArtifactHash).toString('utf8'));
  if (config.singlePass !== u.singlePass)
    throw new HoraeError('REASONING_CONFIG_CONFLICT', 'The report delivery mode changed');
  if (
    canonicalJson(config.consumer ?? null) !== canonicalJson(u.consumer ?? null) ||
    canonicalJson(config.slot ?? config.root) !== canonicalJson(u.slot)
  ) {
    const legacy =
      !config.slot &&
      !u.consumer &&
      canonicalJson({
        modelBinding: config.root?.modelBinding,
        priceProfile: config.root?.priceProfile,
        maxOutputTokens: config.root?.maxOutputTokens,
      }) === canonicalJson(u.slot);
    if (!legacy)
      throw new HoraeError(
        'REASONING_CONFIG_CONFLICT',
        'The local executor or consumer differs from its immutable config',
      );
  }
  for (const c of u.checks) {
    const { artifactHash, ...expected } = c;
    const actual = JSON.parse(artifacts.read(artifactHash).toString('utf8'));
    if (canonicalJson(actual) !== canonicalJson(expected))
      throw new HoraeError(
        'REASONING_CHECK_CONFLICT',
        'Check metadata differs from its immutable receipt',
      );
  }
  for (const message of u.userMessages ?? []) {
    if (artifacts.read(message.artifactHash).toString('utf8') !== message.text)
      throw new HoraeError(
        'REASONING_INPUT_CONFLICT',
        'Local answer metadata differs from its source artifact',
      );
  }
  const { stages, ...inputReads } = reasoningHistoryReads(u, artifacts);
  return {
    ...(u.origin !== 'AUTO'
      ? {
          ...inputReads,
          localStageHistory: localReasoningHistory(u, store),
          localStageRecallPages: localReasoningPages(u, store, artifacts, stages),
        }
      : {}),
    taskId: u.taskId,
    origin: u.origin ?? 'MANUAL',
    ...(u.singlePass ? { singlePass: true as const } : {}),
    ...(u.consumer ? { consumer: u.consumer } : {}),
    workUnitId: u.workUnitId,
    epoch: u.epoch,
    question: u.question,
    target: u.target,
    targetContent: config.targetContent,
    inputVersion: u.inputVersion,
    contractVersion: u.contractVersion,
    authorizationVersion: u.authorizationVersion,
    frontier: u.frontier,
    candidate: u.candidate
      ? {
          turnId: u.candidate.turnId,
          artifactHash: u.candidate.artifactHash,
          content: artifacts.read(u.candidate.artifactHash).toString('utf8'),
        }
      : null,
    checks: u.checks,
    userMessages: (u.userMessages ?? []).map(({ id, artifactHash, text }) => ({
      id,
      artifactHash,
      text,
    })),
    sourceRunId: u.sourceRunId,
    readOnly: true as const,
  };
}

export function reasoningWorkArtifactReferenced(store: Store, hashValue: string) {
  return (
    store
      .listRecords<ReasoningWorkUnit>('reasoning-work-unit')
      .some(
        (u) =>
          u.configArtifactHash === hashValue ||
          u.executionPlan?.configArtifactHash === hashValue ||
          u.candidate?.reportArtifactHash === hashValue ||
          u.userMessages?.some((m) => m.artifactHash === hashValue) ||
          u.checks.some((c) => c.artifactHash === hashValue),
      ) ||
    store
      .listRecords<ReasoningResultHandoff>('reasoning-handoff')
      .some((h) =>
        [h.artifactHash, h.reportArtifactHash, h.candidateArtifactHash].includes(hashValue),
      ) ||
    store
      .listRecords<{ taskId: string; workUnitId: string; artifactHash: string }>('reasoning-check')
      .some(
        (c) =>
          c.artifactHash === hashValue &&
          !!store.getRecord('user-root', c.taskId) &&
          !!store.getRecord('reasoning-work-unit', c.workUnitId),
      ) ||
    store
      .listRecords<ReasoningConsumerAdoption>('reasoning-adoption')
      .some((a) => a.artifactHash === hashValue)
  );
}

export function currentReasoningAdoptions(store: Store, task: Task) {
  return store
    .recordsForTask<ReasoningConsumerAdoption>('reasoning-adoption', task.id)
    .filter(
      (adoption) =>
        adoption.inputVersion === task.inputVersion &&
        adoption.contractVersion === task.contractVersion &&
        adoption.authorizationVersion === task.authorizationVersion,
    );
}

export function reasoningHandoffsContext(
  store: Store,
  artifacts: ArtifactStore,
  source: Pick<ReasoningViewSource, 'unit' | 'fresh'>,
  task: Task,
  scopeId: string,
) {
  const latest = new Map<string, ReasoningConsumerAdoption>();
  const currentRun = store.getRecord<{ runId?: string }>('user-state', task.id)?.runId;
  for (const a of currentReasoningAdoptions(store, task).sort(
    (a, b) => a.createdSequence - b.createdSequence,
  ))
    latest.set(a.handoffId, a);
  return [...latest.values()].flatMap((a) => {
    const h = store.getRecord<ReasoningResultHandoff>('reasoning-handoff', a.handoffId);
    if (!h || h.consumerScopeId !== scopeId) return [];
    const u = source.unit(task.id, h.workUnitId);
    if (u.singlePass && currentRun !== u.sourceRunId) return [];
    if (
      !source.fresh(u, task) ||
      closed(u) ||
      h.producerEpoch !== u.epoch ||
      h.candidateTurnId !== u.candidate?.turnId ||
      h.candidateArtifactHash !== u.candidate?.artifactHash
    )
      return [];
    artifacts.read(h.artifactHash);
    artifacts.read(a.artifactHash);
    return [
      {
        handoffId: h.id,
        workUnitId: u.workUnitId,
        ...(u.singlePass ? { singlePassQuestion: u.question } : {}),
        reportArtifactHash: h.reportArtifactHash,
        reportContent: artifacts.read(h.reportArtifactHash).toString('utf8'),
        adoptionId: a.id,
        adoptionArtifactHash: a.artifactHash,
        reason: a.reason,
        decision: a.decision,
        inputVersion: a.inputVersion,
        contractVersion: a.contractVersion,
        authorizationVersion: a.authorizationVersion,
      },
    ];
  });
}
