import { canonicalJson, HoraeError, type Operation, type Task } from '../../contracts/src/index.js';
import type { ClusterTurn } from '../../contracts/src/cluster.js';
import { mentionsDialogueNumber } from './directed-dialogue-witness.js';
import type {
  ReasoningWorkUnit,
  ReasoningAutoTrigger,
} from '../../contracts/src/reasoning-assist.js';
import type { UserTurnRecord, WorkProposal } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { returnedReasoningReportIds } from '../../storage/src/reasoning-history-page.js';
export { issuedDirectedReport } from '../../storage/src/reasoning-history-page.js';
import type { ReasoningHost } from './reasoning-state.js';
import {
  projectDirectedReport,
  reportStageReservations,
  unresolvedStageRefs,
} from './directed-dialogue-report.js';
import {
  REPORT_OUTPUT_RETRY_GUIDANCE,
  reportReplyProblems,
  type ReportReplyProblem,
} from './reasoning-dialogue-prompts.js';
import { consumerInputExposure, unreadConsumerInputs } from './directed-dialogue-consumer-input.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';
import {
  DirectedDialogueVersion,
  usesDialogueEvidence,
  type DialogueReport,
} from '../../contracts/src/reasoning-dialogue.js';
import { representativeRoutes } from './directed-dialogue-evidence.js';
import { nativeReviewReceiptProblem } from './native-report-receipt.js';
import type { ModelResultFacts } from './user-result-types.js';

interface ReportSources {
  fresh(unit: ReasoningWorkUnit, task: Task): boolean;
  assertCurrent(task: Task, unit: ReasoningWorkUnit): void;
}

/** Selects sealed reports for ordinary turns without extending reasoning execution authority. */
export class ReasoningDialogueReports {
  constructor(
    private readonly store: Pick<Store, 'getRecord' | 'db'>,
    private readonly artifacts: Pick<ArtifactStore, 'read'>,
    private readonly host: Pick<ReasoningHost, 'state' | 'run' | 'root' | 'revisionHash'>,
    private readonly sources: ReportSources,
  ) {}

  private canDeliver(previousTurnId?: string) {
    if (!previousTurnId) return true;
    const turn =
      this.store.getRecord<UserTurnRecord>('user-turn', previousTurnId) ??
      this.store.getRecord<ClusterTurn>('cluster-turn', previousTurnId);
    if (!turn) return false;
    const operation = this.store.getRecord<Operation>('operation', turn.operationId);
    return operation?.status === 'CANCELLED' && operation.effectOutcome === null;
  }

  private deliverable(unit: ReasoningWorkUnit, scopeId: string) {
    return (
      unit.state === 'RETURNED' &&
      !!unit.dialogue?.reportArtifactHash &&
      (unit.consumer?.scopeId ?? 'root') === scopeId &&
      this.canDeliver(unit.dialogue.deliveredTurnId)
    );
  }

  private sourcesCurrent(task: Task, unit: ReasoningWorkUnit) {
    try {
      this.sources.assertCurrent(task, unit);
      return true;
    } catch (error) {
      if (error instanceof HoraeError) return false;
      throw error;
    }
  }

  private previousNativeProblem(
    turn: UserTurnRecord | ClusterTurn,
    report: DialogueReport,
    identity: { workUnitId: string; reportArtifactHash: string },
  ) {
    if (report.stage?.state !== 'READY' || report.stage.proposal.actionKind !== 'REVIEW') return;
    const facts = this.store.getRecord<ModelResultFacts>('model-result', turn.operationId);
    if (
      !facts?.terminal ||
      facts.hasErrors ||
      facts.reason !== 'complete' ||
      !facts.responseArtifactHash
    )
      return;
    try {
      const frozen = JSON.parse(this.artifacts.read(turn.requestArtifactHash).toString('utf8'));
      if (
        frozen.kind !== 'model-text-request' ||
        frozen.turnId !== turn.id ||
        frozen.taskId !== turn.taskId ||
        !frozen.request?.native
      )
        return;
      const original = this.artifacts.read(facts.responseArtifactHash).toString('utf8');
      const key = nativeReviewReceiptProblem(frozen.request, original, report, identity);
      if (key) return reportReplyProblems[key];
    } catch {
      // Incomplete retained observations keep the normal recovery instructions.
    }
  }

  private readReport(unit: ReasoningWorkUnit) {
    const { outcome, reportArtifactHash } = unit.dialogue ?? {};
    const original = reportArtifactHash
      ? this.artifacts.read(reportArtifactHash).toString('utf8')
      : null;
    if (
      !reportArtifactHash ||
      (outcome?.kind !== 'CONVERGED' && outcome?.kind !== 'LIMITED') ||
      original === null ||
      original !== canonicalJson(outcome.report)
    )
      throw new HoraeError(
        'REASONING_CONFIG_CONFLICT',
        'The proposed handoff differs from the stored report',
      );
    const last = unit.dialogue?.directed?.issuedTurnId;
    let offset: number | undefined;
    let previousReplyProblem: ReportReplyProblem | undefined;
    if (last) {
      const turn =
        this.store.getRecord<UserTurnRecord>('user-turn', last) ??
        this.store.getRecord<ClusterTurn>('cluster-turn', last);
      if (turn?.status === 'SETTLED' && turn.responseArtifactHash) {
        const op = this.store.getRecord<Operation>('operation', turn.operationId);
        if (op?.status === 'SUCCEEDED') {
          let value: unknown;
          try {
            value = JSON.parse(this.artifacts.read(turn.responseArtifactHash).toString('utf8'));
          } catch {
            value = null;
          }
          const proposal = WorkProposalSchema.safeParse(value);
          if (!proposal.success) previousReplyProblem = reportReplyProblems.invalidProposal;
          else if (proposal.data.kind === 'candidate')
            previousReplyProblem = dialogueUseProblem(unit, proposal.data);
          if (
            previousReplyProblem === reportReplyProblems.invalidProposal ||
            previousReplyProblem === reportReplyProblems.mismatchedReceipt
          )
            previousReplyProblem =
              this.previousNativeProblem(turn, outcome.report, {
                workUnitId: unit.workUnitId,
                reportArtifactHash,
              }) ?? previousReplyProblem;
          const read =
            proposal.success && proposal.data.kind === 'progress'
              ? proposal.data.readDialogueReport
              : undefined;
          if (
            read?.workUnitId === unit.workUnitId &&
            read.reportArtifactHash === reportArtifactHash
          )
            offset = read.offset;
        }
      }
    }
    const shown = unit.dialogue?.directed
      ? projectDirectedReport(outcome.report, original, offset)
      : { report: outcome.report };
    const tracking = unit.dialogue?.directed?.consumerInputRead;
    const page = 'page' in shown ? shown.page : undefined;
    return {
      workUnitId: unit.workUnitId,
      reportArtifactHash,
      ...shown,
      ...(previousReplyProblem ? { previousReplyProblem } : {}),
      ...(unit.dialogue?.directed?.outputRetryTurnId
        ? ({ replyGuidance: REPORT_OUTPUT_RETRY_GUIDANCE } as const)
        : {}),
      ...(page && tracking?.reportArtifactHash === reportArtifactHash
        ? {
            page: {
              ...page,
              unreadInputIds: unreadConsumerInputs(
                outcome.report,
                consumerInputExposure(outcome.report, original, shown, tracking),
              ),
            },
          }
        : {}),
    };
  }

  /** Bind the completed report while the previous input still owns it. */
  continuationReportId(task: Task) {
    const runId = this.host.state(task.id).runId;
    if (!runId) return undefined;
    const run = this.host.run(runId, task.id);
    if (run.state !== 'STOPPED' || !run.reasoningOnlyWorkUnitId) return undefined;
    const unit = this.store.getRecord<ReasoningWorkUnit>(
      'reasoning-work-unit',
      run.reasoningOnlyWorkUnitId,
    );
    if (
      unit?.taskId === task.id &&
      !unit.dialogue?.directed &&
      unit.origin === 'MANUAL' &&
      unit.sourceRunId === run.id &&
      this.deliverable(unit, 'root') &&
      this.sources.fresh(unit, task) &&
      this.sourcesCurrent(task, unit)
    )
      return unit.workUnitId;
    return undefined;
  }

  continuedReport(task: Task, workUnitId?: string) {
    const id = this.host.state(task.id).continuedDialogueReportId;
    if (!id || (workUnitId && id !== workUnitId)) return null;
    const unit = this.store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', id);
    if (
      unit?.taskId !== task.id ||
      unit.dialogue?.directed ||
      unit.state !== 'RETURNED' ||
      !unit.dialogue?.reportArtifactHash ||
      unit.origin !== 'MANUAL' ||
      (unit.consumer?.scopeId ?? 'root') !== 'root' ||
      unit.inputVersion + 1 !== task.inputVersion ||
      unit.ownerEpoch + 1 !== task.ownerEpoch ||
      unit.contractVersion !== task.contractVersion ||
      unit.authorizationVersion !== task.authorizationVersion ||
      unit.sourceRevisionHash !== this.host.revisionHash(task) ||
      canonicalJson(unit.rootModelBinding ?? unit.slot.modelBinding) !==
        canonicalJson(this.host.root(task.id).modelBinding)
    )
      return null;
    const run = this.host.run(unit.sourceRunId, unit.taskId);
    return run.reasoningOnlyWorkUnitId === unit.workUnitId &&
      run.state === 'STOPPED' &&
      this.sourcesCurrent(task, unit)
      ? unit
      : null;
  }

  selectForConsumer(task: Task, scopeId = 'root') {
    const { runId } = this.host.state(task.id);
    if (!runId || this.host.run(runId, task.id).reasoningOnlyWorkUnitId) return null;
    for (const { id } of returnedReasoningReportIds(this.store, task.id, runId, scopeId)) {
      const unit = this.store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', id);
      if (
        unit &&
        this.deliverable(unit, scopeId) &&
        this.sources.fresh(unit, task) &&
        this.sourcesCurrent(task, unit)
      )
        return unit;
    }
    const continued = scopeId === 'root' ? this.continuedReport(task) : null;
    return continued && this.deliverable(continued, scopeId) ? continued : null;
  }

  forConsumer(task: Task, scopeId = 'root') {
    const unit = this.selectForConsumer(task, scopeId);
    return unit ? [this.readReport(unit)] : [];
  }
}

function stageRefsProblem(report: DialogueReport, refs: string[], scope: 'ACTION' | 'CONCLUSION') {
  const items = report.stage!.proposal.items;
  const itemRefs = new Set(items.flatMap((item) => item.refs));
  const selected = new Set(refs);
  if (refs.some((ref) => !itemRefs.has(ref))) return 'outsideItems';
  if (
    !selected.size ||
    selected.size !== refs.length ||
    items.some((item) => item.resultRef && !selected.has(item.resultRef))
  )
    return 'coverage';
  if (scope === 'ACTION') return selected.size === itemRefs.size ? undefined : 'coverage';
  const accepted = new Set(report.accepted);
  const points = report.points.filter((point) => selected.has(point.ref));
  const coversRequirements =
    refs.every((ref) => accepted.has(ref)) &&
    items.every((item) => item.refs.some((ref) => selected.has(ref))) &&
    !!report.intent?.requirements.every((_, i) =>
      points.some((p) => p.addresses?.includes('q' + (i + 1))),
    );
  return coversRequirements ? undefined : 'coverage';
}

function validStageUse(
  report: DialogueReport,
  use: NonNullable<WorkProposal['dialogueUse']>,
  message: string,
) {
  const stage = report.stage!;
  const receipt = use.stageUse;
  if (!receipt || receipt.offerTurnId !== stage.offerTurnId) return false;
  const reservations = reportStageReservations(stage);
  const known = new Set(reservations.map((r) => r.ref));
  const acknowledged = new Set(receipt.reservationRefs);
  const selected = new Set(use.refs);
  const results =
    receipt.scope === 'UNRESOLVED' ? [] : stage.proposal.items.filter((item) => item.resultRef);
  const mentions = receipt.valueMentions ?? [];
  const valuesMatch =
    mentions.length === results.length &&
    new Set(mentions.map((m) => m.requirement)).size === mentions.length &&
    results.every((item) => {
      const value = report.points.find((point) => point.ref === item.resultRef)?.result;
      const excerpt = mentions.find((mention) => mention.requirement === item.requirement)?.excerpt;
      return (
        !!value && !!excerpt && mentionsDialogueNumber(message, value.value, excerpt, value.unit)
      );
    });
  if (receipt.scope === 'UNRESOLVED') {
    if (!valuesMatch) return false;
  } else {
    const refsProblem = stageRefsProblem(report, use.refs, receipt.scope);
    if (refsProblem || !valuesMatch) {
      if (stage.state !== 'READY') return false;
      if (!refsProblem) return reportReplyProblems.valueMentions;
      if (refsProblem === 'outsideItems')
        return valuesMatch
          ? reportReplyProblems.outsideStageRefs
          : reportReplyProblems.outsideStageRefsAndValues;
      if (receipt.scope === 'ACTION')
        return valuesMatch
          ? reportReplyProblems.actionRefs
          : reportReplyProblems.actionRefsAndValues;
      return valuesMatch
        ? reportReplyProblems.conclusionRefs
        : reportReplyProblems.conclusionRefsAndValues;
    }
  }
  const deferred = stage.proposal.items.filter((item) => item.status === 'DEFERRED');
  const gaps = new Set(receipt.deferredRequirements ?? []);
  const citedRefs = new Set([
    ...selected,
    ...deferred.filter((item) => gaps.has(item.requirement)).flatMap((item) => item.refs),
  ]);
  if (
    selected.size !== use.refs.length ||
    gaps.size !== (receipt.deferredRequirements?.length ?? 0) ||
    [...gaps].some((id) => !deferred.some((item) => item.requirement === id)) ||
    acknowledged.size !== receipt.reservationRefs.length ||
    receipt.reservationRefs.some((ref) => !known.has(ref)) ||
    reservations.some(
      (r) =>
        r.impact !== 'LATER' &&
        (receipt.scope !== 'UNRESOLVED' || citedRefs.has(r.ref)) &&
        !acknowledged.has(r.ref),
    )
  )
    return false;
  if (receipt.scope === 'UNRESOLVED') {
    const unresolvedRefs = unresolvedStageRefs(report, stage);
    return (
      use.decision === 'QUALIFIED' &&
      (selected.size > 0 || gaps.size > 0) &&
      use.refs.every((ref) => unresolvedRefs.has(ref))
    );
  }
  if (
    !stage.review ||
    !!stage.unreadOffer ||
    stage.review.readiness !== 'READY' ||
    stage.review.offerTurnId !== stage.offerTurnId ||
    stage.state === 'UNCONFIRMED' ||
    reservations.some((r) => r.impact === 'BLOCKS_ACTION')
  )
    return false;
  if (
    (stage.state === 'CONDITIONAL' || report.completion === 'LIMITED') &&
    use.decision !== 'QUALIFIED'
  )
    return false;
  if (receipt.scope === 'ACTION')
    return deferred.every((item) => !item.reason || gaps.has(item.requirement));
  if (
    receipt.scope !== 'CONCLUSION' ||
    report.intent?.stageGoal !== 'DECISION' ||
    stage.proposal.actionKind !== 'APPLY' ||
    (reservations.some((r) => r.impact === 'LIMITS_CONCLUSION') && use.decision !== 'QUALIFIED') ||
    stage.state !== 'READY' ||
    report.completion !== 'CONVERGED' ||
    stage.proposal.items.some((item) => item.status !== 'ANSWERED')
  )
    return false;
  return true;
}

function assessDialogueUse(unit: ReasoningWorkUnit, proposal: WorkProposal | null) {
  const use = proposal?.dialogueUse,
    dialogue = unit.dialogue!,
    outcome = dialogue.outcome;
  if (
    !use ||
    use.workUnitId !== unit.workUnitId ||
    use.reportArtifactHash !== dialogue.reportArtifactHash ||
    (outcome?.kind !== 'CONVERGED' && outcome?.kind !== 'LIMITED')
  )
    return false;
  const refs = new Set(outcome.report.points.map((p) => p.ref));
  const knownRefs = use.refs.every((ref) => refs.has(ref));
  const inputs = outcome.report.unreviewedInputs;
  if (inputs) {
    const acknowledged = new Set(use.unreviewedInputIds);
    const tracking = dialogue.directed?.consumerInputRead;
    const unread =
      tracking && use.decision === 'QUALIFIED'
        ? unreadConsumerInputs(outcome.report, tracking.inputs)
        : [];
    const partial = new Set(use.partialInputIds);
    const note = use.partialInputNote?.trim();
    if (!knownRefs || (tracking && tracking.reportArtifactHash !== use.reportArtifactHash))
      return false;
    if (unread.length) {
      if (
        !note ||
        !proposal!.message.includes(note) ||
        partial.size !== unread.length ||
        use.partialInputIds?.length !== unread.length ||
        !unread.every((id) => partial.has(id))
      )
        return false;
    } else if (use.partialInputIds || use.partialInputNote !== undefined) return false;
    return (
      outcome.kind === 'LIMITED' &&
      use.decision !== 'USED' &&
      !use.stageUse &&
      !use.refs.length &&
      acknowledged.size === inputs.length &&
      use.unreviewedInputIds?.length === inputs.length &&
      inputs.every((m) => acknowledged.has(m.id))
    );
  }
  if (use.unreviewedInputIds || use.partialInputIds || use.partialInputNote !== undefined)
    return false;
  if (use.decision === 'SET_ASIDE') return knownRefs && !use.stageUse;
  if (outcome.report.stage) {
    const stage = validStageUse(outcome.report, use, proposal!.message);
    return stage === true ? knownRefs : stage;
  }
  if (!knownRefs || use.stageUse) return false;
  if (dialogue.version === DirectedDialogueVersion && outcome.report.intent?.stageGoal)
    return (
      outcome.kind === 'LIMITED' &&
      use.decision === 'QUALIFIED' &&
      (!refs.size || use.refs.length > 0)
    );
  if (usesDialogueEvidence(dialogue.version)) {
    const accepted = new Set(outcome.report.accepted);
    if (use.decision === 'USED' && use.refs.some((ref) => !accepted.has(ref))) return false;
    if (use.decision === 'QUALIFIED' && accepted.size && !use.refs.some((ref) => accepted.has(ref)))
      return false;
  }
  if (outcome.kind === 'LIMITED')
    return (
      use.decision === 'QUALIFIED' && (!outcome.report.accepted?.length || use.refs.length > 0)
    );
  const selected = outcome.report.points.filter(
    (p) => use.refs.includes(p.ref) && outcome.report.accepted?.includes(p.ref),
  );
  if (
    !outcome.report.intent?.requirements.every((_, i) =>
      selected.some((p) => p.addresses?.includes('q' + (i + 1))),
    )
  )
    return false;
  return (
    outcome.report.purpose !== 'EXPLORE' ||
    use.decision === 'QUALIFIED' ||
    (usesDialogueEvidence(dialogue.version)
      ? representativeRoutes(selected).length === 2
      : new Set(selected.flatMap((p) => (p.alternative ? [p.alternative.mechanism] : []))).size >=
        2)
  );
}

export function dialogueUseProblem(
  unit: ReasoningWorkUnit,
  proposal: WorkProposal,
): ReportReplyProblem | undefined {
  if (!proposal.dialogueUse) return reportReplyProblems.missingReceipt;
  const assessment = assessDialogueUse(unit, proposal);
  if (assessment === true) return;
  return assessment === false ? reportReplyProblems.mismatchedReceipt : assessment;
}

export function validDialogueUse(unit: ReasoningWorkUnit, proposal: WorkProposal | null) {
  return assessDialogueUse(unit, proposal) === true;
}

export function recordDialogueUse(
  store: Pick<Store, 'getRecord' | 'putRecord'>,
  unit: ReasoningWorkUnit,
  turnId: string,
  use: NonNullable<WorkProposal['dialogueUse']>,
) {
  unit.dialogue!.deliveredTurnId = turnId;
  unit.dialogue!.directed!.use = use;
  unit.revision++;
  store.putRecord('reasoning-work-unit', unit.workUnitId, unit);
  if (unit.autoTriggerId) {
    const trigger = store.getRecord<ReasoningAutoTrigger>(
      'reasoning-auto-trigger',
      unit.autoTriggerId,
    );
    if (
      trigger?.workUnitId === unit.workUnitId &&
      ['DIALOGUE_CONVERGED', 'DIALOGUE_LIMITED'].includes(trigger.status)
    )
      store.putRecord('reasoning-auto-trigger', trigger.id, {
        ...trigger,
        status: 'DIALOGUE_DELIVERED',
        reason: 'REASONING_DIALOGUE_DELIVERED',
      });
  }
}
