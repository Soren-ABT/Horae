import { t } from './i18n.js';
import type {
  ReasoningStage,
  ReasoningWorkUnit,
  UserReasoningView,
} from '../../../../packages/contracts/src/reasoning-assist.js';
import { dialoguePhaseLabels, reasonLabels, states, waits } from './reasoning-labels.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import {
  reasoningHistoryItem,
  missingNumericAttribution,
  type ReasoningHistoryItem,
} from '../../../../packages/contracts/src/reasoning-history-index.js';

const closed = new Set<ReasoningWorkUnit['state']>(['CANCELLED', 'FAILED', 'STALE']);
export const dialoguePurposeLabels = { DIAGNOSE: '方案诊断', EXPLORE: '路线探索' } as const;

export function readyDialogueReport(unit: ReasoningWorkUnit) {
  const dialogue = unit.dialogue;
  return dialogue?.reportArtifactHash &&
    (dialogue.outcome?.kind === 'CONVERGED' || dialogue.outcome?.kind === 'LIMITED')
    ? { report: dialogue.outcome.report, hash: dialogue.reportArtifactHash }
    : null;
}

export function dialogueSidebarStatus(unit: ReasoningWorkUnit) {
  return reasoningHistoryStatus(reasoningHistoryItem(unit));
}

export function discussionProgressLabel(unit: ReasoningWorkUnit) {
  const dialogue = unit.dialogue;
  const discussion = dialogue?.discussion;
  if (!discussion) return '';
  const completed = (discussion.completedBeforeSupplement ?? 0) + discussion.results.length;
  if (
    !completed &&
    ['PAUSED', 'FAILED'].includes(unit.state) &&
    dialogue.rounds.some((round) => round.phase === 'DRAFT' && round.replies.A && round.replies.B)
  )
    return t('双方已发言，首轮尚未完成');
  return t('已完成 {completed} 轮', { completed: String(completed) });
}

export function reasoningHistoryStatus(unit: ReasoningHistoryItem) {
  const dialogue = unit.dialogue;
  if (!dialogue) return { label: t(states[unit.state]!), tone: 'neutral' };
  if (unit.state === 'FAILED') return { label: t('已停止'), tone: 'danger' };
  if (unit.state === 'CANCELLED') return { label: t('已取消'), tone: 'neutral' };
  if (unit.state === 'STALE') return { label: t('来源已变化'), tone: 'warning' };
  if (unit.state === 'PAUSED') return { label: t('已暂停'), tone: 'warning' };
  if (unit.state === 'QUEUED') return { label: t('已排队'), tone: 'neutral' };
  if (unit.state === 'WAITING')
    return {
      label:
        unit.waitReason === 'INPUT'
          ? t('等待补充')
          : unit.waitReason
            ? t(waits[unit.waitReason]!)
            : t(states.WAITING),
      tone: 'warning',
    };
  const ready = dialogue.report;
  if (ready?.stage) {
    const state = ready.stage.state;
    if (ready.stage.actionKind === 'REVIEW')
      return {
        label:
          state === 'READY'
            ? t('评价可交付')
            : state === 'CONDITIONAL'
              ? t('有条件交付')
              : t('评价待确认'),
        tone: state === 'READY' ? 'positive' : 'warning',
      };
    return {
      label:
        state === 'READY'
          ? t('可推进')
          : state === 'CONDITIONAL'
            ? t('有条件推进')
            : t('下一步待确认'),
      tone: state === 'READY' ? 'positive' : 'warning',
    };
  }
  if (ready)
    return {
      label: ready.unreviewedInput
        ? t('补充待复核')
        : ready.limited
          ? ready.roundLimit
            ? t('已达轮数上限')
            : t('讨论受限')
          : ready.delivered
            ? t('已交回')
            : t('报告已保存'),
      tone: ready.limited ? 'warning' : 'positive',
    };
  if (dialogue.routing) return { label: t('主会话判定中'), tone: 'accent' };
  if (dialogue.directed)
    return { label: dialogue.independent ? t('独立构思') : t('交流中'), tone: 'accent' };
  if (dialogue.verifying) return { label: t('正在独立复核'), tone: 'accent' };
  if (dialogue.discussion)
    return { label: dialogue.phase === 'DRAFT' ? t('独立作答') : t('交换修订'), tone: 'accent' };
  return { label: t(dialoguePhaseLabels[dialogue.phase]!), tone: 'accent' };
}

export function settlingDialogueCall(data: UserReasoningView | null) {
  if (
    !data ||
    data.unit.state !== 'RETURNED' ||
    !data.unit.dialogue?.directed ||
    data.unit.dialogue.directed.issuedTurnId ||
    data.unit.dialogue.deliveredTurnId
  )
    return false;
  return data.activeOperations.some(
    (operation) => operation.epoch < data.unit.epoch && operation.status === 'DISPATCHED',
  );
}

export function canResumeReportRun(unit: ReasoningWorkUnit, task: UserTaskView) {
  return (
    unit.state === 'RETURNED' &&
    task.run?.id === unit.sourceRunId &&
    task.run?.state === 'PAUSED' &&
    task.allowedActions.resume
  );
}

function deliveredToConsumer(unit: ReasoningWorkUnit) {
  const dialogue = unit.dialogue;
  if (!dialogue?.deliveredTurnId) return false;
  const use = dialogue.directed?.use;
  return (
    !dialogue.directed ||
    (dialogue.directed.issuedTurnId === dialogue.deliveredTurnId &&
      use?.workUnitId === unit.workUnitId &&
      use.reportArtifactHash === dialogue.reportArtifactHash)
  );
}

function hasMatchingAnswer(data: UserReasoningView, unit: ReasoningWorkUnit) {
  return (
    data.deliveredAnswer?.taskId === unit.taskId &&
    data.unit.workUnitId === unit.workUnitId &&
    data.unit.dialogue?.reportArtifactHash === unit.dialogue?.reportArtifactHash &&
    data.unit.dialogue?.deliveredTurnId === unit.dialogue?.deliveredTurnId
  );
}

export function dialogueDelivery(
  data: UserReasoningView,
  unit = data.unit,
): { label: string; tone: string; returnToChat?: boolean } | null {
  const dialogue = unit.dialogue;
  if (!dialogue) return null;
  const recipient =
    unit.consumer?.scopeId && unit.consumer.scopeId !== 'root' ? t('原工作包') : t('主对话');
  if (readyDialogueReport(unit)) {
    const use = dialogue.directed?.use;
    const delivered = deliveredToConsumer(unit);
    const returnToChat = !unit.consumer?.scopeId || unit.consumer.scopeId === 'root';
    const archived = unit.state === 'STALE';
    if (missingNumericAttribution(unit) && (!archived || hasMatchingAnswer(data, unit)))
      return {
        label: t('答复与推理报告的数值是否一致，尚未确认。'),
        tone: 'warning',
        returnToChat,
      };
    const hasHistoricalAnswer = use && returnToChat && hasMatchingAnswer(data, unit);
    if (delivered && (!archived || hasHistoricalAnswer)) {
      const subject = archived ? t('当时的答复') : recipient;
      if (use?.decision === 'SET_ASIDE')
        return { label: t('{subject}已搁置', { subject }), tone: 'neutral' };
      if (use?.partialInputIds?.length)
        return { label: t('{subject}已按节选作答', { subject }), tone: 'neutral' };
      if (use?.decision === 'QUALIFIED')
        return {
          label:
            use.stageUse?.scope === 'UNRESOLVED'
              ? t('{subject}已保留未决项', { subject })
              : t('{subject}已限定采用', { subject }),
          tone: 'neutral',
        };
      return {
        label:
          use?.decision === 'USED'
            ? t('{subject}已采用', { subject })
            : t('已交回{recipient}', { recipient }),
        tone: archived ? 'neutral' : 'positive',
      };
    }
    if (unit.state === 'STALE' && dialogue.directed && !delivered)
      return {
        label: t('这份报告没有对应的{recipient}正式答复', { recipient }),
        tone: 'warning',
        returnToChat,
      };
    if (closed.has(unit.state)) return null;
    if (settlingDialogueCall(data)) return { label: t('等待已发出的调用结算'), tone: 'neutral' };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'PAUSED' &&
      data.run.reason === 'REASONING_REPORT_OUTPUT_LIMIT'
    )
      return {
        label: t('{recipient}答复再次超限，已暂停', { recipient }),
        tone: 'warning',
        returnToChat,
      };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'PAUSED' &&
      data.run.reason === 'REASONING_REPORT_RECEIPT_LIMIT'
    )
      return {
        label: t('{recipient}重试后仍未确认采用报告，已暂停', { recipient }),
        tone: 'warning',
        returnToChat,
      };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'ACTIVE' &&
      data.run.reason === 'REASONING_REPORT_OUTPUT_RETRY'
    )
      return {
        label: t('{recipient}正在重写较短答复', { recipient }),
        tone: 'neutral',
      };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'ACTIVE' &&
      data.run.reason === 'REASONING_REPORT_USE_REQUIRED'
    )
      return {
        label: t('{recipient}正在重新核对报告', { recipient }),
        tone: 'neutral',
      };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'STOPPED' &&
      data.run.reason === 'INVALID_PROPOSAL'
    )
      return {
        label: t('{recipient}未能生成有效答复', { recipient }),
        tone: 'warning',
        returnToChat,
      };
    if (dialogue.directed?.issuedTurnId && data.run?.state === 'ACTIVE')
      return { label: t('{recipient}正在作答', { recipient }), tone: 'neutral' };
    if (dialogue.directed && data.run?.state === 'STOPPED' && data.run.id === unit.sourceRunId) {
      const resource = data.view.task.budgetUnit === 'modelCalls' ? t('模型调用次数') : t('预算');
      return {
        label:
          data.run.reason === 'BUDGET_EXHAUSTED'
            ? t('任务剩余{resource}不足，{recipient}已停止，报告尚无正式答复', {
                resource,
                recipient,
              })
            : t('{recipient}本次运行已停止，报告尚无正式答复', { recipient }),
        tone: 'warning',
        returnToChat,
      };
    }
    if (data.run?.state === 'PAUSED' || data.run?.state === 'PAUSING')
      return {
        label:
          data.run.state === 'PAUSED'
            ? t('{recipient}已暂停', { recipient })
            : t('{recipient}正在暂停', { recipient }),
        tone: 'warning',
        returnToChat,
      };
    if (data.run && data.run.reasoningOnlyWorkUnitId === unit.workUnitId)
      return {
        label: dialogue.discussion ? t('将在主会话继续时带入') : t('可在主对话继续追问报告'),
        tone: 'neutral',
      };
    if (data.run?.state === 'ACTIVE')
      return { label: t('等待回到{recipient}', { recipient }), tone: 'neutral' };
    return {
      label: t('报告已保存，尚无{recipient}答复', { recipient }),
      tone: 'neutral',
      returnToChat,
    };
  }
  if (
    !dialogue.dependsOnResult ||
    closed.has(unit.state) ||
    !data.run ||
    data.run.reasoningOnlyWorkUnitId === unit.workUnitId
  )
    return null;
  if (unit.state === 'ACTIVE' && data.run.state === 'ACTIVE')
    return {
      label: t('{recipient}等待推理结果', { recipient }),
      tone: 'neutral',
    };
  return null;
}

function lastDialogueAttempt(unit: ReasoningWorkUnit, stage?: ReasoningStage) {
  const dialogue = unit.dialogue;
  const marker = stage?.dialogue;
  const directed = dialogue?.directed;
  if (
    !stage ||
    stage.accepted ||
    stage.epoch !== unit.epoch ||
    !marker ||
    !directed ||
    marker.topicVersion !== directed.topicVersion ||
    marker.generation !== dialogue.generation
  )
    return null;
  const seat = marker.routing ? 'MAIN' : marker.seat;
  const retry = directed.retry?.[seat];
  if (
    !retry ||
    retry.topicVersion !== marker.topicVersion ||
    retry.generation !== marker.generation ||
    (unit.state === 'ACTIVE' && unit.reason !== retry.code)
  )
    return null;
  const subject =
    seat === 'MAIN'
      ? t('主会话的开题回复')
      : seat === 'A'
        ? t('左侧助手的回复')
        : t('右侧助手的回复');
  switch (retry.code) {
    case 'REASONING_DIALOGUE_INVALID':
      if (unit.state === 'ACTIVE')
        return (retry.attempts ?? 1) > 1
          ? t('{subject}已连续 {attempts} 次未通过本轮校验，正在重试。', {
              subject,
              attempts: String(retry.attempts),
            })
          : t('{subject}需要修正，正在重试。', { subject });
      return t('{subject}未通过本轮校验。', { subject });
    case 'REASONING_DIALOGUE_TRUNCATED':
      return t('{subject}在写完前达到输出上限。', { subject });
    case 'REASONING_DIALOGUE_INCOMPLETE':
      return t('{subject}未完整送达。', { subject });
    case 'REASONING_CALCULATION_MISMATCH':
      return t('{subject}中的计算与所列结果不一致。', { subject });
    case 'REASONING_RESULT_WITNESS_MISMATCH':
      return t('{subject}提供的核查还不足以支持所列数值。', { subject });
    case 'REASONING_QUOTE_MISMATCH':
      return t('{subject}中的引文与本席读到的原文不符。', { subject });
    default:
      return null;
  }
}

export function dialogueStopReason(unit: ReasoningWorkUnit, latestStage?: ReasoningStage) {
  const outcome = unit.dialogue?.outcome;
  const attempt = lastDialogueAttempt(unit, latestStage);
  if (unit.state === 'PAUSED' && unit.reason === 'REASONING_DIALOGUE_CORRECTION_LIMIT')
    return { text: (attempt ?? '') + t('多次修正仍未完成本轮，讨论已暂停。') };
  if (attempt && unit.state === 'PAUSED' && unit.reason === 'REASONING_DIALOGUE_TRUNCATED')
    return { text: attempt + t('缩短后重试仍然超限，讨论已暂停。可缩小问题范围，或继续重试。') };
  if (attempt && unit.state === 'ACTIVE' && unit.reason) return { text: attempt };
  if (attempt && unit.state === 'FAILED' && unit.reason === 'REASONING_BUDGET_OR_STEPS_PROTECTED')
    return { text: attempt + t('剩余调用或步数不足以完成后续讨论，未生成报告。') };
  if (outcome?.kind === 'STOPPED' && outcome.missingInput)
    return {
      text: t('{value1}。仍需补充：{missingInput}', {
        value1: String(
          (
            (reasonLabels[outcome.reason] ? t(reasonLabels[outcome.reason]!) : undefined) ??
            outcome.reason
          ).replace(/。$/, ''),
        ),
        missingInput: String(outcome.missingInput),
      }),
    };
  const reason =
    outcome?.kind === 'STOPPED' || outcome?.kind === 'NEEDS_INPUT' ? outcome.reason : unit.reason;
  if (!reason || (!closed.has(unit.state) && !['WAITING', 'PAUSED'].includes(unit.state)))
    return null;
  if (reasonLabels[reason]) return { text: t(reasonLabels[reason]!) };
  if (/^[A-Z][A-Z0-9_]+$/.test(reason)) return { code: reason };
  return { text: reason };
}
