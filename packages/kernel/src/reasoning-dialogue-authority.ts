import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import type {
  ReasoningStage,
  ReasoningWorkUnit,
  StartUserReasoningInput,
} from '../../contracts/src/reasoning-assist.js';
import type { UserRunRecord, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import type { NetSearchInput } from '../../contracts/src/net.js';
import { estimateReservation } from '../../providers/src/billing.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ReasoningHost } from './reasoning-state.js';
import { complementaryReasoningSlot } from './reasoning-pool.js';
import type { ReasoningAutoAuthority } from './reasoning-auto.js';
import { ReasoningDialogueReports } from './reasoning-dialogue-reports.js';
import { yieldReasoningSeat } from './user-turn-yield.js';
import { dialogueGrantChecker, readIssuedDialogueContext } from './reasoning-dialogue-grants.js';
import { contextParts } from './context-candidates.js';
import { ReasoningDialoguePackets } from './reasoning-dialogue-packets.js';
import {
  limitUnreadSupplements,
  recordSupplementExposure,
  unreviewedInputReport,
  validateSupplementReply,
} from './directed-dialogue-supplements.js';
import { recordDeliveredReadings } from './directed-dialogue-readings.js';
import { recordDialogueRetry, seatCorrection } from './directed-dialogue-retry.js';
import { registerDiscussionRead } from './directed-dialogue-read-request.js';
import { recordStageExposure } from './directed-dialogue-stage.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import {
  acceptRouting,
  directedPosition,
  directedPredecessor,
  type ApprovedDialogueIntent,
} from './directed-dialogue-routing.js';
import type { ModelResultFacts } from './user-result-types.js';
import { DialogueSearchSchema } from './reasoning-dialogue-search.js';
import {
  DialogueAnswerSchema,
  DialogueRecallSchema,
  DialogueRoutingQuestionSchema,
  DiscussionReadSchema,
  DirectedDialogueVersion,
  ReasoningDiscussionDefaultRounds,
  ReasoningDialogueMinimumCalls,
  ReasoningDiscussionCallsPerRound,
  type BilateralDialogueMarker,
  type DialogueRecall,
} from '../../contracts/src/reasoning-dialogue.js';
import {
  acceptDialogueReply,
  advanceDialogue,
  createBilateralDialogueState,
  dialogueRound,
  parseDialogueJson,
} from './reasoning-dialogue.js';
import {
  readDialogueHistory,
  type DialogueHistoryProjection,
} from './reasoning-dialogue-context.js';
import {
  pendingDialogueVerification,
  validateDialogueVerification,
} from './reasoning-dialogue-verification.js';

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
const closed = (u: ReasoningWorkUnit) => ['CANCELLED', 'FAILED', 'STALE'].includes(u.state);
export function dialogueCost(slots: CollaborationSlot[]) {
  return slots.reduce(
    (sum, slot) => sum + estimateReservation(slot.priceProfile).reserveMicroUsd,
    0,
  );
}

type DialogueStart = Extract<StartUserReasoningInput['execution'], { kind: 'BILATERAL_DIALOGUE' }>;

interface DialogueLifecycle {
  unit(taskId: string, workUnitId: string): ReasoningWorkUnit;
  fresh(unit: ReasoningWorkUnit, task: Task): boolean;
  put(unit: ReasoningWorkUnit): void;
  clear(unit: ReasoningWorkUnit): void;
  finish(unit: ReasoningWorkUnit, reason: string): void;
  auto(): ReasoningAutoAuthority;
  futureReservation(taskId: string): number;
  remainingBudget(unit: ReasoningWorkUnit): number;
  canRestart(unit: ReasoningWorkUnit, task: Task): boolean;
}

export class ReasoningDialogueAuthority {
  readonly reports: ReasoningDialogueReports;
  private readonly packets: ReasoningDialoguePackets;

  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: ReasoningHost,
    private lifecycle: DialogueLifecycle,
  ) {
    this.packets = new ReasoningDialoguePackets(store, artifacts, host, {
      put: (unit) => lifecycle.put(unit),
      canReadMore: (task, unit, seat) => !this.stageReadLimit(task, unit, seat),
    });
    this.reports = new ReasoningDialogueReports(store, artifacts, host, {
      fresh: (unit, task) => lifecycle.fresh(unit, task),
      assertCurrent: (task, unit) => this.assertSourcesCurrent(task, unit),
    });
  }
  prepare(
    t: Task,
    i: StartUserReasoningInput,
    bilateral: DialogueStart,
    slot: CollaborationSlot,
    run: UserRunRecord,
    freeze: (model: unknown) => CollaborationSlot,
    automaticSlot?: CollaborationSlot,
    approved?: ApprovedDialogueIntent,
  ) {
    const resourceTask = this.host.resourceTask?.(t.id);
    if (bilateral.verification)
      fail('REASONING_DIALOGUE_INVALID', 'A discussion uses exactly two seats');
    const resolveSeat = (selection: unknown, seat: 'A' | 'B') => {
      if (automaticSlot && !selection) return automaticSlot;
      if (selection && !resourceTask) return freeze(selection);
      if (!resourceTask) return slot;
      if (selection && !(typeof selection === 'object' && 'modelEntryId' in selection))
        fail('REASONING_POOL_REQUIRED', 'Bilateral seats must use the task reasoning pool');
      const modelId = selection
        ? String((selection as { modelEntryId: string }).modelEntryId)
        : undefined;
      const selected = this.host.poolSlot?.(
        t.id,
        i.consumer?.scopeId ?? 'root',
        `${i.workUnitId}:${seat}`,
        modelId,
      );
      if (!selected) fail('REASONING_POOL_EMPTY', `No authorized reasoning model for seat ${seat}`);
      return selected;
    };
    const selectedB = bilateral.b ? resolveSeat(bilateral.b, 'B') : null;
    const pairingBudget =
      Math.min(
        i.budgetMicroUsd ?? Infinity,
        this.host.view(t.id).budget.available -
          this.lifecycle.futureReservation(t.id) -
          this.host.tailBudget(t),
      ) - (approved ? 0 : dialogueCost([this.host.root(t.id)]));
    const complement = (other: CollaborationSlot, seat: 'A' | 'B') =>
      complementaryReasoningSlot(
        this.host,
        t.id,
        i.consumer?.scopeId ?? 'root',
        `${i.workUnitId}:${seat}`,
        other,
        pairingBudget / (ReasoningDiscussionCallsPerRound / 2) - dialogueCost([other]),
      )?.slot ?? other;
    const A =
      selectedB && !bilateral.a && !automaticSlot && resourceTask
        ? complement(selectedB, 'A')
        : resolveSeat(bilateral.a, 'A');
    const B =
      selectedB ??
      (resourceTask && !automaticSlot ? complement(A, 'B') : resolveSeat(undefined, 'B'));
    const dialogue = createBilateralDialogueState(
      {
        purpose: approved?.intent.purpose ?? bilateral.purpose ?? 'DIAGNOSE',
        dependsOnResult: bilateral.dependsOnResult,
        maxDiscussionRounds: bilateral.maxDiscussionRounds ?? ReasoningDiscussionDefaultRounds,
      },
      { A, B },
    );

    dialogue.version = DirectedDialogueVersion;
    dialogue.directed = {
      topicVersion: 1,
      optionComparison: 'SHARED_CASE',
      inputStart: 0,
      invalidated: [],
      decisions: [],
      ...(approved ? { intent: approved.intent } : { routing: { message: i.question } }),
    };
    if (approved)
      dialogue.directed.decisions.push({
        turnId: approved.turnId,
        artifactHash: approved.artifactHash,
        result: { intent: approved.intent, relation: 'START', affected: [] },
      });
    dialogue.rounds[0]!.independent = approved?.intent.purpose === 'EXPLORE';
    const seats = [dialogue.slots.A, dialogue.slots.B];
    const dialogueCalls = ReasoningDiscussionCallsPerRound;
    const minimumCalls = dialogueCalls + Number(!approved);
    const reserve =
      (dialogueCalls / 2) * dialogueCost(seats) +
      (approved ? 0 : dialogueCost([this.host.root(t.id)]));
    if (seats.some((seat) => seat.priceProfile.unit !== t.budgetUnit))
      fail('BUDGET_UNIT_MISMATCH', 'Both seats must use the task accounting unit');
    if (
      i.maxCalls < minimumCalls ||
      reserve > (i.budgetMicroUsd ?? this.host.view(t.id).budget.available) ||
      this.host.view(t.id).budget.available <
        reserve + this.lifecycle.futureReservation(t.id) + this.host.tailBudget(t) ||
      remainingReasoningSteps(run) < minimumCalls + this.host.tailCalls(t)
    )
      fail(
        'REASONING_BUDGET_OR_STEPS_PROTECTED',
        'The routing call, first complete round and the final answer must fit before dispatch',
      );
    dialogue.admissionHistoryHash = this.freezeDialogueHistory(t, i.consumer?.scopeId);
    return dialogue;
  }
  dialogueSlots(u: ReasoningWorkUnit) {
    const dialogue = u.dialogue!;
    if (closed(u) || u.state === 'RETURNED') return [];
    const verification = pendingDialogueVerification(dialogue);
    if (dialogue.outcome) return verification ? [verification.slot] : [];
    const round = dialogueRound(dialogue);
    const slots = (['A', 'B'] as const)
      .filter((seat) => !round.replies[seat])
      .map((seat) => dialogue.slots[seat]);
    const pairCount = dialogue.discussion
      ? Math.max(
          (dialogue.discussion.minimumRounds ?? 1) -
            (dialogue.discussion.completedBeforeSupplement ?? 0),
          dialogue.discussion.results.length + 1,
        ) * 2
      : ReasoningDialogueMinimumCalls / 2;
    for (let i = dialogue.round + 1; i < pairCount; i++)
      slots.push(dialogue.slots.A, dialogue.slots.B);
    if (dialogue.directed?.routing) slots.unshift(this.host.root(u.taskId));
    if (dialogue.verification) slots.push(dialogue.verification.slot);
    return slots;
  }
  freezeDialogueHistory(task: Task, scopeId?: string) {
    return this.packets.freezeDialogueHistory(task, scopeId);
  }

  dialogueMarkerCurrent(u: ReasoningWorkUnit, marker: BilateralDialogueMarker) {
    const state = u.dialogue;
    if (!state) return false;
    if (
      state.directed &&
      (marker.topicVersion !== state.directed.topicVersion ||
        !!marker.routing !== !!state.directed.routing)
    )
      return false;
    if (marker.verification)
      return (
        !!pendingDialogueVerification(state) &&
        marker.version === state.version &&
        marker.generation === state.generation &&
        marker.round === state.round &&
        marker.phase === state.phase &&
        marker.seat === 'A' &&
        marker.snapshotHash === state.admissionHistoryHash
      );
    if (state.outcome) return false;
    const round = dialogueRound(state);
    return (
      marker.version === state.version &&
      marker.generation === round.generation &&
      marker.round === round.round &&
      marker.phase === round.phase &&
      marker.snapshotHash === round.snapshotHash &&
      !round.replies[marker.seat] &&
      (!state.directed ||
        (marker.position === directedPosition(state, marker.seat) &&
          marker.predecessor === directedPredecessor(state, marker.seat) &&
          (marker.seat === 'A' || (!marker.routing && (round.independent || !!round.replies.A)))))
    );
  }

  dialogueContext(task: Task, unit: ReasoningWorkUnit, issuedSeat?: 'A' | 'B') {
    return this.packets.dialogueContext(task, unit, issuedSeat);
  }

  assertSourcesCurrent(task: Task, unit: ReasoningWorkUnit) {
    this.packets.assertSourcesCurrent(task, unit);
  }
  canReleaseIssuedSeat(task: Task, unit: ReasoningWorkUnit, turn: UserTurnRecord) {
    try {
      dialogueGrantChecker(this.store, this.artifacts, task, this.host.toolDisclosable).checkIssued(
        turn,
      );
      return true;
    } catch (error) {
      if (!(error instanceof HoraeError && error.code === 'REASONING_SOURCE_REVOKED')) throw error;
      if (yieldReasoningSeat(this.store, unit, turn)) {
        unit.revision++;
        this.lifecycle.put(unit);
      }
      return false;
    }
  }

  stopDialogue(task: Task, u: ReasoningWorkUnit, reason: string, missingInput?: string) {
    u.state = 'FAILED';
    u.waitReason = null;
    u.reason = reason;
    u.revision++;
    u.dialogue!.outcome = { kind: 'STOPPED', reason, ...(missingInput ? { missingInput } : {}) };
    this.lifecycle.auto().dialogueTransition(u, 'FAILED', reason);
    this.lifecycle.put(u);
    this.lifecycle.clear(u);
    this.lifecycle.finish(u, reason);
    const run = this.host.run(u.sourceRunId, u.taskId);
    if (
      u.dialogue!.dependsOnResult &&
      (!u.consumer || u.consumer.scopeId === 'root') &&
      run.state === 'ACTIVE'
    ) {
      run.state = 'STOPPED';
      run.reason = reason;
      this.store.putRecord('user-run', run.id, run);
      task.status = 'READY';
      task.stopReason = reason;
    }
    this.host.save(task, 'ReasoningDialogueUpdated', {
      workUnitId: u.workUnitId,
      state: u.state,
      reason: u.reason,
    });
  }

  observeDialogue(
    task: Task,
    turn: UserTurnRecord,
    facts: ModelResultFacts,
    queueSearch?: (input: NetSearchInput) => boolean,
  ) {
    const frame = turn.reasoning!;
    const marker = frame.dialogue!;
    const u = this.lifecycle.unit(task.id, frame.workUnitId);
    const rawHash = facts.candidateArtifactHash ?? facts.responseArtifactHash ?? null;
    const stage: ReasoningStage = {
      id: turn.id,
      turnId: turn.id,
      taskId: task.id,
      workUnitId: u.workUnitId,
      ordinal: turn.ordinal,
      epoch: frame.epoch,
      operationId: turn.operationId,
      artifactHash: rawHash,
      kind: null,
      dialogue: marker,
    };
    this.store.putRecord('reasoning-stage', stage.id, stage);
    if (
      u.epoch !== frame.epoch ||
      u.state !== 'ACTIVE' ||
      !this.lifecycle.fresh(u, task) ||
      !this.dialogueMarkerCurrent(u, marker)
    )
      return;
    const op = this.store.getRecord<Operation>('operation', turn.operationId)!;
    if (
      op.status === 'UNKNOWN' ||
      op.actualCost === null ||
      !['KNOWN', 'UNPRICED'].includes(facts.billing.status)
    ) {
      this.stopDialogue(task, u, 'UNKNOWN_EFFECT_OR_BILL');
      return;
    }
    if (
      op.actualCost > op.reserve ||
      (facts.billing.status === 'KNOWN' && facts.billing.exceedsDeclaredTokenCeiling)
    ) {
      this.stopDialogue(task, u, 'COST_BOUND_EXCEEDED');
      return;
    }
    try {
      this.assertSourcesCurrent(task, u);
      if (facts.terminal && facts.contextWindowExceeded) {
        this.stopDialogue(task, u, 'MODEL_CONTEXT_WINDOW_EXCEEDED');
        return;
      }
      if (facts.terminal && facts.reason === 'truncated')
        fail(
          'REASONING_DIALOGUE_TRUNCATED',
          '上一份答复达到输出上限。请直接完成本阶段所需的一个最短完整对象。简写公开说明和重复依据，保留本轮要求的核查、准确来源与未决项。',
        );
      if (
        op.status !== 'SUCCEEDED' ||
        facts.reason !== 'complete' ||
        !facts.terminal ||
        facts.hasErrors ||
        !rawHash
      )
        fail('REASONING_DIALOGUE_INCOMPLETE', 'The assistant did not send a complete answer');
      const raw = this.artifacts.read(rawHash);
      const parsed = parseDialogueJson(raw.toString('utf8'));
      const context = readIssuedDialogueContext(this.artifacts, turn);
      dialogueGrantChecker(this.store, this.artifacts, task, this.host.toolDisclosable).checkIssued(
        turn,
        context,
      );
      const issuedPacket =
        marker.version === DirectedDialogueVersion && !marker.verification
          ? context.packet
          : undefined;
      if (issuedPacket) {
        if (!marker.routing) {
          recordStageExposure(u.dialogue!, marker.seat, issuedPacket);
          recordDeliveredReadings(u.dialogue!, marker.seat, issuedPacket);
        }
        recordSupplementExposure(u, marker.routing ? 'MAIN' : marker.seat, issuedPacket);
      }
      const recalls = DialogueRecallSchema.safeParse(parsed);
      const search = DialogueSearchSchema.safeParse(parsed);
      const discussionRead = DiscussionReadSchema.safeParse(parsed);
      if (marker.routing && !recalls.success && !discussionRead.success) {
        const clarification = DialogueRoutingQuestionSchema.safeParse(parsed);
        if (clarification.success) {
          u.dialogue!.outcome = { kind: 'NEEDS_INPUT', reason: clarification.data.clarify };
          stage.kind = 'needs_input';
        } else {
          acceptRouting(u, parsed, turn.id, rawHash);
          delete u.dialogue!.reads;
          stage.kind = 'candidate';
        }
      } else if (marker.verification) {
        const verification = pendingDialogueVerification(u.dialogue!)!;
        const sources = new Set<string>(context.manifest.dialogueSources);
        verification.result = validateDialogueVerification(
          raw.toString('utf8'),
          verification.question,
          turn.id,
          rawHash,
          sources,
        );
        stage.kind = 'verification';
      } else if (u.dialogue!.directed && discussionRead.success) {
        registerDiscussionRead(
          u,
          marker,
          discussionRead.data.readDiscussion,
          issuedPacket,
          turn.id,
          () => this.stageReadLimit(task, u),
        );
        stage.kind = 'recall';
      } else if (search.success) {
        const peerInFlight = this.hasPendingPeer(u, marker);
        if (u.maxCalls - u.callsAllocated < this.dialogueSlots(u).length - (peerInFlight ? 1 : 0))
          fail('REASONING_BUDGET_OR_STEPS_PROTECTED', 'Search requires an additional model call');
        if (!queueSearch?.(search.data.search))
          fail('REASONING_DIALOGUE_SEARCH_DENIED', 'No current authorization for this search');
        stage.kind = 'recall';
      } else if (recalls.success) {
        this.queueHistoryRecall(task, u, marker, recalls.data.recall);
        stage.kind = 'recall';
      } else {
        stage.kind = this.acceptSeatAnswer(
          task,
          u,
          turn,
          marker,
          rawHash,
          parsed,
          new Set<string>(context.manifest.dialogueSources),
          issuedPacket?.history,
        );
      }
      stage.accepted = true;
      if (stage.kind !== 'recall' && u.dialogue?.directed?.retry)
        delete u.dialogue.directed.retry[marker.routing ? 'MAIN' : marker.seat];
      this.store.putRecord('reasoning-stage', stage.id, stage);
    } catch (error) {
      this.rejectDialogueTurn(task, u, marker, error);
      return;
    }
    this.finishDialogueTurn(task, u);
  }

  private rejectDialogueTurn(
    task: Task,
    u: ReasoningWorkUnit,
    marker: BilateralDialogueMarker,
    error: unknown,
  ) {
    const peerPending = this.hasPendingPeer(u, marker);
    const remaining = this.dialogueSlots(u).length - Number(peerPending);
    if (u.maxCalls - u.callsAllocated < remaining) {
      this.stopDialogue(
        task,
        u,
        error instanceof HoraeError ? error.code : 'REASONING_DIALOGUE_INVALID',
      );
      return;
    }
    u.reason = error instanceof HoraeError ? error.code : 'REASONING_DIALOGUE_INVALID';
    const previous = seatCorrection(u.dialogue!, marker);
    const retry = recordDialogueRetry(u.dialogue!, marker, u.reason, error);
    const truncatedAgain =
      u.reason === 'REASONING_DIALOGUE_TRUNCATED' && previous.lastAttempt === u.reason;
    // Give a new correction time to work. Cycling between different rejected replies
    // should also stop before the run spends its remaining calls on this seat alone.
    const correctionLimit =
      retry &&
      [
        'REASONING_DIALOGUE_INVALID',
        'REASONING_QUOTE_MISMATCH',
        'REASONING_CALCULATION_MISMATCH',
        'REASONING_RESULT_WITNESS_MISMATCH',
      ].includes(retry.code) &&
      (retry.sameCorrectionAttempts >= 3 || retry.attempts >= 6);
    if (!peerPending && (truncatedAgain || correctionLimit)) {
      u.state = 'PAUSED';
      u.waitReason = null;
      if (!truncatedAgain) u.reason = 'REASONING_DIALOGUE_CORRECTION_LIMIT';
    }
    u.revision++;
    this.lifecycle.put(u);
    if (u.state === 'PAUSED')
      this.host.save(task, 'ReasoningDialogueUpdated', {
        workUnitId: u.workUnitId,
        state: u.state,
        reason: u.reason,
      });
  }

  private queueHistoryRecall(
    task: Task,
    u: ReasoningWorkUnit,
    marker: BilateralDialogueMarker,
    recall: DialogueRecall,
  ) {
    const page = readDialogueHistory(
      this.store,
      this.artifacts,
      task,
      this.packets.dialogueSnapshot(marker.snapshotHash),
      recall.kind === 'history' && !recall.query
        ? { kind: 'history', offset: recall.offset }
        : recall,
      this.host.toolDisclosable,
    );
    const pages = (u.dialogue!.reads ??= {});
    const reads = (pages[marker.seat] ??= { requests: 0, sourceIds: [], pages: [] });
    reads.requests++;
    const sourceId =
      page.kind === 'image' || (page.kind === 'source' && page.lengthBytes > 0)
        ? page.id
        : undefined;
    if (sourceId && !reads.sourceIds.includes(sourceId)) reads.sourceIds.push(sourceId);
    reads.pages.push({
      artifactHash: this.artifacts.put(canonicalJson(page)).hash,
      ...(sourceId ? { sourceId } : {}),
    });
  }

  private acceptSeatAnswer(
    task: Task,
    u: ReasoningWorkUnit,
    turn: UserTurnRecord,
    marker: BilateralDialogueMarker,
    rawHash: string,
    parsed: unknown,
    sources: ReadonlySet<string>,
    history?: DialogueHistoryProjection,
  ) {
    const answer = DialogueAnswerSchema.parse(parsed);
    if (marker.version === DirectedDialogueVersion) validateSupplementReply(u, marker.seat, answer);
    const accepted = acceptDialogueReply(
      u.dialogue!,
      marker,
      {
        seat: marker.seat,
        answer,
        turnId: turn.id,
        operationId: turn.operationId,
        artifactHash: rawHash,
      },
      sources,
      (hash) => this.artifacts.read(hash),
      history,
    );
    let remainingCalls = u.maxCalls - u.callsAllocated - Number(!!accepted.verification);
    if (accepted.discussion?.maximumRounds !== undefined)
      remainingCalls = Math.min(
        remainingCalls,
        remainingReasoningSteps(this.host.run(u.sourceRunId, u.taskId)) - this.host.tailCalls(task),
      );
    let nextRoundFunded = true;
    if (
      accepted.discussion?.maximumRounds !== undefined &&
      marker.position === 4 &&
      accepted.discussion.results.length + 1 < accepted.discussion.maximumRounds
    ) {
      const nextCost = 2 * dialogueCost(Object.values(accepted.slots));
      nextRoundFunded =
        this.host.view(task.id).budget.available >= nextCost + this.host.tailBudget(task) &&
        this.lifecycle.remainingBudget(u) >= nextCost;
    }
    u.dialogue = advanceDialogue(accepted, u.question, remainingCalls, nextRoundFunded);
    u.frontier = answer.proposal.frontier;
    return answer.proposal.kind;
  }

  private hasPendingPeer(unit: ReasoningWorkUnit, marker: BilateralDialogueMarker) {
    return this.store.recordsForTask<UserTurnRecord>('user-turn', unit.taskId).some((turn) => {
      const frame = turn.reasoning;
      if (
        frame?.workUnitId !== unit.workUnitId ||
        frame.epoch !== unit.epoch ||
        !frame.dialogue ||
        frame.dialogue.snapshotHash !== marker.snapshotHash ||
        frame.dialogue.seat === marker.seat ||
        frame.dialogue.round !== marker.round
      )
        return false;
      const status = this.store.getRecord<Operation>('operation', turn.operationId)?.status;
      return status === 'ADMITTED' || status === 'DISPATCHED';
    });
  }

  private stageReadLimit(task: Task, unit: ReasoningWorkUnit, beforeIssue?: 'A' | 'B') {
    const slots = this.dialogueSlots(unit);
    if (beforeIssue) slots.push(unit.dialogue!.slots[beforeIssue]);
    if (
      unit.maxCalls - unit.callsAllocated < slots.length ||
      remainingReasoningSteps(this.host.run(unit.sourceRunId, unit.taskId)) -
        this.host.tailCalls(task) <
        slots.length
    )
      return 'CALL_ALLOWANCE' as const;
    const cost = dialogueCost(slots);
    if (
      this.lifecycle.remainingBudget(unit) < cost ||
      this.host.view(task.id).budget.available < cost + this.host.tailBudget(task)
    )
      return 'BUDGET' as const;
    return undefined;
  }

  returnUnreviewedInput(task: Task, u: ReasoningWorkUnit) {
    const dialogue = u.dialogue!;
    delete dialogue.directed!.routing;
    dialogue.outcome = { kind: 'LIMITED', report: unreviewedInputReport(u) };
    this.finishDialogueTurn(task, u);
  }

  private finishDialogueTurn(task: Task, u: ReasoningWorkUnit) {
    limitUnreadSupplements(u);
    const outcome = u.dialogue!.outcome;
    if (outcome?.kind === 'STOPPED') {
      this.stopDialogue(task, u, outcome.reason, outcome.missingInput);
      return;
    }
    if (outcome?.kind === 'NEEDS_INPUT') {
      if (
        u.dialogue!.version !== DirectedDialogueVersion &&
        u.dialogue!.discussion &&
        !this.lifecycle.canRestart(u, task)
      ) {
        this.stopDialogue(
          task,
          u,
          'REASONING_DIALOGUE_RESTART_ALLOWANCE',
          u.dialogue!.directed ? outcome.reason : undefined,
        );
        return;
      }
      u.state = 'WAITING';
      u.waitReason = 'INPUT';
      u.reason = outcome.reason;
      this.lifecycle.auto().dialogueTransition(u, 'DIALOGUE_NEEDS_INPUT', outcome.reason);
    } else if (
      (outcome?.kind === 'CONVERGED' || outcome?.kind === 'LIMITED') &&
      !pendingDialogueVerification(u.dialogue!)
    ) {
      if (u.dialogue!.directed)
        outcome.report.supplements =
          u.userMessages?.slice(u.dialogue!.directed.inputStart).map((m) => m.text) ?? [];
      if (u.dialogue!.verification?.result)
        outcome.report.verification = u.dialogue!.verification.result;
      u.dialogue!.reportArtifactHash = this.artifacts.put(canonicalJson(outcome.report)).hash;
      if (outcome.report.unreviewedInputs && u.dialogue!.directed)
        u.dialogue!.directed.consumerInputRead = {
          reportArtifactHash: u.dialogue!.reportArtifactHash,
          inputs: outcome.report.unreviewedInputs.map(({ id }) => ({ id, ranges: [] })),
        };
      u.state = 'RETURNED';
      u.waitReason = null;
      u.reason =
        outcome.kind === 'LIMITED' ? 'REASONING_DIALOGUE_LIMITED' : 'REASONING_DIALOGUE_CONVERGED';
      this.lifecycle
        .auto()
        .dialogueTransition(
          u,
          outcome.kind === 'LIMITED' ? 'DIALOGUE_LIMITED' : 'DIALOGUE_CONVERGED',
          u.reason,
        );
      this.lifecycle.clear(u);
      this.lifecycle.finish(u, u.reason);
    } else u.reason = null;
    u.revision++;
    this.lifecycle.put(u);
    this.host.save(task, 'ReasoningDialogueUpdated', {
      workUnitId: u.workUnitId,
      state: u.state,
      reason: u.reason,
    });
  }

  dialogueOffer(task: Task, scopeId = 'root') {
    const policy = this.lifecycle.auto().policy(task.id);
    if (policy.mode !== 'AUTO' || !policy.dialogue?.enabled) return null;
    const scope = this.host.consumer?.(task.id, scopeId);
    if (!scope?.active) return null;
    {
      const runId = this.host.state(task.id).runId;
      if (!runId || this.store.getRecord('reasoning-auto-run', `${task.id}:${runId}`)) return null;
      const run = this.host.run(runId, task.id);
      const seatCalls = ReasoningDiscussionCallsPerRound;
      const calls = seatCalls + Number(scopeId !== 'root');
      const resources = this.host.resourceTask?.(task.id);
      if (
        run.state !== 'ACTIVE' ||
        run.runtimeOwnerEpoch !== this.host.ownerEpoch ||
        remainingReasoningSteps(run) <= calls + this.host.tailCalls(task) ||
        (policy.dialogue.maxCalls ?? Infinity) < calls
      ) {
        return null;
      }
      const reserve = !resources
        ? seatCalls * dialogueCost([scope.slot]) +
          (scopeId === 'root' ? 0 : dialogueCost([this.host.root(task.id)]))
        : task.budgetUnit === 'modelCalls'
          ? calls
          : 0;
      if (
        (policy.dialogue.maxBudgetMicroUsd ?? Infinity) < reserve ||
        this.host.view(task.id).budget.available < reserve + this.host.tailBudget(task)
      )
        return null;
    }
    const state = this.host.state(task.id);
    const prior = state.lastReasoningRejection;
    return {
      consumer: scope.consumer,
      policyRevision: policy.revision,
      ...(scopeId === 'root' &&
      prior &&
      prior.runId === state.runId &&
      prior.ordinal + 1 === state.nextTurnOrdinal &&
      prior.premiseVersion === scope.consumer.premiseVersion &&
      prior.policyRevision === policy.revision
        ? { lastDeclined: { turnId: prior.turnId, reason: prior.reason } }
        : {}),
    };
  }
  issueDialogueReports(task: Task, scopeId: string, turnId: string, prompt: string) {
    const u = this.reports.selectForConsumer(task, scopeId);
    if (!u) return;
    const packet = contextParts({ prompt }).packet;
    const report = packet.dialogueReports?.[0];
    if (
      packet.taskId !== task.id ||
      (packet.scopeId ?? 'root') !== scopeId ||
      report?.workUnitId !== u.workUnitId ||
      report.reportArtifactHash !== u.dialogue!.reportArtifactHash
    )
      fail(
        'REASONING_REPORT_CONTEXT_CHANGED',
        'The issued packet no longer contains the selected report',
      );
    if (u.dialogue!.directed) {
      u.dialogue!.directed!.issuedTurnId = turnId;
    } else {
      u.dialogue!.deliveredTurnId = turnId;
      this.lifecycle
        .auto()
        .dialogueTransition(u, 'DIALOGUE_DELIVERED', 'REASONING_DIALOGUE_DELIVERED');
    }
    u.revision++;
    this.lifecycle.put(u);
    return u.dialogue!.directed
      ? { dialogueReportWorkUnitId: u.workUnitId }
      : { legacyDialogueReportWorkUnitId: u.workUnitId };
  }
}
