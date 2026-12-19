import { t } from './i18n.js';
import type { ReasoningWorkUnit } from '../../../../packages/contracts/src/reasoning-assist.js';
export const states: Record<ReasoningWorkUnit['state'], string> = {
  QUEUED: '等待推理边界',
  ACTIVE: '正在深入推理',
  WAITING: '推理等待处理',
  PAUSED: '推理已暂停',
  RETURNED: '推理结果已返回',
  CANCELLED: '推理已取消',
  FAILED: '推理执行失败',
  STALE: '推理来源已变化',
};
export const waits = {
  INPUT: '需要补充信息',
  CHECK: '旧版报告已保存',
  APPROVAL: '等待操作批准',
  DEPENDENCY: '等待依赖',
  BUDGET: '剩余额度不足',
};
export const resultLabels = {
  RESOLVED_IN_SCOPE: '范围内已给出结论',
  PARTIAL: '部分结果',
  NEEDS_DATA: '仍需资料',
  NO_GAIN: '未取得新进展',
};
export const decisions = {
  INCLUDE: '纳入当前任务',
  RETAIN: '保留原判断',
  REJECT: '拒绝使用',
  DEFER: '暂存待定',
};
export const reasonLabels: Record<string, string> = {
  NEEDS_INPUT: '等待补充这次推理需要的前提。',
  INDEPENDENT_CHECK_REQUIRED: '旧版报告已保存。',
  USER_PAUSED: '已按要求暂停本次推理的新派发。',
  USER_CANCELLED: '已取消本次推理，历史产物和调用记录保留。',
  ROOT_PAUSED: '根任务已暂停，不能隐式恢复。',
  ROOT_CANCELLED: '根任务已取消。',
  SOURCE_CHANGED: '来源或授权已变化，旧结果仅供查看。',
  REASONING_BUDGET_OR_STEPS_PROTECTED: '剩余额度或轮次需要保留给后续工作，推理已停止派发。',
  UNKNOWN_EFFECT_OR_BILL: '调用结果尚未确认，请先完成对账。',
  COST_BOUND_EXCEEDED: '调用超出已声明的执行上限。',
  REASONING_PROTOCOL_ERROR: '推理产物格式或来源不匹配，请查看逐轮原件。',
  REASONING_DIALOGUE_TRUNCATED: '本轮输出额度耗尽，未得到完整答复。',
  REASONING_DIALOGUE_INVALID: '本轮答复未通过结构或来源校验。',
  REASONING_DIALOGUE_CORRECTION_LIMIT: '本轮答复经多次修正仍未通过，讨论已暂停。',
  REASONING_DIALOGUE_INCOMPLETE: '本轮未收到完整答复。',
  REASONING_DIALOGUE_RESTART_ALLOWANCE: '仍需补充信息，剩余额度不足以继续讨论。',
  REASONING_DISCUSSION_NO_NEXT_CHECK: '仍有分歧，双方未提出能推进结论的核查。',
};
export const reasoningQuestionLabel = (
  unit: Pick<ReasoningWorkUnit, 'question' | 'origin'> & { dialogue?: object | undefined },
) =>
  unit.origin === 'AUTO' && !unit.dialogue ? t('重复推进后，分析可验证的下一步') : unit.question;
export const phaseLabels = {
  SOLVE: '独立求解',
  CRITIQUE: '定向批判',
  SYNTHESIZE: '回应与合成',
  COMPLETE: '审阅完成',
};
export const dialoguePhaseLabels = {
  DRAFT: '独立起草',
  CRITIQUE: '双方互评',
  RESPOND: '回应批评',
  FOCUS: '定向核查',
};
export const executionLabel = (unit: ReasoningWorkUnit) =>
  unit.dialogue
    ? unit.dialogue.verification &&
      unit.dialogue.outcome?.kind === 'CONVERGED' &&
      !unit.dialogue.reportArtifactHash
      ? t('独立复核')
      : t(dialoguePhaseLabels[unit.dialogue.phase]!)
    : unit.executionState
      ? t('{value1} · 第 {round}/{value3} 轮', {
          value1: String(t(phaseLabels[unit.executionState.phase]!)),
          round: String(unit.executionState.round),
          value3: String(unit.executionPlan?.rounds ?? unit.executionState.round),
        })
      : null;
export const executionModel = (unit: ReasoningWorkUnit) => {
  if (unit.dialogue)
    return [unit.dialogue.slots.A, unit.dialogue.slots.B]
      .map((slot) => slot.modelBinding.model)
      .join(' · ');
  const plan = unit.executionPlan,
    state = unit.executionState;
  return plan && state
    ? (state.phase === 'CRITIQUE'
        ? plan.critic
        : state.phase === 'SOLVE'
          ? plan.solver
          : plan.synthesis
      ).modelBinding.model
    : unit.slot.modelBinding.model;
};
