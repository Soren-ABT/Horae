import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import {
  StartUserReasoningInputSchema,
  ListUserReasoningInputSchema,
  ControlUserReasoningInputSchema,
  reasoningAnswerReceipt,
  CheckUserReasoningInputSchema,
  HandoffUserReasoningInputSchema,
  AdoptUserReasoningInputSchema,
  type ReasoningWorkUnit,
  type ReasoningFrame,
  type ReasoningStage,
  type ReasoningResultHandoff,
  type ReasoningConsumerAdoption,
  type UserReasoningView,
  type UserReasoningList,
  type StartUserReasoningInput,
} from '../../contracts/src/reasoning-assist.js';
import type {
  UserRunRecord,
  UserTaskRoot,
  UserTaskState,
  UserTurnRecord,
  WorkProposal,
  UserToolRequest,
} from '../../contracts/src/user-task.js';
import type { TaskView, ModelResultFacts } from './engine.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { reasoningOperations, reasoningTurns } from '../../storage/src/reasoning-turns.js';
import { ReasoningAutoAuthority } from './reasoning-auto.js';
import type { ClusterTurn } from '../../contracts/src/cluster.js';
import { yieldReasoningAdmissions } from './user-turn-yield.js';
import { prepareReasoningStart } from './reasoning-start.js';
import {
  currentReasoningAdoptions,
  reasoningHandoffsContext,
  discussionRestartAllowed,
  effectiveReasoningUnit,
  effectiveReasoningState,
  reasoningWorkArtifactReferenced,
  reasoningWorkContext,
  reasoningWorkView,
} from './reasoning-work-view.js';
import {
  GetUserReasoningHistoryInputSchema,
  reasoningHistoryFromFields,
} from '../../contracts/src/reasoning-history-index.js';
import {
  hasReasoningTriggers,
  reasoningCurrentKey,
  reasoningHistoryPage,
  reasoningNavigationPage,
  selectedReasoningPointers,
} from '../../storage/src/reasoning-history-page.js';
import type { ReasoningSourceIdentity } from '../../storage/src/reasoning-navigation-fields.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';
import type { ReasoningConsumer, ReasoningPolicy } from '../../contracts/src/reasoning-assist.js';
import type { CollaborationSlot } from '../../contracts/src/collaboration.js';
import {
  initialReasoningState,
  reasoningSlot,
  remainingReasoningSlots,
  remainingReasoningBudget,
  reasoningStageMarker,
  validateReasoningStage,
  advanceReasoningStage,
  verifyReasoningPlanSources,
  localReasoningPages,
} from './reasoning-stages.js';
import {
  DirectedDialogueVersion,
  type BilateralDialogueMarker,
} from '../../contracts/src/reasoning-dialogue.js';
import { restartSupplementedDialogue, dialogueRound } from './reasoning-dialogue.js';
import { pendingDialogueVerification } from './reasoning-dialogue-verification.js';
import { ReasoningDialogueAuthority, dialogueCost } from './reasoning-dialogue-authority.js';
import { DIALOGUE_PROMPT_VERSION } from './reasoning-dialogue-prompts.js';
import {
  beginDirectedSupplement,
  type ApprovedDialogueIntent,
} from './directed-dialogue-routing.js';

const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
const closed = (u: ReasoningWorkUnit) => ['CANCELLED', 'FAILED', 'STALE'].includes(u.state);
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
export interface ReasoningHost {
  consumer?(
    taskId: string,
    scopeId: string,
  ): { consumer: ReasoningConsumer; slot: CollaborationSlot; active: boolean } | null;
  consumerWait?(
    taskId: string,
    consumer: ReasoningConsumer,
    workUnitId: string | null,
    expectedWorkUnitId?: string,
    unresolvedReason?: string,
  ): void;
  poolSlot?(
    taskId: string,
    scopeId: string,
    workUnitId: string,
    modelId?: string,
  ): CollaborationSlot | null;
  ultra?(taskId: string): boolean;
  defaultAuto?(taskId: string): boolean;
  resourceTask?(taskId: string): boolean;
  toolDisclosable?(task: Task, request: UserToolRequest): boolean;
  freezeSlot(raw: unknown): import('../../contracts/src/collaboration.js').CollaborationSlot;
  tailCalls(task: Task): number;
  ownerEpoch: number;
  task(id: string): Task;
  root(id: string): UserTaskRoot;
  state(id: string): UserTaskState;
  view(id: string): TaskView;
  run(id: string, taskId: string): UserRunRecord;
  revisionHash(task: Task): string | null;
  tailBudget(task: Task): number;
  authorize(task: Task, input: StartUserReasoningInput): UserRunRecord;
  save(task: Task, type: string, payload: unknown): void;
}

/** Local execution ownership only. All model operations still belong to the existing root ledger. */
export class ReasoningAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: ReasoningHost,
  ) {}
  private dialogues(): ReasoningDialogueAuthority {
    return new ReasoningDialogueAuthority(this.store, this.artifacts, this.host, {
      unit: (id, work) => this.unit(id, work),
      fresh: (unit, task) => this.fresh(unit, task),
      put: (unit) => this.put(unit),
      clear: (unit) => this.select(unit, false),
      finish: (unit, reason) => this.finishOwnRun(unit, reason),
      auto: () => this.auto(),
      futureReservation: (id) => this.futureReservation(id),
      remainingBudget: (unit) => {
        const { spent, reserved, unknown } = this.get({
          taskId: unit.taskId,
          workUnitId: unit.workUnitId,
        }).usage;
        return unit.budgetMicroUsd - spent - reserved - unknown;
      },
      canRestart: (unit, task) =>
        discussionRestartAllowed(
          unit,
          task,
          this.host,
          this.get({ taskId: unit.taskId, workUnitId: unit.workUnitId }).usage,
        ),
    });
  }
  auto() {
    return new ReasoningAutoAuthority(this.store, this.artifacts, {
      ...this.host,
      selected: (id, scopeId) => this.selected(id, scopeId),
      unit: (taskId, id) => this.unit(taskId, id),
      fresh: (u, t) => this.fresh(u, t),
      launch: (input, policy, triggerId, slot, approved) => {
        this.start(input, {
          policy,
          triggerId,
          ...(slot ? { slot } : {}),
          ...(approved ? { approved } : {}),
        });
      },
      cancel: (u) => {
        const effect = {
          workUnitId: u.workUnitId,
          sourceRunId: u.sourceRunId,
          epochBefore: u.epoch,
          operationIds: this.ops(u)
            .filter((o) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status))
            .map((o) => o.id),
        };
        if (!closed(u)) {
          u.state = 'CANCELLED';
          u.reason = 'AUTO_POLICY_CHANGED';
          u.epoch++;
          u.revision++;
          this.cancelAdmitted(u);
          this.put(u);
        }
        return effect;
      },
    });
  }
  private unit(taskId: string, id: string) {
    const u = this.store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', id);
    if (!u || u.taskId !== taskId)
      fail('REASONING_NOT_FOUND', 'No registered work unit for this task');
    return u;
  }
  slot(u: ReasoningWorkUnit, issuedSeat?: 'A' | 'B') {
    if (u.dialogue) {
      if (u.dialogue.directed?.routing) return this.host.root(u.taskId);
      const verification = pendingDialogueVerification(u.dialogue);
      if (verification) return verification.slot;
      const round = dialogueRound(u.dialogue);
      return u.dialogue.slots[issuedSeat ?? (round.replies.A ? 'B' : 'A')];
    }
    return reasoningSlot(u);
  }
  futureReservation(taskId: string): number {
    return this.selectedScopes(taskId).reduce((sum, u) => sum + this.unitReservation(u), 0);
  }
  private unitReservation(u: ReasoningWorkUnit): number {
    if (closed(u) || u.state === 'RETURNED') return 0;
    let required = u.dialogue
      ? dialogueCost(this.dialogues().dialogueSlots(u))
      : remainingReasoningBudget(u);
    const current = reasoningTurns(this.store, u.taskId, u.workUnitId).filter((turn) => {
      if (turn.reasoning?.epoch !== u.epoch) return false;
      const op = this.store.getRecord<Operation>('operation', turn.operationId);
      return op?.taskId === u.taskId && ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(op.status);
    });
    if (current.length)
      required = Math.max(
        0,
        required -
          dialogueCost(current.map((turn) => this.slot(u, turn.reasoning?.dialogue?.seat))),
      );
    return required;
  }
  verifyObligations(taskId: string) {
    for (const u of this.selectedScopes(taskId))
      if (u.executionPlan) verifyReasoningPlanSources(u, this.artifacts, this.store);
  }
  independentWork(task: Task, run: UserRunRecord, lastTurnId: string | undefined) {
    const unit = this.selected(task.id);
    const dialogue = unit?.dialogue;
    if (
      !unit ||
      !dialogue?.directed ||
      dialogue.dependsOnResult ||
      dialogue.directed.routing ||
      run.reasoningOnlyWorkUnitId ||
      unit.sourceRunId !== run.id ||
      unit.state !== 'ACTIVE' ||
      !lastTurnId ||
      dialogue.discussion?.results.at(-1)?.turns.B !== lastTurnId
    )
      return null;
    const slots = this.dialogues().dialogueSlots(unit);
    if (
      remainingReasoningSteps(run) <= slots.length + this.host.tailCalls(task) ||
      this.host.view(task.id).budget.available <
        this.futureReservation(task.id) +
          this.host.tailBudget(task) +
          dialogueCost([this.host.root(task.id)])
    )
      return null;
    return { workUnitId: unit.workUnitId, question: unit.question };
  }
  selected(taskId: string, scopeId = 'root'): ReasoningWorkUnit | null {
    const pointer = this.store.getRecord<{ workUnitId: string | null }>(
      'reasoning-current',
      reasoningCurrentKey(taskId, scopeId),
    );
    return pointer?.workUnitId ? this.unit(taskId, pointer.workUnitId) : null;
  }
  private select(u: ReasoningWorkUnit, selected: boolean) {
    this.store.putRecord('reasoning-current', reasoningCurrentKey(u.taskId, u.consumer?.scopeId), {
      workUnitId: selected ? u.workUnitId : null,
    });
  }
  selectedScopes(taskId: string) {
    return selectedReasoningPointers(this.store, taskId).flatMap((pointer) => {
      const unit = this.store.getRecord<ReasoningWorkUnit>(
        'reasoning-work-unit',
        pointer.workUnitId,
      );
      return unit?.taskId === taskId &&
        !closed(unit) &&
        pointer.id === reasoningCurrentKey(taskId, unit.consumer?.scopeId)
        ? [unit]
        : [];
    });
  }
  cancelConsumer(taskId: string, scopeId: string, epoch: number) {
    for (const u of this.store
      .recordsForTask<ReasoningWorkUnit>('reasoning-work-unit', taskId)
      .filter((u) => u.consumer?.scopeId === scopeId && u.consumer.epoch === epoch && !closed(u))) {
      this.control({
        taskId,
        workUnitId: u.workUnitId,
        expectedRevision: u.revision,
        expectedEpoch: u.epoch,
        action: 'CANCEL',
      });
    }
  }
  private put(u: ReasoningWorkUnit) {
    this.store.putRecord('reasoning-work-unit', u.workUnitId, u);
    if (u.consumer && (closed(u) || (u.dialogue && u.state === 'RETURNED')))
      this.host.consumerWait?.(
        u.taskId,
        u.consumer,
        null,
        u.workUnitId,
        u.dialogue?.dependsOnResult && u.state === 'FAILED' ? (u.reason ?? undefined) : undefined,
      );
  }
  private ops(u: ReasoningWorkUnit) {
    return reasoningOperations(this.store, u.taskId, u.workUnitId);
  }
  private fresh(u: ReasoningSourceIdentity, t: Task) {
    const scope = u.consumer ? this.host.consumer?.(t.id, u.consumer.scopeId) : undefined;
    return (
      (!u.consumer ||
        (!!scope?.active && canonicalJson(scope.consumer) === canonicalJson(u.consumer))) &&
      t.inputVersion === u.inputVersion &&
      t.contractVersion === u.contractVersion &&
      t.authorizationVersion === u.authorizationVersion &&
      t.ownerEpoch === u.ownerEpoch &&
      ((u.consumer?.scopeId && u.consumer.scopeId !== 'root') ||
        (this.host.revisionHash(t) === u.sourceRevisionHash &&
          canonicalJson(this.host.root(t.id).modelBinding) ===
            canonicalJson(u.rootModelBinding ?? u.slot.modelBinding)))
    );
  }
  private cancelAdmitted(u: ReasoningWorkUnit) {
    yieldReasoningAdmissions(this.store, u);
  }
  private finishOwnRun(u: ReasoningWorkUnit, reason: string) {
    const run = this.host.run(u.sourceRunId, u.taskId);
    if (run.reasoningOnlyWorkUnitId === u.workUnitId && run.state !== 'STOPPED') {
      if (u.dialogue?.directed && u.state === 'RETURNED') {
        delete run.reasoningOnlyWorkUnitId;
        this.store.putRecord('user-run', run.id, run);
        return;
      }
      run.state = 'STOPPED';
      run.reason = reason;
      this.store.putRecord('user-run', run.id, run);
    }
  }
  sync(task: Task) {
    this.auto().sync(task);
    for (const u of this.selectedScopes(task.id)) this.syncUnit(task, u);
  }
  private syncUnit(task: Task, u: ReasoningWorkUnit) {
    if (task.status === 'CANCELLED' || !this.fresh(u, task)) {
      u.state = task.status === 'CANCELLED' ? 'CANCELLED' : 'STALE';
      u.reason = task.status === 'CANCELLED' ? 'ROOT_CANCELLED' : 'SOURCE_CHANGED';
      u.epoch++;
      u.revision++;
      this.cancelAdmitted(u);
      this.finishOwnRun(u, u.reason);
      this.put(u);
    } else {
      const run = this.host.run(u.sourceRunId, u.taskId);
      if (run.state === 'STOPPED' && ['QUEUED', 'ACTIVE'].includes(u.state)) {
        u.state = 'WAITING';
        u.waitReason = 'BUDGET';
        u.reason = run.reason ?? 'RUN_STOPPED';
        u.revision++;
        this.put(u);
      } else if (
        ['PAUSED', 'PAUSING'].includes(run.state) &&
        ['QUEUED', 'ACTIVE'].includes(u.state)
      ) {
        u.state = 'PAUSED';
        u.epoch++;
        this.cancelAdmitted(u);
        u.reason = run.reason ?? 'ROOT_PAUSED';
        u.revision++;
        this.put(u);
      }
    }
  }
  private assertFresh(u: ReasoningWorkUnit) {
    const task = this.host.task(u.taskId);
    if (!this.fresh(u, task) || ['ACCEPTED', 'CANCELLED'].includes(task.status) || closed(u))
      fail('REASONING_STALE', 'The work unit no longer owns this source or authority');
    this.artifacts.read(u.configArtifactHash);
    return task;
  }
  private fence(u: ReasoningWorkUnit, revision: number, epoch: number, allowProgress = false) {
    if (u.epoch !== epoch || (allowProgress ? revision > u.revision : revision !== u.revision))
      fail('REASONING_VERSION_CONFLICT', 'The work unit changed; refresh before controlling it');
  }
  start(
    raw: unknown,
    automatic?: {
      policy: ReasoningPolicy;
      triggerId: string;
      slot?: CollaborationSlot;
      approved?: ApprovedDialogueIntent;
    },
  ): UserReasoningView {
    const i = StartUserReasoningInputSchema.parse(raw),
      requestHash = hash(i);
    const existing = this.store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', i.workUnitId);
    if (existing) {
      if (existing.taskId !== i.taskId || existing.requestHash !== requestHash)
        fail('ID_CONFLICT', 'Work unit identity already has different content');
      return this.get({ taskId: i.taskId, workUnitId: i.workUnitId });
    }
    const t = this.host.task(i.taskId),
      state = this.host.state(t.id),
      root = this.host.root(t.id);
    const resourceTask = this.host.resourceTask?.(t.id);
    if ((resourceTask || i.execution?.kind === 'BILATERAL_DIALOGUE') && !i.consumer) {
      const consumer = this.host.consumer?.(t.id, 'root');
      if (!consumer?.active) fail('REASONING_CONSUMER_STALE', 'The root consumer is unavailable');
      i.consumer = consumer.consumer;
    }
    const policy = this.auto().policy(t.id);
    if (policy.dialogue && i.execution?.kind !== 'BILATERAL_DIALOGUE')
      fail('REASONING_DIALOGUE_REQUIRED', 'Deep reasoning requires two discussion seats');
    if (!automatic && policy.mode === 'OFF')
      fail('REASONING_DISABLED', 'Enable manual reasoning explicitly before starting a work unit');
    if (!automatic && this.auto().pending(t.id, i.consumer?.scopeId))
      fail(
        'REASONING_ACTIVE',
        'Dispose or explicitly cancel the pending automatic advisory before starting manual work',
      );
    if (
      t.revision !== i.expectedRevision ||
      t.ownerEpoch !== i.expectedOwnerEpoch ||
      state.runId !== i.expectedRunId
    )
      fail('VERSION_CONFLICT', 'The reasoning request targets an obsolete task or run');
    if (['ACCEPTED', 'CANCELLED'].includes(t.status))
      fail(
        'TASK_STOPPED',
        'Closed tasks require explicit new user input, not a reasoning configuration',
      );
    if (i.consumer) {
      const scope = this.host.consumer?.(t.id, i.consumer.scopeId);
      if (!scope?.active || canonicalJson(scope.consumer) !== canonicalJson(i.consumer))
        fail('REASONING_CONSUMER_STALE', 'The consumer scope or its premises changed');
    }
    const previous = this.selected(t.id, i.consumer?.scopeId);
    if (previous && !closed(previous))
      fail('REASONING_ACTIVE', 'Dispose the current work unit before starting another');
    const { targetContent, bilateral, plan, slot, freeze } = prepareReasoningStart(
      this.store,
      this.artifacts,
      this.host,
      t,
      i,
      root,
      state,
      !!resourceTask,
      automatic,
    );
    const run = this.host.authorize(t, i);
    const configuredMaximum =
      policy.dialogue?.maxDiscussionRounds ?? policy.dialogue?.minDiscussionRounds;
    const requestedMaximum = bilateral?.maxDiscussionRounds ?? bilateral?.minDiscussionRounds;
    const maximum =
      requestedMaximum === undefined
        ? configuredMaximum
        : Math.min(requestedMaximum, configuredMaximum ?? requestedMaximum);
    const dialogue = bilateral
      ? this.dialogues().prepare(
          t,
          i,
          {
            ...bilateral,
            maxDiscussionRounds: maximum,
          },
          slot,
          run,
          freeze,
          automatic?.slot,
          automatic?.approved,
        )
      : undefined;
    const config = this.artifacts.put(
      canonicalJson({
        version: 1,
        ...(i.consumer ? { consumer: i.consumer } : {}),
        taskId: t.id,
        workUnitId: i.workUnitId,
        question: i.question,
        target: i.target,
        targetContent,
        root,
        slot,
        ...(dialogue
          ? {
              dialogueSlots: dialogue.slots,
              ...(dialogue.directed
                ? { dialogueVersion: dialogue.version }
                : { dialoguePurpose: dialogue.purpose }),
              dialoguePromptVersion: DIALOGUE_PROMPT_VERSION,
              ...(dialogue.discussion?.maximumRounds === undefined
                ? {}
                : { dialogueMaximumRounds: dialogue.discussion.maximumRounds }),
              ...(dialogue.discussion?.minimumRounds === undefined
                ? {}
                : { dialogueMinimumRounds: dialogue.discussion.minimumRounds }),
            }
          : {}),
        ...(dialogue?.verification ? { dialogueVerification: dialogue.verification } : {}),
        inputVersion: t.inputVersion,
        contractVersion: t.contractVersion,
        authorizationVersion: t.authorizationVersion,
      }),
    );
    const u: ReasoningWorkUnit = {
      ...(i.consumer ? { consumer: i.consumer } : {}),
      origin: automatic ? 'AUTO' : 'MANUAL',
      ...(dialogue ? { dialogue } : {}),
      ...(plan
        ? {
            executionPlan: plan,
            executionState: initialReasoningState(plan, state.nextTurnOrdinal),
          }
        : {}),
      ...(automatic
        ? {
            autoPolicyRevision: automatic.policy.revision,
            autoTriggerId: automatic.triggerId,
            assurance: 'UNVERIFIED_ADVISORY' as const,
            checkCoverage: 'NONE' as const,
          }
        : {}),
      workUnitId: i.workUnitId,
      epoch: 1,
      taskId: t.id,
      revision: 1,
      sourceRunId: run.id,
      rootModelBinding: root.modelBinding,
      requestHash,
      question: i.question,
      configArtifactHash: config.hash,
      target: i.target,
      inputVersion: t.inputVersion,
      contractVersion: t.contractVersion,
      authorizationVersion: t.authorizationVersion,
      ownerEpoch: t.ownerEpoch,
      sourceRevisionHash: this.host.revisionHash(t),
      slot,
      state: 'QUEUED',
      waitReason: null,
      reason: null,
      maxCalls: i.maxCalls,
      callsAllocated: 0,
      budgetMicroUsd: i.budgetMicroUsd ?? this.host.view(t.id).budget.available,
      frontier: null,
      candidate: null,
      checks: [],
      createdSequence: this.store.lastTaskEventSequence(t.id) + 1,
    };
    this.put(u);
    if (plan) this.store.putRecord('reasoning-execution-plan', plan.id, plan);
    this.select(u, true);
    if (u.consumer && (!dialogue || dialogue.dependsOnResult))
      this.host.consumerWait?.(t.id, u.consumer, u.workUnitId);
    this.host.save(t, 'ReasoningWorkUnitStarted', { workUnitId: u.workUnitId, runId: run.id });
    return this.get({ taskId: t.id, workUnitId: u.workUnitId });
  }
  get(raw: unknown): UserReasoningView {
    return reasoningWorkView(raw, this.store, this.artifacts, this.host, {
      unit: (taskId, id) => this.unit(taskId, id),
      ops: (unit) => this.ops(unit),
      fresh: (unit, task) => this.fresh(unit, task),
      reportContinues: (unit, task) => this.reportContinues(unit, task),
      auto: this.auto(),
    });
  }
  private reportContinues(unit: ReasoningWorkUnit, task: Task) {
    return (
      unit.state === 'RETURNED' &&
      !!unit.dialogue?.reportArtifactHash &&
      !!this.dialogues().reports.continuedReport(task, unit.workUnitId)
    );
  }
  private historyPage(i: {
    taskId: string;
    offset: number;
    limit: number;
    latestPage?: boolean | undefined;
  }) {
    this.host.root(i.taskId);
    const task = this.host.task(i.taskId);
    const page = reasoningHistoryPage(this.store, i.taskId, i.offset, i.limit, i.latestPage);
    return {
      ...page,
      units: page.units.map((u) =>
        effectiveReasoningUnit(u, this.fresh(u, task), () => this.reportContinues(u, task)),
      ),
    };
  }
  list(raw: unknown): UserReasoningList {
    const { units, total, nextOffset } = this.historyPage(ListUserReasoningInputSchema.parse(raw));
    return { units, total, nextOffset };
  }
  history(raw: unknown) {
    const input = GetUserReasoningHistoryInputSchema.parse(raw);
    this.host.root(input.taskId);
    const task = this.host.task(input.taskId);
    const page = reasoningNavigationPage(
      this.store,
      task.id,
      input.offset,
      input.limit,
      input.latestPage,
    );
    const units = page.units.map((row) => {
      const state = effectiveReasoningState(
        row.state,
        this.fresh(row, task),
        () =>
          row.state === 'RETURNED' &&
          !!row.completion &&
          !!this.dialogues().reports.continuedReport(task, row.workUnitId),
      );
      return reasoningHistoryFromFields({ ...row, state });
    });
    return { ...page, units, hasAutomaticTriggers: hasReasoningTriggers(this.store, input.taskId) };
  }
  control(raw: unknown): UserReasoningView {
    const i = ControlUserReasoningInputSchema.parse(raw),
      u = this.unit(i.taskId, i.workUnitId);
    const receipt = reasoningAnswerReceipt(u, i);
    if (receipt === 'RECEIVED') return this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
    if (receipt === 'CONFLICT')
      fail('REASONING_MESSAGE_CONFLICT', 'This message ID already identifies another submission');
    // A seat may advance while the user types. The epoch still fences changes of premise,
    // and ANSWER checks the displayed recipient again before persisting the message.
    const directedAnswer =
      i.action === 'ANSWER' &&
      !!i.messageId &&
      !!i.expectedAnswerDelivery &&
      u.dialogue?.version === DirectedDialogueVersion;
    this.fence(u, i.expectedRevision, i.expectedEpoch, directedAnswer);
    const t = this.host.task(i.taskId);
    if (t.status === 'ACCEPTED') {
      if (i.action === 'ANSWER')
        fail(
          'REASONING_NOT_RESUMABLE',
          'The conversation was accepted before this message arrived',
        );
      return this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
    }
    if (this.store.getRecord('reasoning-consumed', u.workUnitId)) {
      if (i.action === 'CANCEL') return this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
      fail(
        'REASONING_CONSUMED',
        'Consumed work-unit execution is immutable; revise the adoption or start a new scoped work unit',
      );
    }
    if (i.action === 'CANCEL') {
      if (u.origin === 'AUTO') this.auto().cancelUnit(u);
      if (!closed(u)) {
        u.state = 'CANCELLED';
        u.reason = 'USER_CANCELLED';
        u.epoch++;
        u.revision++;
        this.cancelAdmitted(u);
        this.finishOwnRun(u, 'REASONING_CANCELLED');
        this.put(u);
        this.host.save(t, 'ReasoningCancelled', { workUnitId: u.workUnitId });
      }
    } else {
      this.assertFresh(u);
      if (u.origin === 'AUTO' && i.action === 'PAUSE' && !['QUEUED', 'ACTIVE'].includes(u.state))
        fail(
          'AUTO_ADVISORY_ONLY',
          'Returned automatic advice can be explicitly cancelled or disposed by the root, not reopened as local work',
        );
      if (i.action === 'ANSWER') {
        if (u.origin === 'AUTO' && !u.dialogue)
          fail(
            'AUTO_ADVISORY_ONLY',
            'Automatic advice cannot be converted to a local manual conversation',
          );
        const run = this.host.run(u.sourceRunId, u.taskId);
        if (
          !(
            u.state === 'PAUSED' ||
            (u.state === 'WAITING' && u.waitReason === 'INPUT') ||
            (!!u.dialogue && ['QUEUED', 'ACTIVE'].includes(u.state))
          ) ||
          run.state !== 'ACTIVE' ||
          run.runtimeOwnerEpoch !== this.host.ownerEpoch ||
          (u.dialogue?.version !== DirectedDialogueVersion &&
            (remainingReasoningSteps(run) <= 0 || u.callsAllocated >= u.maxCalls))
        )
          fail(
            'REASONING_NOT_RESUMABLE',
            'A local answer requires a waiting input and remaining active run authorization',
          );
        if (
          !u.dialogue &&
          this.ops(u).some((o) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status))
        )
          fail('UNRESOLVED_OPERATION', 'Reconcile the original call before answering');
        if ((u.userMessages?.length ?? 0) >= 16)
          fail('REASONING_LIMIT', 'Local answer history reached its bounded limit');
        const canRestart =
          !u.dialogue?.discussion ||
          discussionRestartAllowed(
            u,
            t,
            this.host,
            this.get({ taskId: u.taskId, workUnitId: u.workUnitId }).usage,
          );
        const delivery = canRestart ? 'DISCUSSION' : 'CONSUMER_UNREVIEWED';
        if (
          i.expectedAnswerDelivery &&
          (u.dialogue?.version !== DirectedDialogueVersion || i.expectedAnswerDelivery !== delivery)
        )
          fail(
            'REASONING_ANSWER_DESTINATION_CHANGED',
            'The recipient changed before this message was saved',
          );
        if (!canRestart && i.expectedAnswerDelivery !== 'CONSUMER_UNREVIEWED')
          fail(
            'REASONING_DIALOGUE_RESTART_ALLOWANCE',
            'A new premise requires allowance for a fresh dialogue',
          );
        const entry = {
          id: i.messageId ?? randomUUID(),
          text: i.message!,
          artifactHash: this.artifacts.put(i.message!).hash,
          ...(i.messageId || u.dialogue?.version === DirectedDialogueVersion
            ? {
                submission: {
                  revision: i.expectedRevision,
                  epoch: i.expectedEpoch,
                  textFormat: 'ORIGINAL' as const,
                  ...(i.expectedAnswerDelivery ? { delivery: i.expectedAnswerDelivery } : {}),
                },
              }
            : {}),
        };
        u.userMessages = [...(u.userMessages ?? []), entry];
        u.epoch++;
        u.candidate = null;
        u.checks = [];
        if (u.dialogue?.directed) {
          beginDirectedSupplement(u, entry.id, entry.text);
          this.cancelAdmitted(u);
          if (!canRestart) {
            this.dialogues().returnUnreviewedInput(t, u);
            return this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
          }
          u.dialogue.admissionHistoryHash = this.dialogues().freezeDialogueHistory(
            t,
            u.consumer?.scopeId,
          );
        } else if (u.dialogue) {
          restartSupplementedDialogue(u, u.dialogue, entry.id);
          u.dialogue.admissionHistoryHash = this.dialogues().freezeDialogueHistory(
            t,
            u.consumer?.scopeId,
          );
          this.cancelAdmitted(u);
          this.auto().dialogueTransition(u, 'STARTED', 'USER_UPDATED_PREMISE');
        }
        if (u.executionPlan) {
          const generation = (u.executionState?.phaseGeneration ?? 0) + 1;
          u.executionState = initialReasoningState(
            u.executionPlan,
            this.host.state(u.taskId).nextTurnOrdinal,
          );
          u.executionState.phaseGeneration = generation;
          u.executionState.lineageStartPhaseGeneration = generation;
        }
        u.state = 'ACTIVE';
        u.waitReason = null;
        u.reason = null;
      } else if (i.action === 'RESUME') {
        const view = this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
        if (!view.allowedActions.resume)
          fail(
            'REASONING_NOT_RESUMABLE',
            'Resume the authorized source run and preserve remaining quota before resuming this work unit',
          );
        if (this.ops(u).some((o) => ['DISPATCHED', 'UNKNOWN'].includes(o.status)))
          fail('UNRESOLVED_OPERATION', 'Reconcile the original operation before resuming');
        u.state = 'ACTIVE';
        u.reason = null;
        u.waitReason = null;
      } else {
        u.state = 'PAUSED';
        u.reason = 'USER_PAUSED';
        u.epoch++;
        this.cancelAdmitted(u);
      }
      u.revision++;
      this.put(u);
      this.host.save(t, 'ReasoningControlled', { workUnitId: u.workUnitId, action: i.action });
    }
    return this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
  }
  admit(task: Task, run: UserRunRecord, scopeId = 'root'): ReasoningWorkUnit | null {
    const u = this.selected(task.id, scopeId);
    if (!u || closed(u)) return null;
    this.assertFresh(u);
    if (!['QUEUED', 'ACTIVE'].includes(u.state)) return null;
    if (this.ops(u).some((o) => ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status)))
      return null;
    if (
      run.id !== u.sourceRunId ||
      run.state !== 'ACTIVE' ||
      run.runtimeOwnerEpoch !== this.host.ownerEpoch
    )
      return null;
    const usage = this.get({ taskId: u.taskId, workUnitId: u.workUnitId }).usage,
      slots = u.dialogue ? this.dialogues().dialogueSlots(u) : remainingReasoningSlots(u),
      reserve = u.dialogue ? dialogueCost(slots) : remainingReasoningBudget(u);
    if (
      u.maxCalls - u.callsAllocated < slots.length ||
      remainingReasoningSteps(run) <
        slots.length +
          (run.reasoningOnlyWorkUnitId && !u.dialogue?.directed ? 0 : this.host.tailCalls(task)) ||
      this.host.view(task.id).budget.available <
        reserve +
          (u.dialogue && run.reasoningOnlyWorkUnitId && !u.dialogue.directed
            ? 0
            : this.host.tailBudget(task)) ||
      usage.spent + usage.reserved + usage.unknown + reserve > u.budgetMicroUsd
    ) {
      if (u.dialogue) {
        this.stopDialogue(task, u, 'REASONING_BUDGET_OR_STEPS_PROTECTED');
        return null;
      }
      u.state = 'WAITING';
      u.waitReason = 'BUDGET';
      u.reason = 'REASONING_BUDGET_OR_STEPS_PROTECTED';
      u.revision++;
      this.put(u);
      return null;
    }
    if (u.state === 'QUEUED') {
      u.state = 'ACTIVE';
      u.revision++;
      this.put(u);
    }
    return u;
  }
  marker(u: ReasoningWorkUnit, dialogue?: BilateralDialogueMarker): ReasoningFrame {
    return {
      ...(dialogue ? { dialogue } : {}),
      ...(u.consumer ? { consumer: u.consumer } : {}),
      ...(reasoningStageMarker(u) ? { execution: reasoningStageMarker(u)! } : {}),
      workUnitId: u.workUnitId,
      epoch: u.epoch,
      inputVersion: u.inputVersion,
      contractVersion: u.contractVersion,
      authorizationVersion: u.authorizationVersion,
      ownerEpoch: u.ownerEpoch,
    };
  }
  validate(task: Task, turn: UserTurnRecord) {
    const m = turn.reasoning;
    if (!m) return null;
    const u = this.unit(task.id, m.workUnitId);
    this.assertFresh(u);
    if (u.origin === 'AUTO') {
      const policy = this.auto().policy(task.id);
      if (policy.mode !== 'AUTO' || policy.revision !== u.autoPolicyRevision)
        fail(
          'REASONING_POLICY_CHANGED',
          'Automatic release requires its unchanged authorized policy',
        );
    }
    const { execution: _expectedExecution, ...expectedBase } = this.marker(u, m.dialogue),
      { execution: _actualExecution, ...actualBase } = m;
    if (
      u.epoch !== m.epoch ||
      u.state !== 'ACTIVE' ||
      u.sourceRunId !== turn.runId ||
      canonicalJson(expectedBase) !== canonicalJson(actualBase)
    )
      fail('REASONING_STALE', 'The issued reasoning frame was paused, cancelled or replaced');
    if (u.dialogue && (!m.dialogue || !this.dialogues().dialogueMarkerCurrent(u, m.dialogue)))
      fail('REASONING_STALE', 'The bilateral seat or frozen round has changed');
    if (u.dialogue) this.dialogues().assertSourcesCurrent(task, u);
    validateReasoningStage(u, turn, this.store, this.artifacts);
    return u;
  }
  canObserve(task: Task, turn: UserTurnRecord) {
    const u = this.unit(task.id, turn.reasoning!.workUnitId);
    try {
      validateReasoningStage(u, turn, this.store, this.artifacts);
    } catch {
      return false;
    }
    return (
      this.fresh(u, task) && u.epoch === turn.reasoning!.epoch && !closed(u) && u.state !== 'PAUSED'
    );
  }
  issued(u: ReasoningWorkUnit) {
    u.callsAllocated++;
    if (u.executionState) u.executionState.phaseCallsAllocated++;
    u.revision++;
    delete u.recallMessageIds;
    delete u.recallSources;
    delete u.recallToolRequestIds;
    delete u.recallKnowledge;
    delete u.recallStages;
    delete u.recallReasoningStages;
    delete u.history;
    this.put(u);
  }
  dialogueContext(...args: Parameters<ReasoningDialogueAuthority['dialogueContext']>) {
    return this.dialogues().dialogueContext(...args);
  }
  stopDialogue(task: Task, u: ReasoningWorkUnit, reason: string) {
    this.dialogues().stopDialogue(task, u, reason);
  }
  observeDialogue(...args: Parameters<ReasoningDialogueAuthority['observeDialogue']>) {
    this.dialogues().observeDialogue(...args);
  }

  context(u: ReasoningWorkUnit) {
    return reasoningWorkContext(u, this.store, this.artifacts);
  }
  observe(
    task: Task,
    turn: UserTurnRecord,
    proposal: WorkProposal | null,
    facts: ModelResultFacts,
    rejectedTool: boolean,
    recallValid = true,
  ) {
    const u = this.unit(task.id, turn.reasoning!.workUnitId),
      op = this.store.getRecord<Operation>('operation', turn.operationId)!;
    const stage: ReasoningStage = {
      ...(turn.reasoning?.execution ? { execution: turn.reasoning.execution } : {}),
      id: turn.id,
      taskId: task.id,
      workUnitId: u.workUnitId,
      epoch: turn.reasoning!.epoch,
      turnId: turn.id,
      ordinal: turn.ordinal,
      operationId: turn.operationId,
      artifactHash: facts.candidateArtifactHash ?? null,
      kind: proposal?.kind ?? null,
    };
    this.store.putRecord('reasoning-stage', stage.id, stage);
    try {
      validateReasoningStage(u, turn, this.store, this.artifacts);
    } catch {
      return;
    }
    if (
      !this.fresh(u, task) ||
      u.epoch !== turn.reasoning!.epoch ||
      closed(u) ||
      u.state === 'PAUSED'
    )
      return;
    if (op.status !== 'SUCCEEDED' || !['KNOWN', 'UNPRICED'].includes(facts.billing.status)) {
      u.state = 'WAITING';
      u.waitReason = 'BUDGET';
      u.reason = 'UNKNOWN_EFFECT_OR_BILL';
      this.finishOwnRun(u, u.reason);
    } else if (
      (op.actualCost ?? 0) > op.reserve ||
      (facts.billing.status === 'KNOWN' && facts.billing.exceedsDeclaredTokenCeiling)
    ) {
      u.state = 'FAILED';
      u.reason = 'COST_BOUND_EXCEEDED';
      const run = this.host.run(u.sourceRunId, u.taskId);
      run.state = 'STOPPED';
      run.reason = u.reason;
      this.store.putRecord('user-run', run.id, run);
      task.status = 'BLOCKED';
      task.stopReason = u.reason;
    } else if (
      !proposal ||
      rejectedTool ||
      !recallValid ||
      proposal.kind === 'cluster' ||
      proposal.kind === 'request_reasoning' ||
      (proposal.kind === 'review' && !u.executionPlan) ||
      (u.origin === 'AUTO' && ['tool', 'recall'].includes(proposal.kind)) ||
      (u.origin !== 'AUTO' && proposal.kind === 'candidate' && !proposal.reasoningReport)
    ) {
      u.state = 'FAILED';
      u.reason = 'REASONING_PROTOCOL_ERROR';
      this.finishOwnRun(u, u.reason);
    } else {
      u.frontier = proposal.frontier;
      let intermediate = false;
      if (u.executionPlan) {
        try {
          intermediate = advanceReasoningStage(
            u,
            turn,
            proposal,
            facts.candidateArtifactHash!,
            this.artifacts,
          );
        } catch (error) {
          u.state = 'FAILED';
          u.reason = error instanceof HoraeError ? error.code : 'REASONING_STAGE_INVALID';
          u.revision++;
          this.put(u);
          this.finishOwnRun(u, u.reason);
          return;
        }
      }
      stage.accepted = true;
      this.store.putRecord('reasoning-stage', stage.id, stage);
      if (intermediate) {
        u.state = 'ACTIVE';
        u.waitReason = null;
        u.reason = null;
      } else if (u.origin === 'AUTO') {
        const advice = this.auto().publish(u, turn, proposal, facts.candidateArtifactHash!);
        u.candidate = {
          turnId: turn.id,
          artifactHash: facts.candidateArtifactHash!,
          reportArtifactHash: advice.reportArtifactHash,
        };
        u.state = 'RETURNED';
        u.waitReason = null;
        u.reason = 'UNVERIFIED_ADVISORY';
        u.checks = [];
        this.select(u, false);
      } else if (proposal.kind === 'candidate') {
        const reportArtifactHash = this.artifacts.put(
          canonicalJson(proposal.reasoningReport!),
        ).hash;
        u.candidate = {
          turnId: turn.id,
          artifactHash: facts.candidateArtifactHash!,
          reportArtifactHash,
        };
        u.state = 'WAITING';
        u.waitReason = 'CHECK';
        u.reason = 'INDEPENDENT_CHECK_REQUIRED';
      } else if (proposal.kind === 'needs_input') {
        u.state = 'WAITING';
        u.waitReason = 'INPUT';
        u.reason = 'NEEDS_INPUT';
      } else if (proposal.kind === 'recall') {
        u.recallReasoningStages = proposal.recallReasoningStages ?? [];
        u.recallMessageIds = proposal.recallMessageIds ?? [];
        u.recallSources = proposal.recallSources ?? [];
        u.recallToolRequestIds = proposal.recallToolRequestIds ?? [];
        if (proposal.recallKnowledge) u.recallKnowledge = proposal.recallKnowledge;
        else delete u.recallKnowledge;
        u.recallStages = proposal.recallStages ?? [];
        if (proposal.history) u.history = proposal.history;
        u.state = 'ACTIVE';
        u.waitReason = null;
        u.reason = null;
      } else {
        u.state = 'ACTIVE';
        u.waitReason = null;
        u.reason = null;
      }
    }
    if (u.origin === 'AUTO' && u.state === 'FAILED')
      this.auto().failed(u, u.reason ?? 'REASONING_PROTOCOL_ERROR');
    u.revision++;
    this.put(u);
    if (op.status === 'UNKNOWN') {
      const run = this.host.run(u.sourceRunId, u.taskId);
      run.state = 'STOPPED';
      run.reason = 'UNKNOWN_EFFECT_OR_BILL';
      this.store.putRecord('user-run', run.id, run);
      task.status = 'BLOCKED';
      task.stopReason = run.reason;
    }
  }
  check(raw: unknown): UserReasoningView {
    const i = CheckUserReasoningInputSchema.parse(raw),
      u = this.unit(i.taskId, i.workUnitId);
    this.fence(u, i.expectedRevision, i.expectedEpoch);
    const t = this.assertFresh(u);
    verifyReasoningPlanSources(u, this.artifacts, this.store);
    if (u.origin === 'AUTO')
      fail(
        'AUTO_ADVISORY_ONLY',
        'Automatic advice has no human or independent checker receipt; use its root disposition protocol',
      );
    if (this.store.getRecord('reasoning-consumed', u.workUnitId))
      fail(
        'REASONING_CONSUMED',
        'A consumed check history is immutable; start a new scoped work unit to recheck',
      );
    if (u.checks.length >= 128) fail('REASONING_LIMIT', 'Check receipt limit reached');
    if (
      !u.candidate ||
      u.candidate.turnId !== i.candidateTurnId ||
      u.candidate.artifactHash !== i.candidateArtifactHash
    )
      fail('REASONING_TARGET_INVALID', 'Check the current exact work-unit candidate');
    this.artifacts.read(u.candidate.artifactHash);
    this.artifacts.read(u.candidate.reportArtifactHash);
    const receipt = {
      workUnitEpoch: u.epoch,
      id: randomUUID(),
      candidateTurnId: i.candidateTurnId,
      candidateArtifactHash: i.candidateArtifactHash,
      status: i.status,
      reason: i.reason,
      source: 'desktop-user' as const,
      assurance: 'human-judgment-not-automated-proof' as const,
    };
    const check = { ...receipt, artifactHash: this.artifacts.put(canonicalJson(receipt)).hash };
    u.checks.push(check);
    this.store.putRecord('reasoning-check', check.id, {
      ...check,
      taskId: u.taskId,
      workUnitId: u.workUnitId,
    });
    u.state = 'RETURNED';
    u.waitReason = null;
    u.reason = null;
    u.revision++;
    this.put(u);
    this.finishOwnRun(u, 'REASONING_RETURNED');
    this.host.save(t, 'ReasoningCheckRecorded', { workUnitId: u.workUnitId, checkId: receipt.id });
    return this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
  }
  handoff(raw: unknown): UserReasoningView {
    const i = HandoffUserReasoningInputSchema.parse(raw),
      u = this.unit(i.taskId, i.workUnitId);
    this.fence(u, i.expectedRevision, i.expectedEpoch);
    const t = this.assertFresh(u);
    if (u.origin === 'AUTO')
      fail('AUTO_ADVISORY_ONLY', 'Automatic advice cannot use the manual human-check handoff gate');
    if (this.store.getRecord('reasoning-consumed', u.workUnitId))
      fail('REASONING_CONSUMED', 'The manual result was already consumed');
    if (i.consumerTaskId !== u.taskId || i.consumerScopeId !== (u.consumer?.scopeId ?? 'root'))
      fail(
        'HANDOFF_SCOPE_NOT_SUPPORTED',
        'A reasoning result returns only to its original consumer',
      );
    if (
      !u.candidate ||
      u.state !== 'RETURNED' ||
      !u.checks.some(
        (c) =>
          c.workUnitEpoch === u.epoch &&
          c.candidateTurnId === u.candidate!.turnId &&
          c.candidateArtifactHash === u.candidate!.artifactHash,
      )
    )
      fail(
        'REASONING_CHECK_REQUIRED',
        'Record an independent current-candidate check before handoff',
      );
    this.context(u);
    this.artifacts.read(u.candidate.reportArtifactHash);
    const id = randomUUID(),
      body = {
        createdSequence: this.store.lastTaskEventSequence(t.id) + 1,
        id,
        taskId: u.taskId,
        workUnitId: u.workUnitId,
        producerEpoch: u.epoch,
        reportArtifactHash: u.candidate.reportArtifactHash,
        candidateArtifactHash: u.candidate.artifactHash,
        candidateTurnId: u.candidate.turnId,
        consumerTaskId: i.consumerTaskId,
        consumerScopeId: i.consumerScopeId,
        ...(u.consumer ? { consumer: u.consumer } : {}),
        inputVersion: t.inputVersion,
        contractVersion: t.contractVersion,
        authorizationVersion: t.authorizationVersion,
        sourceRevisionHash: u.sourceRevisionHash,
        freshness: 'CURRENT' as const,
        reason: i.reason,
        checks: u.checks,
      };
    const h: ReasoningResultHandoff = {
      ...body,
      artifactHash: this.artifacts.put(canonicalJson(body)).hash,
    };
    this.store.putRecord('reasoning-handoff', id, h);
    u.revision++;
    this.put(u);
    this.host.save(t, 'ReasoningHandoffPublished', { workUnitId: u.workUnitId, handoffId: id });
    return this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
  }
  adopt(raw: unknown): UserReasoningView {
    const i = AdoptUserReasoningInputSchema.parse(raw),
      h = this.store.getRecord<ReasoningResultHandoff>('reasoning-handoff', i.handoffId);
    if (!h || h.consumerTaskId !== i.taskId || h.taskId !== i.taskId)
      fail('HANDOFF_NOT_FOUND', 'No registered same-root handoff for this consumer');
    const u = this.unit(h.taskId, h.workUnitId),
      t = this.assertFresh(u);
    if (this.store.getRecord('reasoning-consumed', u.workUnitId))
      fail(
        'REASONING_CONSUMED',
        'This consumer disposition is committed; new reasoning requires a new scoped work unit',
      );
    if (
      t.revision !== i.expectedRevision ||
      h.producerEpoch !== u.epoch ||
      h.candidateTurnId !== u.candidate?.turnId
    )
      fail('VERSION_CONFLICT', 'Handoff or consumer changed');
    this.artifacts.read(h.artifactHash);
    this.artifacts.read(h.reportArtifactHash);
    this.artifacts.read(h.candidateArtifactHash);
    this.context(u);
    const current = this.selected(t.id, u.consumer?.scopeId);
    if (current && current.workUnitId !== u.workUnitId && !closed(current))
      fail('REASONING_ACTIVE', 'Dispose the current work unit before revising this older adoption');
    const body = {
      id: randomUUID(),
      createdSequence: this.store.lastTaskEventSequence(t.id) + 1,
      taskId: t.id,
      handoffId: h.id,
      decision: i.decision,
      reason: i.reason,
      inputVersion: t.inputVersion,
      contractVersion: t.contractVersion,
      authorizationVersion: t.authorizationVersion,
      freshness: 'CURRENT' as const,
    };
    const a: ReasoningConsumerAdoption = {
      ...body,
      artifactHash: this.artifacts.put(canonicalJson(body)).hash,
    };
    this.store.putRecord('reasoning-adoption', a.id, a);
    const report = JSON.parse(this.artifacts.read(h.reportArtifactHash).toString('utf8'));
    const latestCheck = u.checks
      .filter(
        (c) =>
          c.workUnitEpoch === u.epoch &&
          c.candidateTurnId === h.candidateTurnId &&
          c.candidateArtifactHash === h.candidateArtifactHash,
      )
      .at(-1);
    const disposed =
      ['RETAIN', 'REJECT'].includes(i.decision) ||
      (i.decision === 'INCLUDE' &&
        report.result === 'RESOLVED_IN_SCOPE' &&
        latestCheck?.status === 'PASS');
    this.select(u, !disposed);
    if (disposed && u.consumer) this.host.consumerWait?.(t.id, u.consumer, null, u.workUnitId);
    if (disposed) this.store.putRecord('reasoning-consumed', u.workUnitId, { taskId: t.id });
    this.host.save(t, 'ReasoningResultAdopted', {
      workUnitId: u.workUnitId,
      handoffId: h.id,
      decision: i.decision,
      dependencyDisposition: 'RETURNED_UNRESOLVED',
    });
    return this.get({ taskId: u.taskId, workUnitId: u.workUnitId });
  }
  handoffsContext(task: Task, scopeId = 'root') {
    return reasoningHandoffsContext(
      this.store,
      this.artifacts,
      {
        unit: (taskId, id) => this.unit(taskId, id),
        fresh: (unit, current) => this.fresh(unit, current),
      },
      task,
      scopeId,
    );
  }
  dialogueReports(task: Task, scopeId?: string) {
    return this.dialogues().reports.forConsumer(task, scopeId);
  }
  continuationReportId(task: Task) {
    return this.dialogues().reports.continuationReportId(task);
  }
  dialogueOffer(task: Task, scopeId?: string) {
    return this.dialogues().dialogueOffer(task, scopeId);
  }
  issueDialogueReports(task: Task, scopeId: string, turnId: string, prompt: string) {
    return this.dialogues().issueDialogueReports(task, scopeId, turnId, prompt);
  }
  reportStillCurrent(task: Task, unit: ReasoningWorkUnit): boolean {
    if (!this.fresh(unit, task)) return this.reportContinues(unit, task);
    try {
      this.dialogues().assertSourcesCurrent(task, unit);
      return true;
    } catch (error) {
      if (error instanceof HoraeError) return false;
      throw error;
    }
  }
  dialogueTurnCurrent(task: Task, turn: UserTurnRecord | ClusterTurn) {
    const seat = 'reasoning' in turn && turn.reasoning?.dialogue ? turn.reasoning : undefined;
    const id =
      seat?.workUnitId ?? turn.dialogueReportWorkUnitId ?? turn.legacyDialogueReportWorkUnitId;
    if (!id) return true;
    const unit = this.store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', id);
    if (!unit?.dialogue || unit.taskId !== task.id || closed(unit)) return false;
    if (!this.reportStillCurrent(task, unit)) {
      unit.state = 'STALE';
      unit.reason = 'SOURCE_CHANGED';
      unit.epoch++;
      unit.revision++;
      this.cancelAdmitted(unit);
      this.finishOwnRun(unit, unit.reason);
      this.put(unit);
      this.host.save(task, 'ReasoningDialogueUpdated', {
        workUnitId: id,
        state: unit.state,
        reason: unit.reason,
      });
      return false;
    }
    if (seat)
      return (
        unit.state === 'ACTIVE' &&
        seat.epoch === unit.epoch &&
        seat.dialogue!.generation === unit.dialogue.generation &&
        'runId' in turn &&
        this.dialogues().canReleaseIssuedSeat(task, unit, turn)
      );
    const owner = 'scopeId' in turn ? turn.scopeId : 'root';
    return (
      unit.state === 'RETURNED' &&
      (unit.consumer?.scopeId ?? 'root') === owner &&
      (unit.dialogue.directed
        ? unit.dialogue.directed.issuedTurnId
        : unit.dialogue.deliveredTurnId) === turn.id
    );
  }
  validateStageRecall(
    taskId: string,
    workUnitId: string,
    requests: WorkProposal['recallReasoningStages'],
  ) {
    try {
      const u = this.unit(taskId, workUnitId);
      if (u.origin === 'AUTO') return !requests?.length;
      this.assertFresh(u);
      localReasoningPages(u, this.store, this.artifacts, requests ?? []);
      return true;
    } catch {
      return false;
    }
  }
  blocks(taskId: string, scopeId = 'root') {
    const u = this.selected(taskId, scopeId);
    return !!u && !closed(u);
  }
  verify(task: Task) {
    this.auto().verify(task);
    this.handoffsContext(task);
    for (const a of currentReasoningAdoptions(this.store, task)) {
      const h = this.store.getRecord<ReasoningResultHandoff>('reasoning-handoff', a.handoffId);
      if (!h) fail('HANDOFF_NOT_FOUND', 'A current adoption has no registered handoff');
      const u = this.unit(task.id, h.workUnitId);
      if (
        !this.fresh(u, task) ||
        h.producerEpoch !== u.epoch ||
        h.candidateTurnId !== u.candidate?.turnId ||
        h.candidateArtifactHash !== u.candidate?.artifactHash
      )
        continue;
      this.context(u);
      verifyReasoningPlanSources(u, this.artifacts, this.store);
      this.artifacts.read(h.candidateArtifactHash);
      this.artifacts.read(h.reportArtifactHash);
      this.artifacts.read(h.artifactHash);
      this.artifacts.read(a.artifactHash);
    }
  }
  artifactReferenced(hashValue: string) {
    return (
      this.auto().artifactReferenced(hashValue) ||
      reasoningWorkArtifactReferenced(this.store, hashValue)
    );
  }
}
