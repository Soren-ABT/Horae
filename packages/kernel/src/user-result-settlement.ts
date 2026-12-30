import { canCorrectFileTarget, checkFileDelivery, fileAccessQuestion } from './file-delivery.js';
import { CoordinationValidationAuthority } from './coordination-validation.js';
import { recordResultMessage, resultFrontier } from './user-result-message.js';
import { WorkPlanAuthority } from './work-plan.js';
import { pendingArchitectureSwitch } from './runtime-switch.js';

import { ProjectMemoryAuthority } from './project-memory.js';
import { MemoryFeedbackAuthority } from './memory-feedback.js';

import { ProcedureAuthority } from './procedure-state.js';

import { IntegrationAuthority } from './integration-state.js';
import { TaskMemoryAuthority } from './context-runtime.js';

import { CandidateAuthority } from './candidate-state.js';

import {
  issuedDirectedReport,
  validDialogueUse,
  recordDialogueUse,
} from './reasoning-dialogue-reports.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';

import { planToolRecovery } from './tool-recovery.js';
import { inspectReadLoop } from './read-loop-recovery.js';
import { inspectEditLoop } from './edit-loop-recovery.js';
import { parseEnvelope, type ParseLevel } from './proposal-parse.js';
import { isTextToolEnvelope } from './text-tool-proposal.js';
import { publicReplyFrame } from '../../contracts/src/public-reply-frame.js';

import { ContextReadingAuthority } from './context-reading.js';
import { recordConsumerInputExposure } from './directed-dialogue-consumer-input.js';

import { rootProposalHash } from './reasoning-auto.js';

import { HoraeError, type ModelExecutionRecord, type Task } from '../../contracts/src/index.js';

import { ArtifactStore, type Store } from '../../storage/src/index.js';

import {
  WorkProposalSchema,
  USER_TASK_LIMITS,
  type WorkProposal,
} from '../../contracts/src/user-task.js';

import { applyResultRecall, validResultRecall } from './user-result-recall.js';
import { settleGoalProgress } from './session-goal-accounting.js';

import type { UserResultContext, UserResultPort, ModelResultFacts } from './user-result-types.js';

function settlementProposal(candidate: string) {
  const outcome = parseEnvelope(candidate, (value) => {
    const checked = WorkProposalSchema.safeParse(value);
    if (
      checked.success ||
      !value ||
      typeof value !== 'object' ||
      !('kind' in value) ||
      value.kind !== 'candidate' ||
      !('dialogueUse' in value)
    )
      return checked;
    const { dialogueUse: _receipt, ...answer } = value;
    return WorkProposalSchema.safeParse(answer);
  });
  // Examples nested in a JSON document are content, and an embedded tool has no dispatch authority.
  if (
    outcome.level === 'embedded' &&
    (outcome.value?.kind === 'tool' || candidate.trimStart().startsWith('{'))
  )
    return { level: outcome.level, proposal: null };
  return { level: outcome.level, proposal: outcome.value ?? null };
}

/** Settles a model turn within the caller's existing authority transaction. */
export class UserResultSettlement {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: UserResultPort,
  ) {}
  apply(taskId: string, operationId: string, facts: ModelResultFacts): void {
    if (this.host.clusters().turn(operationId)) return;
    if (!this.store.getRecord('user-root', taskId)) return;
    const issued = this.host.userTurns(taskId).find((turn) => turn.operationId === operationId);
    if (issued?.reasoning?.dialogue) {
      issued.status = 'SETTLED';
      issued.settledAt = new Date().toISOString();
      issued.responseArtifactHash =
        facts.candidateArtifactHash ?? facts.responseArtifactHash ?? null;
      this.store.putRecord('user-turn', issued.id, issued);
      const task = this.host.task(taskId);
      this.host
        .reasonings()
        .observeDialogue(task, issued, facts, (search) =>
          this.host.toolProposals().admitDialogueSearch(task, issued, facts, search),
        );
      return;
    }
    const ctx = this.context(taskId, operationId, facts);
    const { messageId, parseLevel, task, state, turn, run, parsed, degraded } = ctx;
    const operation = this.host.op(taskId, operationId);
    const current =
      task.inputVersion === turn.inputVersion &&
      task.contractVersion === turn.contractVersion &&
      operation.ownerEpoch === task.ownerEpoch &&
      operation.authorizationVersion === task.authorizationVersion &&
      state.runId === run.id &&
      task.status !== 'CANCELLED';
    if (!current) {
      this.store.putRecord('user-state', taskId, state);
      return;
    }
    if (this.reasoningGuard(ctx)) return;
    const report = !turn.reasoning && issuedDirectedReport(this.store, taskId, turn.id);
    if (
      !messageId &&
      (ctx.staleReport || turn.duringDialogue) &&
      operation.status !== 'UNKNOWN' &&
      task.stopReason !== 'UNKNOWN_EFFECT_OR_BILL' &&
      !this.host.costBoundViolated(task.id)
    ) {
      if (run.state === 'PAUSING') {
        run.state = 'PAUSED';
        task.stopReason = run.reason = 'USER_PAUSED';
        task.status = 'READY';
      } else if (run.state === 'ACTIVE') {
        if (ctx.staleReport) this.stop(ctx, 'REASONING_SOURCE_CHANGED', 'READY');
        else {
          run.reason = 'REASONING_DISCUSSION_PENDING';
          task.status = 'READY';
          task.stopReason = null;
          if (remainingReasoningSteps(run) <= 0) run.state = 'STOPPED';
        }
      }
      this.store.putRecord('user-run', run.id, run);
      this.host.save(task, 'UserProposalRecorded', {
        turnId: turn.id,
        operationId,
        messageId: null,
        kind: 'invalid',
        parseLevel,
        runState: run.state,
      });
      return;
    }
    if (!turn.reasoning) this.host.clusters().ackRootTurn(taskId, turn.id);
    if (this.feedback(ctx)) return;
    const toolProposals = this.host.toolProposals();
    ctx.refusedBatch = toolProposals.recordNativeRefusals(task, turn, operationId, facts);
    const admission = toolProposals.admit(
      task,
      turn,
      operationId,
      parsed,
      facts,
      (batch) =>
        inspectReadLoop(this.store, this.artifacts, ctx, batch) ??
        inspectEditLoop(this.store, this.artifacts, ctx, batch),
    );
    const rejectedTool = !!admission;
    if (turn.reasoning) {
      this.reasoningStage(ctx, rejectedTool);
      return;
    }
    const targetBlocked =
      admission === 'FILE_TARGET_REJECTED' &&
      (state.nextMessageSequence > USER_TASK_LIMITS.messages ||
        !canCorrectFileTarget(this.store, this.host, ctx));
    this.settleDisposition(ctx, admission === true, targetBlocked);
    if (
      (admission === 'READ_LOOP_STALLED' || admission === 'EDIT_LOOP_STALLED') &&
      run.state === 'ACTIVE'
    )
      this.stop(ctx, admission, 'READY');
    if (report && run.reason === 'DELIVERED' && messageId) {
      const use =
        parsed?.dialogueUse && validDialogueUse(report, parsed) ? parsed.dialogueUse : undefined;
      recordDialogueUse(this.store, report, turn.id, use);
    }
    if (!ctx.fileCheck && (!ctx.verification || ctx.visibleGoal?.state === 'BLOCKED'))
      settleGoalProgress(this.store, taskId, operationId, run, ctx.visibleGoal, messageId);
    this.store.putRecord('user-run', run.id, run);
    this.store.putRecord('user-state', taskId, state);
    this.host.save(task, 'UserProposalRecorded', {
      turnId: turn.id,
      operationId,
      messageId,
      kind: ctx.fileCheck?.ask
        ? 'needs_input'
        : ctx.fileCheck
          ? 'invalid'
          : (parsed?.kind ?? (degraded ? 'answer' : 'invalid')),
      ...(ctx.fileCheck && { fileDelivery: ctx.fileCheck.retry ? 'RECHECK' : 'UNVERIFIED' }),
      ...(ctx.verification && { verification: ctx.verification }),
      parseLevel,
      runState: run.state,
    });
  }
  private context(taskId: string, operationId: string, facts: ModelResultFacts): UserResultContext {
    const task = this.host.task(taskId),
      state = this.host.userState(taskId);
    const turn = this.host.userTurns(taskId).find((t) => t.operationId === operationId);
    if (!turn) this.host.fail('TURN_NOT_FOUND', 'User model result has no issued turn');
    const run = this.host.userRun(turn.runId, task.id);
    turn.status = 'SETTLED';
    turn.settledAt = new Date().toISOString();
    turn.responseArtifactHash = facts.candidateArtifactHash ?? facts.responseArtifactHash ?? null;
    let proposal: WorkProposal | null = null;
    let parseLevel: ParseLevel = 'failed';
    if (facts.candidateArtifactHash) {
      const outcome = settlementProposal(
        this.artifacts.read(facts.candidateArtifactHash).toString('utf8'),
      );
      parseLevel = outcome.level;
      proposal = outcome.proposal;
    }
    const valid =
      proposal !== null &&
      facts.terminal &&
      !facts.hasErrors &&
      (facts.reason === 'complete' ||
        (!!facts.nativeCompletionHash && ['tool_calls', 'continuation'].includes(facts.reason)));
    const parsed = valid && proposal?.kind !== 'review' ? proposal : null;
    turn.proposalKind = parsed?.kind ?? null;
    this.store.putRecord('user-turn', turn.id, turn);
    let responseText =
      parsed?.message ??
      (valid && proposal?.kind === 'review' ? proposal.message : undefined) ??
      (facts.responseArtifactHash
        ? this.artifacts.read(facts.responseArtifactHash).toString('utf8')
        : '');
    const toolProtocolError =
      facts.toolProtocolError === true ||
      (!parsed &&
        !facts.nativeCompletionHash &&
        facts.terminal &&
        !facts.hasErrors &&
        facts.reason === 'complete' &&
        isTextToolEnvelope(responseText) &&
        !this.store.getRecord<ModelExecutionRecord>('model-execution', operationId)?.request
          .native);
    const degraded =
      !parsed &&
      !toolProtocolError &&
      facts.terminal &&
      !facts.hasErrors &&
      facts.reason === 'complete' &&
      responseText.trim().length > 0;
    const report = !turn.reasoning && issuedDirectedReport(this.store, taskId, turn.id);
    if (report && !this.host.reasonings().reportStillCurrent(task, report)) {
      report.state = 'STALE';
      report.reason = 'SOURCE_CHANGED';
      report.revision++;
      this.store.putRecord('reasoning-work-unit', report.workUnitId, report);
    }
    const staleReport =
      (!!turn.legacyDialogueReportWorkUnitId &&
        !this.host.reasonings().dialogueTurnCurrent(task, turn)) ||
      (!!turn.dialogueReportWorkUnitId &&
        (!report ||
          report.workUnitId !== turn.dialogueReportWorkUnitId ||
          report.state === 'STALE')) ||
      ((report || turn.duringDialogue) &&
        (task.inputVersion !== turn.inputVersion ||
          task.contractVersion !== turn.contractVersion ||
          state.runId !== run.id ||
          task.status === 'CANCELLED' ||
          this.host.op(taskId, operationId).ownerEpoch !== task.ownerEpoch ||
          this.host.op(taskId, operationId).authorizationVersion !== task.authorizationVersion));
    if (
      report &&
      !staleReport &&
      facts.terminal &&
      !facts.hasErrors &&
      this.host.op(taskId, operationId).status === 'SUCCEEDED'
    )
      recordConsumerInputExposure(this.store, this.artifacts, report, turn);
    const omitMessage =
      staleReport ||
      (!!turn.duringDialogue &&
        (!parsed || parsed.kind === 'candidate') &&
        facts.reason === 'complete');
    const canRecord = !omitMessage && state.nextMessageSequence <= USER_TASK_LIMITS.messages;
    const recovery =
      canRecord &&
      state.nextMessageSequence < USER_TASK_LIMITS.messages &&
      !parsed &&
      !report &&
      state.runId === run.id
        ? planToolRecovery(this.store, this.host, {
            artifacts: this.artifacts,
            task,
            turn,
            run,
            facts,
            responseText,
            toolProtocolError,
          })
        : undefined;
    if (degraded && !recovery && !facts.nativeCompletionHash) {
      const frame = publicReplyFrame(responseText);
      if (frame?.kind === 'public') {
        const model = this.store.getRecord<ModelExecutionRecord>('model-execution', operationId);
        if (model && !model.request.native && model.request.prompt.includes('BEGIN_TASK_PACKET\n'))
          responseText = frame.message;
      }
    }
    const result: UserResultContext = {
      taskId,
      operationId,
      facts,
      task,
      state,
      turn,
      run,
      parsed,
      parseLevel,
      responseText,
      degraded,
      toolProtocolError,
      ...(recovery && { recovery }),
      staleReport: !!staleReport,
      messageId: null,
    };
    if (canRecord) {
      if (!report) {
        const check = checkFileDelivery(
          this.store,
          this.artifacts,
          this.host,
          result,
          state.nextMessageSequence < USER_TASK_LIMITS.messages,
        );
        if (check) result.fileCheck = check;
      }
      result.messageId = recordResultMessage(result, this.host, this.store, this.artifacts);
    }
    return result;
  }
  private reasoningGuard(ctx: UserResultContext): boolean {
    const { taskId, operationId, facts, task, state, turn, run, parsed } = ctx;
    if (turn.reasoningAdvisory?.consumer && turn.reasoningAdvisory.consumer.scopeId !== 'root') {
      const authority = this.host.reasonings(),
        auto = authority.auto();
      if (auto.canObserve(task, turn)) {
        const accepted =
          !!parsed &&
          ['progress', 'needs_input'].includes(parsed.kind) &&
          this.host.op(taskId, operationId).status === 'SUCCEEDED' &&
          ['KNOWN', 'UNPRICED'].includes(facts.billing.status) &&
          auto.disposition(task, turn, parsed, false);
        if (accepted) {
          this.host
            .clusters()
            .acceptReasoningResponse(
              taskId,
              turn.reasoningAdvisory.consumer,
              turn.reasoningAdvisory.workUnitId,
              parsed!,
              turn.responseArtifactHash!,
            );
          this.host
            .clusters()
            .setReasoningWait(
              taskId,
              turn.reasoningAdvisory.consumer,
              null,
              turn.reasoningAdvisory.workUnitId,
            );
        } else auto.rejectResponse(task, turn, 'REASONING_DISPOSITION_REQUIRED');
      }
      if (task.status === 'RUNNING' && run.state === 'ACTIVE') {
        task.status = 'READY';
        task.stopReason = null;
      }
      this.store.putRecord('user-state', taskId, state);
      this.host.save(task, 'ScopedReasoningResponseObserved', {
        turnId: turn.id,
        consumer: turn.reasoningAdvisory.consumer,
      });
      return true;
    }
    if (
      turn.reasoning &&
      (!this.host.reasonings().canObserve(task, turn) ||
        this.host.op(taskId, operationId).status !== 'SUCCEEDED')
    ) {
      this.host.reasonings().observe(task, turn, parsed, facts, false);
      this.store.putRecord('user-state', taskId, state);
      this.host.save(task, 'ReasoningLateOrUnsettledStage', {
        workUnitId: turn.reasoning!.workUnitId,
        turnId: turn.id,
      });
      return true;
    }
    if (
      turn.reasoning &&
      this.host.reasonings().selected(taskId, turn.reasoning!.consumer?.scopeId ?? 'root')
        ?.origin === 'AUTO' &&
      parsed &&
      ['tool', 'recall'].includes(parsed.kind)
    ) {
      this.host.reasonings().observe(task, turn, parsed, facts, true);
      this.store.putRecord('user-state', taskId, state);
      this.host.save(task, 'AutoReasoningForbiddenAction', { turnId: turn.id });
      return true;
    }
    if (turn.reasoningAdvisory) {
      if (!this.host.reasonings().auto().canObserve(task, turn)) {
        this.store.putRecord('user-state', taskId, state);
        this.host.save(task, 'StaleAutomaticAdviceResponse', { turnId: turn.id });
        return true;
      }
      if (
        this.host.op(taskId, operationId).status !== 'SUCCEEDED' ||
        !['KNOWN', 'UNPRICED'].includes(facts.billing.status) ||
        !this.host.reasonings().auto().disposition(task, turn, parsed)
      ) {
        run.state = 'STOPPED';
        run.reason =
          this.host.op(taskId, operationId).status === 'UNKNOWN'
            ? 'UNKNOWN_EFFECT_OR_BILL'
            : 'REASONING_DISPOSITION_REQUIRED';
        task.status = 'BLOCKED';
        task.stopReason = run.reason;
        this.store.putRecord('user-run', run.id, run);
        this.store.putRecord('user-state', taskId, state);
        this.host.save(task, 'AutomaticAdviceResponseRejected', { turnId: turn.id });
        return true;
      }
    } else if (!turn.reasoning && parsed?.reasoningDisposition) {
      run.state = 'STOPPED';
      run.reason = 'REASONING_ADVISORY_FRAME_REQUIRED';
      task.status = 'BLOCKED';
      task.stopReason = run.reason;
      this.store.putRecord('user-run', run.id, run);
      this.store.putRecord('user-state', taskId, state);
      this.host.save(task, 'UnboundAutomaticAdviceDisposition', { turnId: turn.id });
      return true;
    }
    return false;
  }
  private feedback(ctx: UserResultContext): boolean {
    const { taskId, operationId, task, state, turn, run, parsed } = ctx;
    if (parsed?.readingAnalyses)
      new ContextReadingAuthority(this.store).analyze(operationId, parsed.readingAnalyses);
    if (!turn.reasoning && (parsed?.memoryApplications || parsed?.memoryFeedback))
      new MemoryFeedbackAuthority(this.store, this.artifacts).apply(
        task,
        null,
        operationId,
        parsed.memoryApplications ?? [],
        parsed.memoryFeedback ?? [],
      );
    if (parsed?.memoryUpdates && !turn.reasoning)
      new TaskMemoryAuthority(this.store, this.artifacts).apply(
        task,
        null,
        operationId,
        parsed.memoryUpdates,
      );
    if (parsed?.procedureDeclines && !turn.reasoning)
      new ProcedureAuthority(this.store, this.artifacts).decline(
        task,
        null,
        operationId,
        parsed.procedureDeclines,
      );
    if (parsed?.procedureProposals && !turn.reasoning)
      new ProcedureAuthority(this.store, this.artifacts).propose(
        task,
        null,
        operationId,
        parsed.procedureProposals,
      );
    if (parsed?.experienceActions && !turn.reasoning)
      new ProjectMemoryAuthority(this.store, this.artifacts).apply(
        task,
        null,
        operationId,
        parsed.experienceActions,
      );
    if (parsed && !turn.reasoning) {
      try {
        new WorkPlanAuthority(this.store, this.artifacts).receive(task, null, operationId, parsed);
      } catch (error) {
        this.stop(ctx, error instanceof HoraeError ? error.code : 'WORK_PLAN_INVALID', 'BLOCKED');
        this.store.putRecord('user-run', run.id, run);
        this.store.putRecord('user-state', taskId, state);
        this.host.save(task, 'WorkCoordinationRejected', {
          operationId,
          reason: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
    }
    return false;
  }
  private reasoningStage(ctx: UserResultContext, rejectedTool: boolean): void {
    const { taskId, facts, task, state, turn, run, parsed } = ctx;
    const recallValid = validResultRecall(this.store, this.host, ctx);
    this.host.reasonings().observe(task, turn, parsed, facts, rejectedTool, recallValid);
    if (task.status === 'RUNNING' && run.state === 'ACTIVE') {
      task.status = 'READY';
      task.stopReason = null;
    }
    this.store.putRecord('user-state', taskId, state);
    this.host.save(task, 'ReasoningStageObserved', {
      workUnitId: turn.reasoning!.workUnitId,
      turnId: turn.id,
    });
    return;
  }
  private settleDisposition(
    ctx: UserResultContext,
    rejectedTool: boolean,
    targetBlocked: boolean,
  ): void {
    const {
      messageId,
      parseLevel,
      taskId,
      operationId,
      facts,
      task,
      turn,
      run,
      parsed,
      responseText,
      degraded,
    } = ctx;
    if (
      this.host.op(taskId, operationId).status === 'UNKNOWN' ||
      task.stopReason === 'UNKNOWN_EFFECT_OR_BILL'
    )
      this.stop(ctx, 'UNKNOWN_EFFECT_OR_BILL', 'BLOCKED');
    else if (this.host.costBoundViolated(taskId)) this.stop(ctx, 'COST_BOUND_EXCEEDED', 'BLOCKED');
    else if (facts.requestRejected) this.stop(ctx, 'MODEL_REQUEST_REJECTED', 'READY');
    else if (targetBlocked) this.stop(ctx, 'FILE_DELIVERY_UNVERIFIED', 'READY');
    else if (ctx.fileCheck?.ask) {
      this.store.putRecord('user-question', taskId, {
        taskId,
        questionId: turn.id,
        createdAt: new Date().toISOString(),
        question: fileAccessQuestion(ctx.fileCheck),
      });
      this.stop(ctx, 'NEEDS_INPUT', 'READY');
    } else if (ctx.fileCheck && !ctx.fileCheck.retry)
      this.stop(
        ctx,
        ctx.fileCheck.read ? 'FILE_READ_UNVERIFIED' : 'FILE_DELIVERY_UNVERIFIED',
        'READY',
      );
    else if ((ctx.recovery || ctx.fileCheck?.retry) && !rejectedTool) {
      task.status = 'READY';
      task.stopReason = run.reason = null;
    } else if (
      ctx.toolProtocolError ||
      (facts.terminal && !facts.hasErrors && ['truncated', 'refusal'].includes(facts.reason))
    ) {
      if (run.state === 'PAUSING') {
        run.state = 'PAUSED';
        task.stopReason = run.reason = 'USER_PAUSED';
        task.status = 'READY';
      } else {
        const reason = ctx.toolProtocolError
          ? 'MODEL_TOOL_PROTOCOL_ERROR'
          : facts.contextWindowExceeded
            ? 'MODEL_CONTEXT_WINDOW_EXCEEDED'
            : facts.reason === 'truncated'
              ? 'MODEL_OUTPUT_TRUNCATED'
              : 'MODEL_REFUSAL';
        this.stop(ctx, reason, 'READY');
      }
    } else if (!messageId && (!parsed || parsed.kind === 'candidate'))
      this.stop(ctx, 'INVALID_PROPOSAL', 'BLOCKED');
    else if (parsed === null) {
      if (!degraded) this.stop(ctx, 'INVALID_PROPOSAL', 'BLOCKED');
      else {
        /*
         * A plain answer ends the turn like any other delivery.
         *
         * Leaving the run ACTIVE here used to keep the controller asking for
         * another turn after the model had already answered, burning the whole
         * step allowance on an invisible loop. The next message starts a new run.
         */
        if (run.state === 'PAUSING') {
          run.state = 'PAUSED';
          run.reason = 'USER_PAUSED';
        } else if (run.state === 'ACTIVE') {
          run.state = 'STOPPED';
          run.reason = 'DELIVERED';
        }
        task.status = 'READY';
        task.stopReason = run.state === 'PAUSED' ? 'USER_PAUSED' : null;
        this.store.appendEvent({
          taskId,
          type: 'TurnDegraded',
          payload: {
            turnId: turn.id,
            operationId,
            level: 'unparsed-prose',
            parseLevel,
            messageId,
            characters: responseText.length,
          },
        });
      }
    } else if (rejectedTool && !facts.nativeCompletionHash)
      this.stop(ctx, 'TOOL_POLICY_DENIED', 'BLOCKED');
    else this.applyParsed(ctx);
  }
  private applyParsed(ctx: UserResultContext) {
    const { operationId, taskId, facts, task, state, turn, messageId } = ctx;
    const parsed = ctx.parsed!;
    const proposalHash = rootProposalHash(parsed, ctx.refusedBatch);
    state.repeatedProposals =
      state.lastProposalHash === proposalHash ? state.repeatedProposals + 1 : 1;
    state.lastProposalHash = proposalHash;
    if ([3, 5, 8].includes(state.repeatedProposals))
      this.store.appendEvent({
        taskId,
        type: 'RepeatedProposalReminder',
        payload: {
          turnId: turn.id,
          operationId,
          repeats: state.repeatedProposals,
          kind: parsed.kind,
        },
      });
    if (parsed.kind === 'candidate' && turn.collaboration?.phase !== 'REVIEW')
      new CandidateAuthority(this.store, this.artifacts).propose(task, {
        turnId: turn.id,
        operationId,
        artifactHash: facts.candidateArtifactHash!,
        workspaceRevisionHash: this.host.workspace(taskId)?.revisionHash ?? null,
        dossierRef: parsed.researchDossierRef ?? null,
      });
    state.frontier = resultFrontier(ctx, this.host, this.store, this.artifacts);
    state.frontierSourceMessageId = messageId;
    task.frontier = state.frontier;

    const invalidRecall = !applyResultRecall(this.store, this.host, ctx);
    this.disposition(ctx, invalidRecall);
  }
  private disposition(ctx: UserResultContext, invalidRecall: boolean) {
    const { taskId, operationId, facts, task, state, turn, run } = ctx;
    const parsed = ctx.parsed!;
    if (invalidRecall) this.stop(ctx, 'CONTEXT_REFERENCE_INVALID', 'BLOCKED');
    else if (
      pendingArchitectureSwitch(this.store, task.id) &&
      ['cluster', 'request_reasoning'].includes(parsed.kind)
    ) {
      this.store.appendEvent({
        taskId,
        type: 'RuntimeSwitchActionDeferred',
        payload: { operationId, artifactHash: facts.candidateArtifactHash },
      });
    } else if (parsed.kind === 'request_reasoning') {
      const consumer = this.host.reasoningConsumer(taskId, 'root')!.consumer;
      const result = this.host
        .reasonings()
        .auto()
        .request(taskId, 'root', consumer.epoch, turn.id, parsed);
      if (result.started || !parsed.requestReasoning?.dialogue) delete state.lastReasoningRejection;
      else {
        state.lastReasoningRejection = {
          turnId: turn.id,
          runId: run.id,
          ordinal: turn.ordinal,
          premiseVersion: consumer.premiseVersion,
          policyRevision: this.host.reasonings().auto().policy(taskId).revision,
          reason: result.reason,
        };
      }
      this.store.appendEvent({
        taskId,
        type: 'RootReasoningRequested',
        payload: { turnId: turn.id, ...result },
      });
      Object.assign(task, this.host.task(taskId));
    } else if (parsed.kind === 'cluster') {
      const plan = this.host.clusters().plan(taskId);
      try {
        if (!plan) this.host.fail('CLUSTER_REQUIRED', 'Configure a cluster before dispatching');
        this.host.clusters().action(
          {
            id: 'root-cluster-' + turn.id,
            taskId,
            planId: plan.id,
            ownerEpoch: task.ownerEpoch,
            scopeId: 'root',
            scopeEpoch: plan.revision,
            action: parsed.cluster,
          },
          true,
          { kind: 'ROOT_MODEL', turnId: turn.id, operationId },
        );
        Object.assign(task, this.host.task(taskId));
      } catch (error) {
        this.stop(
          ctx,
          error instanceof HoraeError ? error.code : 'CLUSTER_PROTOCOL_ERROR',
          'BLOCKED',
        );
      }
    } else if (parsed.kind === 'candidate' && this.host.clusters().unresolved(taskId).length) {
      state.candidate = null;
      task.status = 'READY';
      task.stopReason = 'CLUSTER_INTEGRATION_REQUIRED';
    } else if (
      parsed.kind === 'candidate' &&
      new IntegrationAuthority(this.store, this.artifacts).required(
        task,
        this.host.workspace(taskId)?.revisionHash ?? null,
      )
    ) {
      state.candidate = null;
      task.status = 'READY';
      task.stopReason = 'INTEGRATION_VALIDATION_REQUIRED';
    } else if (
      parsed.kind === 'candidate' &&
      new WorkPlanAuthority(this.store, this.artifacts).deliveryGaps(task).length
    ) {
      state.candidate = null;
      task.status = 'READY';
      task.stopReason = 'ROOT_OBLIGATION_UNCLOSED';
    } else if (
      parsed.kind === 'candidate' &&
      new CoordinationValidationAuthority(this.store, this.artifacts).checks(
        task,
        new CandidateAuthority(this.store, this.artifacts)
          .versions(task.id)
          .find((c) => c.operationId === operationId && c.scopeId === null),
      ).missing.length
    ) {
      state.candidate = null;
      task.status = 'READY';
      task.stopReason = 'COMPOSITION_VALIDATION_REQUIRED';
    } else if (parsed.kind === 'candidate') {
      /*
       * A delivered result ends the turn; nothing waits for a person.
       *
       * This used to park the task in VERIFYING until a human-review receipt
       * arrived, which turned every chat reply into a dead end. The message is
       * already recorded above; the next message starts a fresh run.
       */
      this.stop(ctx, 'DELIVERED', 'READY');
      task.stopReason = null;
    } else if (parsed.kind === 'needs_input') {
      if (parsed.question)
        this.store.putRecord('user-question', taskId, {
          taskId,
          questionId: turn.id,
          question: parsed.question,
          createdAt: new Date().toISOString(),
        });
      this.stop(ctx, 'NEEDS_INPUT', 'READY');
    } else if (state.repeatedProposals >= 12)
      // A duplicate proposal is a nudge, not a verdict: the reference
      // implementations remind at 3/5/8 and only stop around the twelfth. Even
      // then the task stays READY - a loop is not a decision a person must make.
      this.stop(ctx, 'REPEATED_PROPOSAL', 'READY');
    else if (remainingReasoningSteps(run) <= 0) this.stop(ctx, 'STEP_LIMIT', 'READY');
    else {
      if (run.state === 'PAUSING') {
        run.state = 'PAUSED';
        run.reason = 'USER_PAUSED';
      }
      task.status = run.state === 'STOPPED' ? task.status : 'READY';
      if (run.state !== 'STOPPED') task.stopReason = run.state === 'PAUSED' ? 'USER_PAUSED' : null;
    }
  }
  private stop(ctx: UserResultContext, reason: string, status: Task['status']) {
    const { task, run } = ctx;
    if (reason === 'STEP_LIMIT' || reason === 'INPUT_QUEUED')
      this.host.clusters().yieldUnreleased(task, reason);
    run.state = 'STOPPED';
    run.reason = reason;
    task.status = status;
    task.stopReason = reason;
  }
}
