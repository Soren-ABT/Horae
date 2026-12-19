import { locale } from './i18n.js';
import type { Mode, TaskView } from '../shared/types.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';

export type WorkMode = Exclude<Mode, 'reasoning'>;
interface ModePresentation {
  id: Mode;
  title: string;
  short: string;
  description: string;
  symbol: string;
}
/** Only these domains can be selected for new work; historical IDs remain readable. */
export const modes: (ModePresentation & { id: WorkMode })[] = [
  {
    id: 'coding',
    title: 'Hephaestus',
    short: 'Hephaestus',
    description: '编码、构建和验证',
    symbol: '⌘',
  },
  {
    id: 'research',
    title: 'Metis',
    short: 'Metis',
    description: '论文检索、证据核查与 LaTeX',
    symbol: '◈',
  },
  {
    id: 'general',
    title: 'Horae',
    short: 'Horae',
    description: '整理、协作和交付',
    symbol: '⌁',
  },
];
export const newWorkMode = (mode: Mode): WorkMode => (mode === 'reasoning' ? 'general' : mode);
export function modePresentation(mode: Mode): ModePresentation {
  return mode === 'reasoning'
    ? {
        id: mode,
        title: 'Horae · 历史推理任务',
        short: 'Horae · 历史推理任务',
        description: '保留原任务记录',
        symbol: '⌁',
      }
    : modes.find((item) => item.id === mode)!;
}
export const statusLabels: Record<string, string> = {
  READY: '待推进',
  RUNNING: '运行中',
  VERIFYING: '待验收',
  ACCEPTED: '已接受产物',
  BLOCKED: '阻塞',
  CANCELLED: '已取消',
  BUDGET_EXHAUSTED: '运行额度已用尽',
};
export const checkLabels: Record<string, string> = {
  PASS: '检查通过',
  FAIL: '检查失败',
  INCONCLUSIVE: '证据未定',
  HARNESS_ERROR: '检查器异常',
};
export const providerLabels = { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google' };
export const displayDate = (date: string | number) =>
  new Date(date).toLocaleString(locale(), {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
export function statusClass(status: string): string {
  return ['ACCEPTED', 'PASS'].includes(status)
    ? 'positive'
    : ['BLOCKED', 'FAIL', 'HARNESS_ERROR', 'BUDGET_EXHAUSTED'].includes(status)
      ? 'warning'
      : 'neutral';
}
export function latestReceipt(view: TaskView, criterionId: string) {
  return view.evidence
    .filter(
      (e) =>
        e.criterionId === criterionId &&
        e.contractVersion === view.task.contractVersion &&
        e.inputVersion === view.task.inputVersion,
    )
    .at(-1);
}

/** Monetary accounting of historical tasks stays internal, never a setup requirement. */
export function budgetAmount(view: TaskView, amount: number): string {
  return view.task.budgetUnit === 'modelCalls'
    ? locale() === 'en-US'
      ? `${amount.toLocaleString(locale())} ${amount === 1 ? 'call' : 'calls'}`
      : `${amount.toLocaleString(locale())} 次`
    : view.task.modelBinding.provider === 'mock'
      ? String(amount)
      : '—';
}

export function canReconcileModel(view: TaskView): boolean {
  return (
    view.task.modelBinding.provider !== 'mock' &&
    view.operations.some(
      (operation) =>
        operation.capability === 'model.generate' &&
        (['DISPATCHED', 'UNKNOWN'].includes(operation.status) ||
          (['SUCCEEDED', 'FAILED'].includes(operation.status) &&
            operation.inputVersion === view.task.inputVersion &&
            operation.contractVersion === view.task.contractVersion)),
    )
  );
}

/** A permitted resume can only finish local work when no model release remains authorized. */
export function canResumeLocalProject(task: Pick<UserTaskView, 'run' | 'view'>): boolean {
  return (
    !!task.run &&
    task.run.stepsAllocated >= task.run.maxSteps &&
    !task.view.operations.some(
      (operation) => operation.capability === 'model.generate' && operation.status === 'ADMITTED',
    )
  );
}
export const collaborationPhaseLabels = {
  SOLVE: '主执行推进',
  REVIEW: '定向审阅',
  REVISE: '主执行修订',
  COMPLETE: '等待结果审阅',
} as const;
