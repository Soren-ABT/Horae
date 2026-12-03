import { CoordinationValidationAuthority } from './coordination-validation.js';
import { isReportWork } from './report-work-message.js';
import { mixedIssuedDialogueText } from './native-dialogue-text.js';
import {
  attributionOfferCurrent,
  correctAttribution,
  unsupportedIssuedAttribution,
} from './native-dialogue-attribution.js';
import { WorkPlanAuthority } from './work-plan.js';
import { pendingArchitectureSwitch } from './runtime-switch.js';

import { ProjectMemoryAuthority } from './project-memory.js';
import { MemoryFeedbackAuthority } from './memory-feedback.js';

import { ProcedureAuthority } from './procedure-state.js';

import { IntegrationAuthority } from './integration-state.js';
import { TaskMemoryAuthority } from './context-runtime.js';

import { CandidateAuthority } from './candidate-state.js';

import { randomUUID } from 'node:crypto';
import {
  issuedDirectedReport,
  validDialogueUse,
  recordDialogueUse,
} from './reasoning-dialogue-reports.js';
import { remainingReasoningSteps } from '../../contracts/src/reasoning-run-allowance.js';

import { parseEnvelope, type ParseLevel } from './proposal-parse.js';

import { ContextReadingAuthority } from './context-reading.js';
import { recordConsumerInputExposure } from './directed-dialogue-consumer-input.js';

import { rootProposalHash } from './reasoning-auto.js';

import { HoraeError, type Task } from '../../contracts/src/index.js';

import { ArtifactStore, type Store } from '../../storage/src/index.js';

import {
  WorkProposalSchema,
  USER_TASK_LIMITS,
  type UserMessageRecord,
  type WorkProposal,
} from '../../contracts/src/user-task.js';

import { applyResultRecall, validResultRecall } from './user-result-recall.js';
import { settleGoalProgress } from './session-goal-accounting.js';
import { taskLedgerBudget } from './task-read-ledger.js';

import type { UserResultContext, UserResultPort, ModelResultFacts } from './user-result-types.js';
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
    const completedReportReply =
      facts.reason === 'complete' ||
      (facts.reason === 'tool_calls' &&
        !!facts.nativeCompletionHash &&
        parsed?.kind === 'candidate' &&
        !!parsed.dialogueUse);
    const truncatedReport =
      turn.dialogueReportWorkUnitId &&
      facts.reason === 'truncated' &&
      !facts.nativeCompletionHash &&
      operation.status === 'FAILED' &&
      operation.effectOutcome === 'FAILED' &&
      operation.actualCost !== null;
    if (
      (report ||
        turn.duringDialogue ||
        turn.dialogueReportWorkUnitId ||
        turn.legacyDialogueReportWorkUnitId) &&
      !messageId &&
      facts.terminal &&
      !facts.hasErrors &&
      (truncatedReport || (completedReportReply && operation.status === 'SUCCEEDED')) &&
      facts.billing.status !== 'UNKNOWN' &&
      task.stopReason !== 'UNKNOWN_EFFECT_OR_BILL' &&
      !this.host.costBoundViolated(task.id)
    ) {
      if (run.state === 'PAUSING') {
        run.state = 'PAUSED';
        task.stopReason = run.reason = 'USER_PAUSED';
        task.status = 'READY';
      } else if (run.state === 'ACTIVE') {
        task.status = 'READY';
        task.stopReason = null;
        const rejectedReceipt =
          turn.dialogueReportWorkUnitId &&
          (!parsed || parsed.kind === 'candidate') &&
          (!report || !validDialogueUse(report, parsed));
        const retryReport = truncatedReport || rejectedReceipt;
        if (
          retryReport &&
          (!report ||
            report.sourceRunId !== run.id ||
            report.workUnitId !== turn.dialogueReportWorkUnitId)
        ) {
          this.stop(ctx, 'REASONING_SOURCE_CHANGED', 'READY');
        } else if (retryReport && report) {
          const directed = report.dialogue!.directed!;
          const retryTurn = truncatedReport ? 'outputRetryTurnId' : 'receiptRetryTurnId';
          if (remainingReasoningSteps(run) <= 0) this.stop(ctx, 'STEP_LIMIT', 'READY');
          else if (taskLedgerBudget(this.store, task).available < operation.reserve)
            this.stop(ctx, 'BUDGET_EXHAUSTED', 'BUDGET_EXHAUSTED');
          else if (directed[retryTurn]) {
            run.state = 'PAUSED';
            task.stopReason = run.reason = truncatedReport
              ? 'REASONING_REPORT_OUTPUT_LIMIT'
              : 'REASONING_REPORT_RECEIPT_LIMIT';
          } else {
            directed[retryTurn] = turn.id;
            report.revision++;
            this.store.putRecord('reasoning-work-unit', report.workUnitId, report);
            run.reason = truncatedReport
              ? 'REASONING_REPORT_OUTPUT_RETRY'
              : 'REASONING_REPORT_USE_REQUIRED';
          }
        } else {
          run.reason = report
            ? 'REASONING_REPORT_USE_REQUIRED'
            : turn.dialogueReportWorkUnitId || turn.legacyDialogueReportWorkUnitId
              ? 'REASONING_SOURCE_CHANGED'
              : 'REASONING_DISCUSSION_PENDING';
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
    toolProposals.recordNativeRefusals(task, turn, operationId, facts);
    const rejectedTool = toolProposals.admit(task, turn, operationId, parsed, facts);
    if (turn.reasoning) {
      this.reasoningStage(ctx, rejectedTool);
      return;
    }
    this.settleDisposition(ctx, rejectedTool);
    if (
      report &&
      run.reason === 'DELIVERED' &&
      messageId &&
      parsed?.kind === 'candidate' &&
      parsed.dialogueUse
    ) {
      recordDialogueUse(this.store, report, turn.id, parsed.dialogueUse);
    }
    settleGoalProgress(this.store, taskId, operationId, run, parsed?.goalProgress, messageId);
    this.store.putRecord('user-run', run.id, run);
    this.store.putRecord('user-state', taskId, state);
    this.host.save(task, 'UserProposalRecorded', {
      turnId: turn.id,
      operationId,
      messageId,
      kind: parsed?.kind ?? (degraded ? 'answer' : 'invalid'),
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
      const outcome = parseEnvelope(
        this.artifacts.read(facts.candidateArtifactHash).toString('utf8'),
        (value) => WorkProposalSchema.safeParse(value),
      );
      parseLevel = outcome.level;
      proposal = outcome.ok ? (outcome.value ?? null) : null;
    }
    const valid =
      proposal !== null &&
      facts.terminal &&
      !facts.hasErrors &&
      (facts.reason === 'complete' ||
        (!!facts.nativeCompletionHash && ['tool_calls', 'continuation'].includes(facts.reason)));
    const parsed = valid ? proposal : null;
    turn.proposalKind = parsed?.kind ?? null;
    this.store.putRecord('user-turn', turn.id, turn);
    const responseText =
      parsed?.message ??
      (facts.responseArtifactHash
        ? this.artifacts.read(facts.responseArtifactHash).toString('utf8')
        : '');
    const completeNativeText =
      !!facts.nativeCompletionHash &&
      facts.terminal &&
      !facts.hasErrors &&
      facts.reason === 'complete';
    const mixedDialogueRequest =
      !parsed &&
      completeNativeText &&
      !turn.reasoning &&
      !turn.reasoningAdvisory &&
      !turn.collaboration &&
      mixedIssuedDialogueText(this.artifacts, turn, responseText);
    const unsupportedAttribution =
      (!parsed || (parsed.kind === 'candidate' && !parsed.dialogueUse)) &&
      completeNativeText &&
      unsupportedIssuedAttribution(this.store, this.artifacts, turn, responseText, (offer) =>
        attributionOfferCurrent(this.host, taskId, offer),
      );
    const degraded =
      !parsed && !mixedDialogueRequest && !unsupportedAttribution && responseText.trim().length > 0;
    let messageId: string | null = null;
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
      facts.paymentRequired ||
      mixedDialogueRequest ||
      unsupportedAttribution ||
      staleReport ||
      ((!parsed || parsed.kind === 'candidate') &&
        (turn.duringDialogue || (report && !validDialogueUse(report, parsed))));
    if (!omitMessage && state.nextMessageSequence <= USER_TASK_LIMITS.messages) {
      const text = responseText === '' ? '本轮没有收到可用的模型回复。' : responseText;
      const artifact = this.artifacts.put(text);
      const message: UserMessageRecord = {
        ...(parsed && isReportWork(parsed.kind, turn) ? { internal: true } : {}),
        ...(turn.reasoning
          ? { reasoningWorkUnitId: turn.reasoning!.workUnitId }
          : turn.reasoningAdvisory?.consumer?.scopeId &&
              turn.reasoningAdvisory.consumer.scopeId !== 'root'
            ? { reasoningWorkUnitId: turn.reasoningAdvisory.workUnitId }
            : {}),
        id: randomUUID(),
        taskId,
        sequence: state.nextMessageSequence++,
        role: 'assistant',
        inputVersion: turn.inputVersion,
        contractVersion: turn.contractVersion,
        artifactHash: artifact.hash,
        operationId,
        turnId: turn.id,
        kind:
          parsed?.kind === 'candidate'
            ? 'answer'
            : (parsed?.kind ?? (degraded ? 'answer' : 'invalid')),
      };
      this.store.putRecord('user-message', message.id, message);
      messageId = message.id;
    }
    return {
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
      mixedDialogueRequest,
      unsupportedAttribution,
      messageId,
    };
  }
  private reasoningGuard(ctx: UserResultContext): boolean {
    const { taskId, operationId, facts, task, state, turn, run, parsed } = ctx;
    if (ctx.unsupportedAttribution) {
      correctAttribution(ctx, this.store, this.host, (reason, status) =>
        this.stop(ctx, reason, status),
      );
      return true;
    }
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
  private settleDisposition(ctx: UserResultContext, rejectedTool: boolean): void {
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
      (!messageId &&
        turn.dialogueReportWorkUnitId &&
        task.stopReason === 'UNKNOWN_EFFECT_OR_BILL') ||
      (ctx.mixedDialogueRequest &&
        (facts.billing.status === 'UNKNOWN' || task.stopReason === 'UNKNOWN_EFFECT_OR_BILL'))
    )
      this.stop(ctx, 'UNKNOWN_EFFECT_OR_BILL', 'BLOCKED');
    else if (this.host.costBoundViolated(taskId)) this.stop(ctx, 'COST_BOUND_EXCEEDED', 'BLOCKED');
    else if (ctx.mixedDialogueRequest) {
      if (run.state === 'ACTIVE' || run.state === 'PAUSING') {
        run.reason = run.state === 'PAUSING' ? 'USER_PAUSED' : 'REASONING_DIALOGUE_REQUEST_IN_TEXT';
        run.state = 'PAUSED';
        task.status = 'READY';
        task.stopReason = run.reason;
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
    const proposalHash = rootProposalHash(parsed);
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
    const collaborationOutcome = this.host.collaborationProposal(
      task,
      turn,
      parsed,
      facts.candidateArtifactHash!,
    );
    if (turn.collaboration?.phase !== 'REVIEW') {
      state.frontier = parsed.frontier;
      state.frontierSourceMessageId = messageId;
      task.frontier = parsed.frontier;
    }
    if (collaborationOutcome === 'CONTINUE') state.candidate = null;
    const invalidRecall = !applyResultRecall(this.store, this.host, ctx);
    this.disposition(ctx, collaborationOutcome, invalidRecall);
  }
  private disposition(
    ctx: UserResultContext,
    collaborationOutcome: 'CONTINUE' | 'COMPLETE' | 'ERROR' | null,
    invalidRecall: boolean,
  ) {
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
    } else if (collaborationOutcome === 'ERROR')
      this.stop(ctx, 'COLLABORATION_PROTOCOL_ERROR', 'BLOCKED');
    else if (parsed.kind === 'candidate' && this.host.clusters().unresolved(taskId).length) {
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
      collaborationOutcome !== 'CONTINUE' &&
      new WorkPlanAuthority(this.store, this.artifacts).deliveryGaps(task).length
    ) {
      state.candidate = null;
      task.status = 'READY';
      task.stopReason = 'ROOT_OBLIGATION_UNCLOSED';
    } else if (
      parsed.kind === 'candidate' &&
      collaborationOutcome !== 'CONTINUE' &&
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
    } else if (parsed.kind === 'candidate' && collaborationOutcome !== 'CONTINUE') {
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
