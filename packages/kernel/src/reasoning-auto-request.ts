import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import type {
  ReasoningAutoTrigger,
  ReasoningConsumer,
  ReasoningPolicy,
  ReasoningWorkUnit,
  StartUserReasoningInput,
} from '../../contracts/src/reasoning-assist.js';
import {
  WorkProposalSchema,
  type WorkProposal,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ClusterTurn } from '../../contracts/src/cluster.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import {
  configuredDiscussionLimit,
  ReasoningDiscussionCallLimit,
  ReasoningDiscussionCallsPerRound,
} from '../../contracts/src/reasoning-dialogue.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import { estimateReservation } from '../../providers/src/billing.js';
import type { UserRunRecord } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { ReasoningHost } from './reasoning-state.js';
import { complementaryReasoningSlot } from './reasoning-pool.js';

export const digest = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');
export function rootProposalHash(proposal: WorkProposal, refusedBatch?: string) {
  const { reasoningDisposition: _ignored, ...work } = proposal;
  return digest(refusedBatch ? { work, refusedBatch } : work);
}
const reject = (reason: string) => ({ started: false as const, reason });

const proofFailure = (reason: string) => ({ reason });

function proveAutomaticReasoningSource(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  consumer: ReasoningConsumer,
  turnId: string,
  proposal: WorkProposal,
  policyRevision: number,
): { reason: string } | { responseArtifactHash: string } {
  const taskId = task.id;
  const { scopeId, epoch: scopeEpoch } = consumer;
  const source =
    scopeId === 'root'
      ? store.getRecord<UserTurnRecord>('user-turn', turnId)
      : store.getRecord<ClusterTurn>('cluster-turn', turnId);
  if (
    !source ||
    source.taskId !== taskId ||
    source.status !== 'SETTLED' ||
    !source.responseArtifactHash ||
    source.inputVersion !== task.inputVersion ||
    source.contractVersion !== task.contractVersion ||
    ('scopeId' in source && (source.scopeId !== scopeId || source.scopeEpoch !== scopeEpoch)) ||
    ('reasoning' in source && source.reasoning) ||
    ('reasoningAdvisory' in source && source.reasoningAdvisory)
  )
    return proofFailure('REASONING_SOURCE_INVALID');
  if (proposal.requestReasoning?.dialogue) {
    const context = JSON.parse(artifacts.read(source.contextArtifactHash).toString('utf8')) as {
      prompt?: string;
      packet?: { dialogueRequest?: { consumer: ReasoningConsumer; policyRevision: number } };
    };
    const embedded = context.prompt?.match(/\nBEGIN_TASK_PACKET\n([^\n]+)\nEND_TASK_PACKET/);
    const offer =
      context.packet?.dialogueRequest ??
      (embedded ? JSON.parse(embedded[1]!).dialogueRequest : undefined);
    if (
      !offer ||
      offer.policyRevision !== policyRevision ||
      canonicalJson(offer.consumer) !== canonicalJson(consumer)
    )
      return proofFailure('REASONING_DIALOGUE_REQUEST_NOT_OFFERED');
  }
  const operation = store.getRecord<Operation>('operation', source.operationId);
  const result = store.getRecord<{ billing: { status: string } }>(
    'model-result',
    source.operationId,
  );
  if (
    operation?.status !== 'SUCCEEDED' ||
    operation.actualCost === null ||
    !result ||
    !['KNOWN', 'UNPRICED'].includes(result.billing.status) ||
    operation.authorizationVersion !== task.authorizationVersion ||
    operation.ownerEpoch !== task.ownerEpoch ||
    canonicalJson(JSON.parse(artifacts.read(source.responseArtifactHash).toString('utf8'))) !==
      canonicalJson(proposal)
  )
    return proofFailure('REASONING_SOURCE_INVALID');
  return { responseArtifactHash: source.responseArtifactHash };
}

export interface ReasoningAutoRequestHost extends Pick<
  ReasoningHost,
  | 'task'
  | 'root'
  | 'state'
  | 'view'
  | 'run'
  | 'consumer'
  | 'ownerEpoch'
  | 'poolSlot'
  | 'reasoningPool'
  | 'resourceTask'
  | 'ultra'
  | 'tailCalls'
  | 'tailBudget'
> {
  selected(taskId: string, scopeId?: string): ReasoningWorkUnit | null;
  launch(
    input: StartUserReasoningInput,
    policy: ReasoningPolicy,
    triggerId: string,
    slot?: CollaborationSlot,
    approved?: import('./directed-dialogue-routing.js').ApprovedDialogueIntent,
  ): void;
}

function requestCallAllowance(
  policy: ReasoningPolicy,
  run: UserRunRecord,
  tail: number,
  dialogue: boolean,
) {
  const available = dialogue ? remainingReasoningSteps(run) : run.maxSteps - run.stepsAllocated;
  if (!dialogue) return available >= 3 ? { minimum: 1, maximum: 1 } : null;
  const minimum = ReasoningDiscussionCallsPerRound;
  const maximum = Math.min(
    policy.dialogue?.maxCalls ?? ReasoningDiscussionCallLimit,
    available - tail,
  );
  return available >= minimum + tail && maximum >= minimum ? { minimum, maximum } : null;
}

function requestBudget(
  policy: ReasoningPolicy,
  dialogue: boolean,
  remaining: number,
  workLimit: number,
) {
  if (!dialogue) return policy.maxAutoMicroUsd ?? 0;
  if (policy.dialogue?.maxBudgetMicroUsd !== undefined) return policy.dialogue.maxBudgetMicroUsd;
  return Math.min(remaining, workLimit);
}

interface AutoRequestContext {
  store: Store;
  artifacts: ArtifactStore;
  host: ReasoningAutoRequestHost;
  readPolicy: (taskId: string) => ReasoningPolicy;
  pending: (taskId: string, scopeId: string) => boolean;
}

function directedRequestProblem(
  dialogue: NonNullable<NonNullable<WorkProposal['requestReasoning']>['dialogue']>,
) {
  if (
    !dialogue.intent?.stageGoal ||
    dialogue.intent.purpose !== dialogue.purpose ||
    !dialogue.alternatives
  )
    return 'REASONING_INTENT_REQUIRED';
  // Formatting of a sentence cannot create a second consequence. Preserve case, units and math operators.
  const [left, right] = dialogue.alternatives.map((value) =>
    value
      .normalize('NFC')
      .trim()
      .replace(/\s+/gu, ' ')
      .replace(/[。]+$/u, '')
      .trimEnd(),
  );
  return !left || !right || left === right ? 'REASONING_DECISION_UNCHANGED' : null;
}

function automaticReasoningBudget(
  host: ReasoningAutoRequestHost,
  task: Task,
  policy: ReasoningPolicy,
  consumer: { consumer: ReasoningConsumer; slot: CollaborationSlot },
  workUnitId: string,
  slot: CollaborationSlot,
  dialogue: boolean,
  allowance: { minimum: number; maximum: number },
) {
  const { scopeId } = consumer.consumer;
  const needsRouting = dialogue && scopeId !== 'root';
  const seatReserve = estimateReservation(slot.priceProfile).reserveMicroUsd;
  const routingReserve = needsRouting
    ? estimateReservation(host.root(task.id).priceProfile).reserveMicroUsd
    : 0;
  const available = host.view(task.id).budget.available - host.tailBudget(task);
  const firstRoundBudget = Math.min(available, policy.dialogue?.maxBudgetMicroUsd ?? available);
  const callsPerSeat = allowance.minimum / 2;
  const partner =
    dialogue && host.resourceTask?.(task.id)
      ? complementaryReasoningSlot(
          host,
          task.id,
          scopeId,
          `${workUnitId}:B`,
          slot,
          (firstRoundBudget - routingReserve) / callsPerSeat - seatReserve,
        )
      : null;
  const partnerReserve = partner
    ? estimateReservation(partner.slot.priceProfile).reserveMicroUsd
    : seatReserve;
  const reserve = dialogue
    ? callsPerSeat * (seatReserve + partnerReserve) + routingReserve
    : seatReserve + estimateReservation(consumer.slot.priceProfile).reserveMicroUsd;
  const cap = requestBudget(
    policy,
    dialogue,
    available,
    (allowance.maximum - Number(needsRouting)) * Math.max(seatReserve, partnerReserve) +
      routingReserve,
  );
  if (slot.priceProfile.unit !== task.budgetUnit || cap < reserve || available < reserve)
    return null;
  return { reserve, cap, partnerId: partner?.modelEntryId };
}

export function requestAutoReasoning(
  { store, artifacts, host, readPolicy, pending }: AutoRequestContext,
  taskId: string,
  scopeId: string,
  scopeEpoch: number,
  turnId: string,
  raw: WorkProposal,
): { started: boolean; reason: string; workUnitId?: string } {
  const proposal = WorkProposalSchema.parse(raw),
    request = proposal.requestReasoning;
  if (!request || proposal.kind !== 'request_reasoning')
    return reject('REASONING_REQUEST_REQUIRED');
  const task = host.task(taskId),
    policy = readPolicy(taskId);
  if (policy.mode !== 'AUTO') return reject('REASONING_AUTO_DISABLED');
  if (policy.dialogue && !request.dialogue) return reject('REASONING_DIALOGUE_REQUIRED');
  if (request.dialogue && scopeId === 'root') {
    const problem = directedRequestProblem(request.dialogue);
    if (problem) return reject(problem);
  }
  if (request.dialogue ? !policy.dialogue?.enabled : !host.ultra?.(taskId))
    return reject(request.dialogue ? 'REASONING_DIALOGUE_AUTO_DISABLED' : 'ULTRA_POOL_REQUIRED');
  const scope = host.consumer?.(taskId, scopeId);
  if (
    !scope?.active ||
    scope.consumer.epoch !== scopeEpoch ||
    scope.consumer.premiseVersion !== request.premiseVersion
  )
    return reject('REASONING_CONSUMER_STALE');
  const proof = proveAutomaticReasoningSource(
    store,
    artifacts,
    task,
    scope.consumer,
    turnId,
    proposal,
    policy.revision,
  );
  if ('reason' in proof) return reject(proof.reason);
  const runId = host.state(taskId).runId;
  if (!runId) return reject('EXISTING_RUN_ALLOWANCE_REQUIRED');
  const run = host.run(runId, taskId);
  const evidenceKey = digest({
    taskId,
    consumer: scope.consumer,
    question: request.question,
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    authorizationVersion: task.authorizationVersion,
  });
  const triggerId =
    'auto-trigger-' + digest({ evidenceKey, runId, policyRevision: policy.revision }).slice(0, 48);
  const prior = store.getRecord<ReasoningAutoTrigger>('reasoning-auto-trigger', triggerId);
  if (prior)
    return {
      started: prior.workUnitId !== null,
      reason: prior.reason,
      ...(prior.workUnitId ? { workUnitId: prior.workUnitId } : {}),
    };
  const active = host.selected(taskId, scopeId);
  if (
    (active && !['CANCELLED', 'FAILED', 'STALE'].includes(active.state)) ||
    pending(taskId, scopeId)
  )
    return reject('REASONING_ACTIVE');
  if (store.getRecord('reasoning-auto-run', `${taskId}:${runId}`)) return reject('RUN_AUTO_LIMIT');
  if (store.getRecord('reasoning-auto-evidence', evidenceKey))
    return reject('EVIDENCE_ALREADY_CONSUMED');
  const { count, last } = recentAutomaticActivity(store, taskId);
  if (last && count - last.rootTurnCount < policy.limits.cooldownRootTurns)
    return reject('ROOT_TURN_COOLDOWN');
  const needsRouting = !!request.dialogue && scopeId !== 'root';
  const allowance = requestCallAllowance(policy, run, host.tailCalls(task), !!request.dialogue);
  if (run.state !== 'ACTIVE' || run.runtimeOwnerEpoch !== host.ownerEpoch || !allowance)
    return reject('EXISTING_RUN_ALLOWANCE_REQUIRED');
  const { minimum: minimumCalls, maximum: maxCalls } = allowance;
  if (
    needsRouting &&
    (maxCalls < minimumCalls + 1 ||
      remainingReasoningSteps(run) < minimumCalls + 1 + host.tailCalls(task))
  )
    return reject('EXISTING_RUN_ALLOWANCE_REQUIRED');
  const workUnitId = 'auto-unit-' + digest({ taskId, runId, evidenceKey }).slice(0, 48);
  let slot: CollaborationSlot | null | undefined;
  try {
    slot =
      request.dialogue && !host.resourceTask?.(taskId) && !request.modelId
        ? scope.slot
        : host.poolSlot?.(taskId, scopeId, workUnitId, request.modelId);
  } catch (error) {
    if (
      error instanceof HoraeError &&
      [
        'LOCKED_MODEL_UNAVAILABLE',
        'ROLE_POOL_UNAVAILABLE',
        'RESOURCE_REVOKED',
        'MODEL_ACCOUNT_BUSY',
      ].includes(error.code)
    )
      return reject(error.code);
    throw error;
  }
  if (!slot) return reject('REASONING_POOL_EMPTY');
  const budget = automaticReasoningBudget(
    host,
    task,
    policy,
    scope,
    workUnitId,
    slot,
    !!request.dialogue,
    allowance,
  );
  if (!budget) return reject('AUTO_BUDGET_PROTECTED');
  const body = {
    id: triggerId,
    taskId,
    consumer: scope.consumer,
    policyRevision: policy.revision,
    runId,
    evidenceKey,
    normalizedProposalHash: rootProposalHash(proposal),
    sourceTurnIds: [turnId],
    sourceArtifactHashes: [proof.responseArtifactHash],
    evidenceFingerprint: scope.consumer.premiseVersion,
    rootTurnCount: count,
    status: 'STARTED' as const,
    reason: 'SCOPED_MODEL_REQUEST',
    workUnitId,
  };
  return launchAutomaticReasoningRequest(store, artifacts, host, {
    body,
    ...budget,
    policy,
    request,
    maxCalls,
    slot,
    task,
  });
}

function launchAutomaticReasoningRequest(
  store: Store,
  artifacts: ArtifactStore,
  host: ReasoningAutoRequestHost,
  {
    body,
    cap,
    policy,
    request,
    reserve,
    maxCalls,
    slot,
    partnerId,
    task,
  }: {
    body: Omit<ReasoningAutoTrigger, 'createdSequence' | 'artifactHash'> & {
      consumer: ReasoningConsumer;
      workUnitId: string;
    };
    cap: number;
    policy: ReasoningPolicy;
    request: NonNullable<WorkProposal['requestReasoning']>;
    reserve: number;
    maxCalls: number;
    slot: CollaborationSlot;
    partnerId: string | undefined;
    task: Task;
  },
) {
  const { id: triggerId, taskId, runId, evidenceKey, workUnitId } = body;
  const launch = () =>
    host.launch(
      {
        taskId,
        workUnitId,
        expectedRevision: task.revision,
        expectedRunId: runId,
        expectedOwnerEpoch: task.ownerEpoch,
        consumer: body.consumer,
        question: request.question,
        target: { kind: 'ROOT' },
        maxCalls,
        budgetMicroUsd: request.dialogue ? cap : reserve,
        ...(request.dialogue
          ? {
              execution: {
                kind: 'BILATERAL_DIALOGUE' as const,
                ...(partnerId ? { b: { modelEntryId: partnerId } } : {}),
                purpose: request.dialogue.purpose,
                reason: request.reason,
                dependsOnResult: request.dialogue.dependsOnResult ?? true,
                maxDiscussionRounds: configuredDiscussionLimit(policy.dialogue),
              },
            }
          : {}),
      },
      policy,
      triggerId,
      slot,
      ...(request.dialogue?.intent && body.consumer.scopeId === 'root'
        ? ([
            {
              intent: request.dialogue.intent,
              turnId: body.sourceTurnIds[0]!,
              artifactHash: body.sourceArtifactHashes[0]!,
            },
          ] as const)
        : []),
    );
  if (request.dialogue) {
    try {
      store.transaction(launch);
    } catch (error) {
      if (error instanceof HoraeError) return reject(error.code);
      throw error;
    }
  }
  const trigger: ReasoningAutoTrigger = {
    ...body,
    createdSequence: store.appendEvent({
      taskId,
      type: 'ReasoningAutoTriggerRecorded',
      payload: { triggerId, evidenceKey, status: body.status, reason: body.reason },
    }),
    artifactHash: artifacts.put(
      canonicalJson({ version: 2, kind: 'scoped-reasoning-request', ...body }),
    ).hash,
  };
  store.putRecord('reasoning-auto-trigger', triggerId, trigger);
  store.putRecord('reasoning-auto-run', `${taskId}:${runId}`, { triggerId, evidenceKey });
  store.putRecord('reasoning-auto-evidence', evidenceKey, { taskId, triggerId, runId });
  if (!request.dialogue) launch();
  return { started: true, reason: body.reason, workUnitId };
}

function recentAutomaticActivity(store: Store, taskId: string) {
  const allTurns = [
    ...store.recordsForTask<UserTurnRecord>('user-turn', taskId),
    ...store.recordsForTask<ClusterTurn>('cluster-turn', taskId),
  ].filter((t) => t.status === 'SETTLED' && !('reasoning' in t && t.reasoning));
  const count = allTurns.length;
  const last = store
    .recordsForTask<ReasoningAutoTrigger>('reasoning-auto-trigger', taskId)
    .filter((t) => t.workUnitId !== null)
    .sort((a, b) => a.rootTurnCount - b.rootTurnCount)
    .at(-1);
  return { count, last };
}
