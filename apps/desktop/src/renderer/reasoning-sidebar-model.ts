import type {
  ReasoningStage,
  ReasoningWorkUnit,
  UserReasoningView,
} from '../../../../packages/contracts/src/reasoning-assist.js';
import { dialoguePhaseLabels, reasonLabels, states, waits } from './reasoning-labels.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import {
  reasoningHistoryItem,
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
    return '双方已发言，首轮尚未完成';
  return `已完成 ${completed} 轮`;
}

export function reasoningHistoryStatus(unit: ReasoningHistoryItem) {
  const dialogue = unit.dialogue;
  if (!dialogue) return { label: states[unit.state], tone: 'neutral' };
  if (unit.state === 'FAILED') return { label: '已停止', tone: 'danger' };
  if (unit.state === 'CANCELLED') return { label: '已取消', tone: 'neutral' };
  if (unit.state === 'STALE') return { label: '来源已变化', tone: 'warning' };
  if (unit.state === 'PAUSED') return { label: '已暂停', tone: 'warning' };
  if (unit.state === 'QUEUED') return { label: '已排队', tone: 'neutral' };
  if (unit.state === 'WAITING')
    return {
      label:
        unit.waitReason === 'INPUT'
          ? '等待补充'
          : unit.waitReason
            ? waits[unit.waitReason]
            : states.WAITING,
      tone: 'warning',
    };
  const ready = dialogue.report;
  if (ready?.stage) {
    const state = ready.stage.state;
    if (ready.stage.actionKind === 'REVIEW')
      return {
        label:
          state === 'READY' ? '评价可交付' : state === 'CONDITIONAL' ? '有条件交付' : '评价待确认',
        tone: state === 'READY' ? 'positive' : 'warning',
      };
    return {
      label: state === 'READY' ? '可推进' : state === 'CONDITIONAL' ? '有条件推进' : '下一步待确认',
      tone: state === 'READY' ? 'positive' : 'warning',
    };
  }
  if (ready)
    return {
      label: ready.unreviewedInput
        ? '补充待复核'
        : ready.limited
          ? ready.roundLimit
            ? '已达轮数上限'
            : '讨论受限'
          : ready.delivered
            ? '已交回'
            : '报告已保存',
      tone: ready.limited ? 'warning' : 'positive',
    };
  if (dialogue.routing) return { label: '主会话判定中', tone: 'accent' };
  if (dialogue.directed)
    return { label: dialogue.independent ? '独立构思' : '交流中', tone: 'accent' };
  if (dialogue.verifying) return { label: '正在独立复核', tone: 'accent' };
  if (dialogue.discussion)
    return { label: dialogue.phase === 'DRAFT' ? '独立作答' : '交换修订', tone: 'accent' };
  return { label: dialoguePhaseLabels[dialogue.phase], tone: 'accent' };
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

export function dialogueDelivery(
  data: UserReasoningView,
  unit = data.unit,
): { label: string; tone: string; returnToChat?: boolean } | null {
  const dialogue = unit.dialogue;
  if (!dialogue) return null;
  const recipient =
    unit.consumer?.scopeId && unit.consumer.scopeId !== 'root' ? '原工作包' : '主对话';
  if (readyDialogueReport(unit)) {
    const use = dialogue.directed?.use;
    const delivered =
      dialogue.deliveredTurnId &&
      (!dialogue.directed ||
        (dialogue.directed.issuedTurnId === dialogue.deliveredTurnId &&
          use?.workUnitId === unit.workUnitId &&
          use.reportArtifactHash === dialogue.reportArtifactHash));
    const returnToChat = recipient === '主对话';
    const archived = unit.state === 'STALE';
    const hasHistoricalAnswer =
      use &&
      returnToChat &&
      data.deliveredAnswer?.taskId === unit.taskId &&
      data.unit.workUnitId === unit.workUnitId &&
      data.unit.dialogue?.reportArtifactHash === dialogue.reportArtifactHash &&
      data.unit.dialogue?.deliveredTurnId === dialogue.deliveredTurnId;
    if (delivered && (!archived || hasHistoricalAnswer)) {
      const subject = archived ? '当时的答复' : recipient;
      if (use?.decision === 'SET_ASIDE') return { label: `${subject}已搁置`, tone: 'neutral' };
      if (use?.partialInputIds?.length) return { label: `${subject}已按节选作答`, tone: 'neutral' };
      if (use?.decision === 'QUALIFIED')
        return {
          label:
            use.stageUse?.scope === 'UNRESOLVED'
              ? `${subject}已保留未决项`
              : `${subject}已限定采用`,
          tone: 'neutral',
        };
      return {
        label: use?.decision === 'USED' ? `${subject}已采用` : `已交回${recipient}`,
        tone: archived ? 'neutral' : 'positive',
      };
    }
    if (unit.state === 'STALE' && dialogue.directed && !delivered)
      return { label: `这份报告没有对应的${recipient}正式答复`, tone: 'warning', returnToChat };
    if (closed.has(unit.state)) return null;
    if (settlingDialogueCall(data)) return { label: '等待已发出的调用结算', tone: 'neutral' };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'PAUSED' &&
      data.run.reason === 'REASONING_REPORT_OUTPUT_LIMIT'
    )
      return { label: `${recipient}答复再次超限，已暂停`, tone: 'warning', returnToChat };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'PAUSED' &&
      data.run.reason === 'REASONING_REPORT_RECEIPT_LIMIT'
    )
      return { label: `${recipient}重试后仍未确认采用报告，已暂停`, tone: 'warning', returnToChat };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'ACTIVE' &&
      data.run.reason === 'REASONING_REPORT_OUTPUT_RETRY'
    )
      return { label: `${recipient}正在重写较短答复`, tone: 'neutral' };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'ACTIVE' &&
      data.run.reason === 'REASONING_REPORT_USE_REQUIRED'
    )
      return { label: `${recipient}正在重新核对报告`, tone: 'neutral' };
    if (
      dialogue.directed?.issuedTurnId &&
      data.run?.state === 'STOPPED' &&
      data.run.reason === 'INVALID_PROPOSAL'
    )
      return { label: `${recipient}未能生成有效答复`, tone: 'warning', returnToChat };
    if (dialogue.directed?.issuedTurnId && data.run?.state === 'ACTIVE')
      return { label: `${recipient}正在作答`, tone: 'neutral' };
    if (dialogue.directed && data.run?.state === 'STOPPED' && data.run.id === unit.sourceRunId) {
      const resource = data.view.task.budgetUnit === 'modelCalls' ? '模型调用次数' : '预算';
      return {
        label:
          data.run.reason === 'BUDGET_EXHAUSTED'
            ? `任务剩余${resource}不足，${recipient}已停止，报告尚无正式答复`
            : `${recipient}本次运行已停止，报告尚无正式答复`,
        tone: 'warning',
        returnToChat,
      };
    }
    if (data.run?.state === 'PAUSED' || data.run?.state === 'PAUSING')
      return {
        label: data.run.state === 'PAUSED' ? `${recipient}已暂停` : `${recipient}正在暂停`,
        tone: 'warning',
        returnToChat,
      };
    if (data.run && data.run.reasoningOnlyWorkUnitId === unit.workUnitId)
      return {
        label: dialogue.discussion ? '将在主会话继续时带入' : '可在主对话继续追问报告',
        tone: 'neutral',
      };
    if (data.run?.state === 'ACTIVE') return { label: `等待回到${recipient}`, tone: 'neutral' };
    return { label: `报告已保存，尚无${recipient}答复`, tone: 'neutral', returnToChat };
  }
  if (
    !dialogue.dependsOnResult ||
    closed.has(unit.state) ||
    !data.run ||
    data.run.reasoningOnlyWorkUnitId === unit.workUnitId
  )
    return null;
  if (unit.state === 'ACTIVE' && data.run.state === 'ACTIVE')
    return { label: `${recipient}等待推理结果`, tone: 'neutral' };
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
    seat === 'MAIN' ? '主会话的开题回复' : seat === 'A' ? '左侧助手的回复' : '右侧助手的回复';
  switch (retry.code) {
    case 'REASONING_DIALOGUE_INVALID':
      if (unit.state === 'ACTIVE')
        return (retry.attempts ?? 1) > 1
          ? `${subject}已连续 ${retry.attempts} 次未通过本轮校验，正在重试。`
          : `${subject}需要修正，正在重试。`;
      return subject + '未通过本轮校验。';
    case 'REASONING_DIALOGUE_TRUNCATED':
      return subject + '在写完前达到输出上限。';
    case 'REASONING_DIALOGUE_INCOMPLETE':
      return subject + '未完整送达。';
    case 'REASONING_CALCULATION_MISMATCH':
      return subject + '中的计算与所列结果不一致。';
    case 'REASONING_RESULT_WITNESS_MISMATCH':
      return subject + '提供的核查还不足以支持所列数值。';
    case 'REASONING_QUOTE_MISMATCH':
      return subject + '中的引文与本席读到的原文不符。';
    default:
      return null;
  }
}

export function dialogueStopReason(unit: ReasoningWorkUnit, latestStage?: ReasoningStage) {
  const outcome = unit.dialogue?.outcome;
  const attempt = lastDialogueAttempt(unit, latestStage);
  if (unit.state === 'PAUSED' && unit.reason === 'REASONING_DIALOGUE_CORRECTION_LIMIT')
    return { text: (attempt ?? '') + '多次修正仍未完成本轮，讨论已暂停。' };
  if (attempt && unit.state === 'PAUSED' && unit.reason === 'REASONING_DIALOGUE_TRUNCATED')
    return { text: attempt + '缩短后重试仍然超限，讨论已暂停。可缩小问题范围，或继续重试。' };
  if (attempt && unit.state === 'ACTIVE' && unit.reason) return { text: attempt };
  if (attempt && unit.state === 'FAILED' && unit.reason === 'REASONING_BUDGET_OR_STEPS_PROTECTED')
    return { text: attempt + '剩余调用或步数不足以完成后续讨论，未生成报告。' };
  if (outcome?.kind === 'STOPPED' && outcome.missingInput)
    return {
      text: `${(reasonLabels[outcome.reason] ?? outcome.reason).replace(/。$/, '')}。仍需补充：${outcome.missingInput}`,
    };
  const reason =
    outcome?.kind === 'STOPPED' || outcome?.kind === 'NEEDS_INPUT' ? outcome.reason : unit.reason;
  if (!reason || (!closed.has(unit.state) && !['WAITING', 'PAUSED'].includes(unit.state)))
    return null;
  if (reasonLabels[reason]) return { text: reasonLabels[reason] };
  if (/^[A-Z][A-Z0-9_]+$/.test(reason)) return { code: reason };
  return { text: reason };
}
